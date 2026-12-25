// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
use std::io::Read;
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;

use super::{run_blocking, Foreground};
use crate::modules::fs::file::canonical_display;
use crate::modules::workspace::{
    authorize_spawn_cwd, resolve_path, WorkspaceEnv, WorkspaceRegistry,
};

pub struct ShellSession {
    state: Mutex<SessionState>,
    pub workspace: WorkspaceEnv,
}

struct SessionState {
    cwd: String,
    pristine: bool,
}

#[derive(Serialize)]
pub struct SessionRunOutput {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub truncated: bool,
    pub cwd_after: String,
}

impl ShellSession {
    pub fn new(initial_cwd: String, workspace: WorkspaceEnv) -> Self {
        Self {
            state: Mutex::new(SessionState {
                cwd: initial_cwd,
                pristine: true,
            }),
            workspace,
        }
    }

    pub fn current_cwd(&self) -> String {
        self.state.lock().unwrap().cwd.clone()
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn run(
        &self,
        command: String,
        cwd_hint: Option<String>,
        workspace_hint: Option<WorkspaceEnv>,
        timeout: Duration,
        registry: &WorkspaceRegistry,
        run: &Foreground,
        pinned_cwd: bool,
    ) -> Result<SessionRunOutput, String> {
        let command = command.trim();
        if command.is_empty() {
            return Err("empty command".into());
        }
        if workspace_hint.is_some_and(|workspace| workspace != self.workspace) {
            return Err("shell session workspace changed".into());
        }
        let mut state = self.state.lock().unwrap();
        let cwd = cwd_hint
            .filter(|hint| !hint.is_empty() && (state.pristine || pinned_cwd))
            .unwrap_or_else(|| state.cwd.clone());
        let canonical = authorize_spawn_cwd(registry, Some(&cwd), &self.workspace)?
            .ok_or("shell session cwd is required")?;
        let canonical_cwd = canonical_display(&canonical, &self.workspace)?;
        if pinned_cwd && canonical_cwd != cwd {
            return Err("conflict: reviewed cwd now resolves elsewhere".into());
        }
        let cwd = canonical_cwd;
        let side_channel = cwd_side_channel(&self.workspace)?;
        let wrapped = if self.workspace.is_wsl() {
            let filename = side_channel
                .file_name()
                .and_then(|name| name.to_str())
                .ok_or("could not identify WSL cwd file")?;
            wrap_posix_cwd(command, &format!("/tmp/{filename}"))
        } else {
            wrap_local_cwd(command, &side_channel)
        };
        let result = run_blocking(
            wrapped,
            Some(cwd.clone()),
            self.workspace.clone(),
            timeout,
            run,
        )?;
        state.pristine = false;
        state.cwd = cwd;

        if let Some(candidate) = read_cwd(&side_channel) {
            if let Ok(Some(canonical)) =
                authorize_spawn_cwd(registry, Some(&candidate), &self.workspace)
            {
                if let Ok(cwd) = canonical_display(&canonical, &self.workspace) {
                    state.cwd = cwd;
                }
            }
        }

        Ok(SessionRunOutput {
            stdout: result.stdout,
            stderr: result.stderr,
            exit_code: result.exit_code,
            timed_out: result.timed_out,
            truncated: result.truncated,
            cwd_after: state.cwd.clone(),
        })
    }
}

fn cwd_side_channel(workspace: &WorkspaceEnv) -> Result<tempfile::TempPath, String> {
    let file = if workspace.is_wsl() {
        tempfile::Builder::new()
            .prefix("fork-ade-cwd-")
            .tempfile_in(resolve_path("/tmp", workspace))
    } else {
        tempfile::NamedTempFile::new()
    };
    file.map(tempfile::NamedTempFile::into_temp_path)
        .map_err(|error| error.to_string())
}

fn wrap_posix_cwd(command: &str, path: &str) -> String {
    let path = path.replace('\'', "'\\''");
    format!("{command}\n__fork_ade_rc=$?\ncommand pwd -P > '{path}'\nexit \"$__fork_ade_rc\"\n")
}

fn wrap_local_cwd(command: &str, path: &Path) -> String {
    let path = path.to_string_lossy();
    #[cfg(unix)]
    {
        wrap_posix_cwd(command, &path)
    }
    #[cfg(windows)]
    {
        let shell = crate::modules::pty::shell_init::windows_shell_path();
        if shell
            .file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case("cmd.exe"))
        {
            return command.to_owned();
        }
        let path = path.replace('\'', "''");
        format!("{command}\n$__fork_ade_ok = $?\n$__fork_ade_rc = $LASTEXITCODE\n[IO.File]::WriteAllText('{path}', $PWD.ProviderPath)\nif ($__fork_ade_ok) {{ exit 0 }} elseif ($__fork_ade_rc) {{ exit $__fork_ade_rc }} else {{ exit 1 }}")
    }
}

