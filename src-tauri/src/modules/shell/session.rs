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
    initial_cwd: String,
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
                cwd: initial_cwd.clone(),
                pristine: true,
            }),
            initial_cwd,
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
            .unwrap_or_else(|| {
                if !pinned_cwd && !is_usable_dir(&resolve_path(&state.cwd, &self.workspace)) {
                    self.initial_cwd.clone()
                } else {
                    state.cwd.clone()
                }
            });
        let canonical = match authorize_spawn_cwd(registry, Some(&cwd), &self.workspace) {
            Ok(Some(canonical)) => canonical,
            Ok(None) => return Err("shell session cwd is required".into()),
            Err(_) if !pinned_cwd && cwd != self.initial_cwd => {
                authorize_spawn_cwd(registry, Some(&self.initial_cwd), &self.workspace)?
                    .ok_or("shell session cwd is required")?
            }
            Err(error) => return Err(error),
        };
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

fn is_usable_dir(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|metadata| metadata.is_dir())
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

// `exit` discards output Out-Default still buffers, so the command runs in its
// own pipeline that completes first. The command stays at column 0 because
// here-string terminators must start a line.
#[cfg(any(windows, test))]
fn wrap_powershell_cwd(command: &str, path: &str) -> String {
    let path = path.replace('\'', "''");
    format!(
        "$LASTEXITCODE = $null
$__fork_ade_ok = $true
$__fork_ade_rc = $null
try {{
. {{
{command}
$script:__fork_ade_ok = $?
$script:__fork_ade_rc = $LASTEXITCODE
}} | Out-Default
}} finally {{
[IO.File]::WriteAllText('{path}', $PWD.ProviderPath)
}}
if ($__fork_ade_rc) {{ exit $__fork_ade_rc }} elseif (-not $__fork_ade_ok) {{ exit 1 }} else {{ exit 0 }}"
    )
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
        wrap_powershell_cwd(command, &path)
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
    fn powershell_wrap_flushes_output_before_exit() {
        let command = "$text = @'\nhello\n'@\npwd";
        let wrapped = wrap_powershell_cwd(command, "C:\\it's\\cwd");
        // Column 0 keeps the here-string terminator valid.
        assert!(wrapped.contains(&format!(
            "\ntry {{\n. {{\n{command}\n$script:__fork_ade_ok = $?\n"
        )));
        let position = |needle: &str| {
            assert_eq!(wrapped.matches(needle).count(), 1, "{needle}");
            wrapped.find(needle).unwrap()
        };
        let flushed = position("\n} | Out-Default\n} finally {\n");
        let recorded = position("[IO.File]::WriteAllText('C:\\it''s\\cwd', $PWD.ProviderPath)");
        let exit = position("if ($__fork_ade_rc) { exit $__fork_ade_rc }");
        assert!(position("$LASTEXITCODE = $null") < position("\npwd\n"));
        assert!(flushed < recorded && recorded < exit);
        assert!(!wrapped[..recorded].contains("exit "));
        assert!(wrapped.ends_with("elseif (-not $__fork_ade_ok) { exit 1 } else { exit 0 }"));
    }

    #[cfg(windows)]
    #[test]
    fn reports_failing_commands_with_their_output() {
        let root = tempfile::tempdir().unwrap();
        let registry = WorkspaceRegistry::default();
        let root_path = registry.authorize(root.path()).unwrap();
        let session = ShellSession::new(to_canon(&root_path), WorkspaceEnv::Local);
        for (command, code) in [
            ("pwd; cmd.exe /c exit 7", 7),
            ("pwd; Get-Item ./missing", 1),
            ("pwd; throw 'stop'", 1),
        ] {
            let result = session
                .run(
                    command.into(),
                    None,
                    None,
                    Duration::from_secs(10),
                    &registry,
                    &Foreground::default(),
                    false,
                )
                .unwrap();
            assert_eq!(result.exit_code, Some(code), "{command}");
            assert!(
                command.contains("throw") || !result.stdout.trim().is_empty(),
                "{command}"
            );
            assert_eq!(result.cwd_after, to_canon(&root_path), "{command}");
        }
    }

    #[test]
    fn falls_back_to_the_initial_cwd_when_the_tracked_one_is_unusable() {
        let root = tempfile::tempdir().unwrap();
        let inner = root.path().join("inner");
        std::fs::create_dir(&inner).unwrap();
        let registry = WorkspaceRegistry::default();
        let root_path = registry.authorize(root.path()).unwrap();
        let session = ShellSession::new(to_canon(&root_path), WorkspaceEnv::Local);
        let run = |command: &str, hint: Option<String>, pinned: bool| {
            session.run(
                command.into(),
                hint,
                None,
                Duration::from_secs(10),
                &registry,
                &Foreground::default(),
                pinned,
            )
        };
        let moved = run("cd inner", None, false).unwrap().cwd_after;
        std::fs::remove_dir(&inner).unwrap();
        assert!(run("pwd", Some(moved), true).is_err());
        assert!(run("pwd", None, true).is_err());
        let recovered = run("pwd", None, false).unwrap();
        assert_eq!(recovered.cwd_after, to_canon(&root_path));

        std::fs::create_dir(&inner).unwrap();
        run("cd inner", None, false).unwrap();
        std::fs::remove_dir(&inner).unwrap();
        std::fs::write(&inner, "now a file").unwrap();
        assert!(run("pwd", None, true).is_err());
        let recovered = run("pwd", None, false).unwrap();
        assert_eq!(recovered.cwd_after, to_canon(&root_path));

        // The fallback is still subject to authorization.
        let session = ShellSession::new(to_canon(&root_path), WorkspaceEnv::Local);
        session.state.lock().unwrap().cwd = to_canon(root_path.join("inner"));
        let error = session
            .run(
                "pwd".into(),
                None,
                None,
                Duration::from_secs(10),
                &WorkspaceRegistry::default(),
                &Foreground::default(),
                false,
            )
            .err()
            .unwrap();
        assert!(
            error.contains("outside the authorized workspace"),
            "{error}"
        );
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