fn read_cwd(path: &Path) -> Option<String> {
    let mut cwd = String::new();
    std::fs::File::open(path)
        .ok()?
        .take(32 * 1024)
        .read_to_string(&mut cwd)
        .ok()?;
    let cwd = cwd.strip_suffix('\n').unwrap_or(&cwd);
    let cwd = cwd.strip_suffix('\r').unwrap_or(cwd);
    (!cwd.is_empty()).then(|| cwd.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::modules::fs::to_canon;

    #[test]
    fn persists_cwd_between_local_shell_calls() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir(root.path().join("inner")).unwrap();
        let registry = WorkspaceRegistry::default();
        let root_path = registry.authorize(root.path()).unwrap();
        let session = ShellSession::new(to_canon(&root_path), WorkspaceEnv::Local);
        let run = |command: &str| {
            session
                .run(
                    command.into(),
                    None,
                    None,
                    Duration::from_secs(10),
                    &registry,
                    &Foreground::default(),
                    false,
                )
                .unwrap()
        };
        let moved = run("cd inner");
        assert_eq!(moved.cwd_after, to_canon(root_path.join("inner")));
        assert!(moved.stderr.is_empty(), "{}", moved.stderr);
        let next = run("pwd");
        assert_eq!(next.exit_code, Some(0));
        assert_eq!(next.cwd_after, moved.cwd_after);
        let printed = next.stdout.trim();
        assert!(printed.replace('\\', "/").ends_with("/inner"), "{printed}");
    }

    #[test]
    fn wsl_wrap_writes_to_a_separate_file_and_preserves_exit_status() {
        let wrapped = wrap_posix_cwd("cd /tmp", "/tmp/cwd'capture");
        assert!(wrapped.starts_with("cd /tmp\n__fork_ade_rc=$?\n"));
        assert!(wrapped.contains("command pwd -P > '/tmp/cwd'\\''capture'"));
        assert!(wrapped.ends_with("exit \"$__fork_ade_rc\"\n"));
    }

    #[test]
    fn parses_the_cwd_side_channel_with_spaces_and_line_endings() {
        let path = cwd_side_channel(&WorkspaceEnv::Local).unwrap();
        assert_eq!(read_cwd(&path), None);
        std::fs::write(&path, "/tmp/path with spaces\r\n").unwrap();
        assert_eq!(read_cwd(&path).as_deref(), Some("/tmp/path with spaces"));
    }

    #[cfg(unix)]
    #[test]
    fn captures_cwd_after_truncated_output_and_rejects_outside_cwd() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir(root.path().join("inner")).unwrap();
        let registry = WorkspaceRegistry::default();
        let root_path = registry.authorize(root.path()).unwrap();
        let session = ShellSession::new(to_canon(&root_path), WorkspaceEnv::Local);
        let run = |command: &str| {
            session
                .run(
                    command.into(),
                    None,
                    None,
                    Duration::from_secs(3),
                    &registry,
                    &Foreground::default(),
                    false,
                )
                .unwrap()
        };
        let result = run("cd inner; head -c 40000 /dev/zero; printf 'tail'");
        assert!(result.truncated);
        assert!(result.stdout.ends_with("tail"));
        assert_eq!(result.cwd_after, to_canon(root_path.join("inner")));
        assert_eq!(run("cd /").cwd_after, result.cwd_after);
        assert_eq!(run("pwd").stdout.trim(), result.cwd_after);
    }
}
