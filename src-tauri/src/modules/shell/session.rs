// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;

use super::{run_blocking, Foreground};
use crate::modules::fs::file::canonical_display;
use crate::modules::workspace::{
    authorize_spawn_cwd, resolve_path, try_authorize_spawn_cwd, SpawnCwdError, WorkspaceEnv,
    WorkspaceRegistry,
};

pub struct ShellSession {
    state: Mutex<SessionState>,
    /// Where the session started, as `canonical_display` returns it.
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
        let cwd = self.authorized_cwd(&mut state, cwd_hint, registry, pinned_cwd)?;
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

    /// Picks and authorizes the cwd of the next command. A deleted tracked cwd
    /// refuses the command, because its relative paths were meant for that cwd.
    fn authorized_cwd(
        &self,
        state: &mut SessionState,
        hint: Option<String>,
        registry: &WorkspaceRegistry,
        pinned: bool,
    ) -> Result<String, String> {
        let workspace = &self.workspace;
        let display = |canonical: Option<PathBuf>| {
            canonical_display(
                &canonical.ok_or("shell session cwd is required")?,
                workspace,
            )
        };
        let hint = hint.filter(|hint| !hint.is_empty() && (state.pristine || pinned));
        if pinned {
            let cwd = hint
                .as_deref()
                .map(str::trim)
                .filter(|hint| !hint.is_empty())
                .ok_or("conflict: pinned shell run requires a reviewed cwd")?;
            let canonical = match try_authorize_spawn_cwd(registry, Some(cwd), workspace) {
                Err(error) if cwd == state.cwd => {
                    return Err(self.refuse_tracked_cwd(state, registry, error))
                }
                result => result.map_err(|error| error.to_string())?,
            };
            let current = display(canonical)?;
            return if current == cwd {
                Ok(current)
            } else {
                Err("conflict: reviewed cwd now resolves elsewhere".into())
            };
        }
        if let Some(hint) = hint {
            return display(authorize_spawn_cwd(registry, Some(&hint), workspace)?);
        }
        let canonical = match try_authorize_spawn_cwd(registry, Some(&state.cwd), workspace) {
            Err(error) => return Err(self.refuse_tracked_cwd(state, registry, error)),
            Ok(canonical) => canonical,
        };
        let current = display(canonical)?;
        if current != state.cwd {
            return Err("conflict: shell session cwd now resolves elsewhere".into());
        }
        Ok(current)
    }

    /// Explains why the tracked cwd is unusable. If it was deleted, the session
    /// returns to its initial cwd so that later commands are not stuck.
    fn refuse_tracked_cwd(
        &self,
        state: &mut SessionState,
        registry: &WorkspaceRegistry,
        error: SpawnCwdError,
    ) -> String {
        if !was_deleted(&state.cwd, &self.workspace, &error) {
            return error.to_string();
        }
        let refusal = format!(
            "The command was not run: the shell session's folder {} was deleted or replaced ({error}).",
            state.cwd
        );
        let initial = &self.initial_cwd;
        if state.cwd == *initial {
            return refusal;
        }
        let restored = authorize_spawn_cwd(registry, Some(initial), &self.workspace)
            .and_then(|canonical| canonical.ok_or("shell session cwd is required".into()))
            .and_then(|canonical| canonical_display(&canonical, &self.workspace))
            .and_then(|current| {
                if current == *initial {
                    Ok(current)
                } else {
                    Err("it now resolves elsewhere".into())
                }
            });
        match restored {
            Ok(cwd) => {
                state.cwd = cwd;
                format!("{refusal} The session is now in its starting folder {initial}. Check relative paths before running it again.")
            }
            Err(error) => {
                format!("{refusal} Its starting folder {initial} is also unavailable: {error}")
            }
        }
    }
}

/// Whether a canonical directory is really gone, or a regular file took its
/// place. A link anywhere on the path means it was redirected instead.
fn was_deleted(cwd: &str, workspace: &WorkspaceEnv, error: &SpawnCwdError) -> bool {
    let unmoved = |path: &str, canonical: &Path| {
        canonical_display(canonical, workspace)
            .is_ok_and(|current| current.trim_end_matches('/') == path.trim_end_matches('/'))
    };
    match error {
        SpawnCwdError::NotADirectory(canonical) => {
            std::fs::symlink_metadata(resolve_path(cwd, workspace)).is_ok_and(|m| m.is_file())
                && unmoved(cwd, canonical)
        }
        SpawnCwdError::Inaccessible(error) if error.kind() == ErrorKind::NotFound => {
            for ancestor in Path::new(cwd).ancestors() {
                let ancestor = ancestor.to_string_lossy();
                let host = resolve_path(&ancestor, workspace);
                match std::fs::symlink_metadata(&host) {
                    Ok(metadata) => {
                        return ancestor != cwd
                            && metadata.is_dir()
                            && std::fs::canonicalize(&host)
                                .is_ok_and(|canonical| unmoved(&ancestor, &canonical))
                    }
                    Err(error) if error.kind() == ErrorKind::NotFound => {}
                    Err(_) => return false,
                }
            }
            false
        }
        _ => false,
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
    fn a_deleted_cwd_refuses_the_command_then_recovers() {
        for (replaced_by_file, pinned) in
            [(false, false), (false, true), (true, false), (true, true)]
        {
            let case = format!("replaced_by_file={replaced_by_file} pinned={pinned}");
            let root = tempfile::tempdir().unwrap();
            let registry = WorkspaceRegistry::default();
            let root_path = registry.authorize(root.path()).unwrap();
            let initial = to_canon(&root_path);
            let inner = root_path.join("inner");
            std::fs::create_dir(&inner).unwrap();
            let session = ShellSession::new(initial.clone(), WorkspaceEnv::Local);
            let run = |command: &str, hint: Option<&str>| {
                session.run(
                    command.into(),
                    hint.map(str::to_owned),
                    None,
                    Duration::from_secs(10),
                    &registry,
                    &Foreground::default(),
                    hint.is_some(),
                )
            };
            let tracked = run("cd inner", None).unwrap().cwd_after;
            assert_eq!(tracked, to_canon(&inner), "{case}");
            std::fs::remove_dir(&inner).unwrap();
            if replaced_by_file {
                std::fs::write(&inner, "now a file").unwrap();
            }

            let hint = pinned.then_some(tracked.as_str());
            let error = run("echo ran > marker", hint).err().unwrap();
            assert!(error.contains("was not run"), "{case}: {error}");
            assert!(error.contains(&tracked), "{case}: {error}");
            assert!(
                error.contains(&format!("now in its starting folder {initial}")),
                "{case}: {error}"
            );
            assert_eq!(session.current_cwd(), initial, "{case}");

            // Another command reviewed for the deleted cwd must not run either.
            assert!(run("echo ran > marker", Some(&tracked)).is_err(), "{case}");
            assert!(!root_path.join("marker").exists(), "{case}");

            let hint = pinned.then_some(initial.as_str());
            let next = run("echo ran > marker", hint).unwrap();
            assert_eq!(next.cwd_after, initial, "{case}");
            assert!(root_path.join("marker").exists(), "{case}");
        }
    }

    #[test]
    fn a_deleted_cwd_without_a_usable_initial_one_reports_both() {
        let root = tempfile::tempdir().unwrap();
        let registry = WorkspaceRegistry::default();
        let root_path = registry.authorize(root.path()).unwrap();
        let start = root_path.join("start");
        let (initial, tracked) = (to_canon(&start), to_canon(root_path.join("tracked")));
        let session = session_at(&tracked, &initial, &WorkspaceEnv::Local);
        let error = next_cwd(&session, &registry).unwrap_err();
        assert!(error.contains(&tracked), "{error}");
        assert!(
            error.contains(&format!("{initial} is also unavailable")),
            "{error}"
        );
        assert_eq!(session.current_cwd(), tracked);

        std::fs::create_dir(&start).unwrap();
        assert!(next_cwd(&session, &registry).is_err());
        assert_eq!(next_cwd(&session, &registry), Ok(initial.clone()));

        std::fs::remove_dir(&start).unwrap();
        let error = next_cwd(&session, &registry).unwrap_err();
        assert!(error.contains("was not run"), "{error}");
        assert!(!error.contains("starting folder"), "{error}");
    }

    fn session_at(cwd: &str, initial: &str, workspace: &WorkspaceEnv) -> ShellSession {
        let session = ShellSession::new(initial.into(), workspace.clone());
        *session.state.lock().unwrap() = SessionState {
            cwd: cwd.into(),
            pristine: false,
        };
        session
    }

    // A temp directory lives on a drive, so it has a WSL name on Windows too.
    fn workspaces() -> [WorkspaceEnv; 2] {
        let distro = "Ubuntu".into();
        [WorkspaceEnv::Local, WorkspaceEnv::Wsl { distro }]
    }

    fn next_cwd(session: &ShellSession, registry: &WorkspaceRegistry) -> Result<String, String> {
        session.authorized_cwd(&mut session.state.lock().unwrap(), None, registry, false)
    }

    #[test]
    fn a_refused_hint_leaves_a_pristine_session_unchanged() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let registry = WorkspaceRegistry::default();
        let root_path = registry.authorize(root.path()).unwrap();
        let marker = root_path.join("ran");
        let session = ShellSession::new(to_canon(&root_path), WorkspaceEnv::Local);
        let run = |hint: String| {
            session.run(
                format!("echo ran > '{}'", to_canon(&marker)),
                Some(hint),
                None,
                Duration::from_secs(10),
                &registry,
                &Foreground::default(),
                false,
            )
        };
        for (hint, expected) in [
            (outside.path().to_path_buf(), "outside the authorized"),
            (root_path.join("missing"), "not accessible"),
        ] {
            let error = run(to_canon(hint)).err().unwrap();
            assert!(error.contains(expected), "{error}");
            let state = session.state.lock().unwrap();
            assert!(state.pristine && state.cwd == to_canon(&root_path));
            assert!(!marker.exists());
        }
        assert!(run(to_canon(&root_path)).is_ok());
        assert!(marker.exists());
    }

    #[test]
    fn a_deleted_cwd_recovers_in_every_workspace() {
        for workspace in workspaces() {
            let root = tempfile::tempdir().unwrap();
            let registry = WorkspaceRegistry::default();
            let root_path = registry.authorize(root.path()).unwrap();
            let show = |path: &Path| canonical_display(path, &workspace).unwrap();
            let initial = show(&root_path);
            assert_eq!(
                std::fs::canonicalize(resolve_path(&initial, &workspace)).unwrap(),
                root_path
            );
            let deep = root_path.join("a").join("b");
            std::fs::create_dir_all(&deep).unwrap();
            let session = session_at(&show(&deep), &initial, &workspace);
            assert_eq!(next_cwd(&session, &registry), Ok(show(&deep)));
            let refuses_then_recovers = || {
                let session = session_at(&show(&deep), &initial, &workspace);
                let error = next_cwd(&session, &registry).unwrap_err();
                assert!(error.contains(&show(&deep)), "{error}");
                assert_eq!(next_cwd(&session, &registry), Ok(initial.clone()));
            };

            // The ancestors may be missing as well.
            std::fs::remove_dir_all(root_path.join("a")).unwrap();
            assert!(next_cwd(&session, &WorkspaceRegistry::default())
                .unwrap_err()
                .contains("outside the authorized workspace"));
            assert_eq!(session.current_cwd(), show(&deep));
            refuses_then_recovers();

            std::fs::create_dir(root_path.join("a")).unwrap();
            std::fs::write(&deep, "now a file").unwrap();
            refuses_then_recovers();

            // A file further up replaced more than the tracked directory.
            std::fs::remove_dir_all(root_path.join("a")).unwrap();
            std::fs::write(root_path.join("a"), "now a file").unwrap();
            assert!(next_cwd(&session, &registry).is_err());
            assert_eq!(session.current_cwd(), show(&deep));
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_redirected_cwd_is_refused_without_running_anything() {
        use std::os::unix::fs::symlink;
        for (link_ancestor, target) in [
            (false, "inside"),
            (false, "outside"),
            (false, "missing"),
            (true, "inside"),
            (true, "outside"),
            (true, "missing"),
        ] {
            let root = tempfile::tempdir().unwrap();
            let outside = tempfile::tempdir().unwrap();
            let registry = WorkspaceRegistry::default();
            let root_path = registry.authorize(root.path()).unwrap();
            let initial = to_canon(&root_path);
            let tracked = root_path.join("a/b");
            let destination = match target {
                "inside" => root_path.join("other"),
                "outside" => outside.path().canonicalize().unwrap(),
                _ => root_path.join("gone"),
            };
            if target != "missing" {
                std::fs::create_dir_all(&destination).unwrap();
            }
            if link_ancestor {
                symlink(&destination, root_path.join("a")).unwrap();
            } else {
                std::fs::create_dir(root_path.join("a")).unwrap();
                symlink(&destination, &tracked).unwrap();
            }
            let marker = root_path.join("ran");
            let session = session_at(&to_canon(&tracked), &initial, &WorkspaceEnv::Local);
            let result = session.run(
                format!("touch '{}'", marker.display()),
                None,
                None,
                Duration::from_secs(10),
                &registry,
                &Foreground::default(),
                false,
            );
            assert!(result.is_err(), "{link_ancestor} {target}");
            assert_eq!(session.current_cwd(), to_canon(&tracked));
            assert!(!marker.exists(), "{link_ancestor} {target}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn an_unreadable_or_looping_cwd_is_not_a_deleted_one() {
        use std::os::unix::fs::symlink;
        let root = tempfile::tempdir().unwrap();
        let registry = WorkspaceRegistry::default();
        let root_path = registry.authorize(root.path()).unwrap();
        let initial = to_canon(&root_path);
        let looping = root_path.join("loop");
        symlink(&looping, &looping).unwrap();
        let session = session_at(&to_canon(&looping), &initial, &WorkspaceEnv::Local);
        assert!(next_cwd(&session, &registry).is_err());

        let denied = SpawnCwdError::Inaccessible(ErrorKind::PermissionDenied.into());
        let missing = to_canon(root_path.join("missing"));
        assert!(!was_deleted(&missing, &WorkspaceEnv::Local, &denied));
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

    #[cfg(unix)]
    #[test]
    fn pinned_run_requires_a_reviewed_cwd_hint() {
        let root = tempfile::tempdir().unwrap();
        let inner = root.path().join("inner");
        std::fs::create_dir(&inner).unwrap();
        let registry = WorkspaceRegistry::default();
        let root_path = registry.authorize(root.path()).unwrap();
        let session = ShellSession::new(to_canon(&root_path), WorkspaceEnv::Local);
        let moved = session
            .run(
                "cd inner".into(),
                None,
                None,
                Duration::from_secs(3),
                &registry,
                &Foreground::default(),
                false,
            )
            .unwrap();
        assert_eq!(moved.cwd_after, to_canon(root_path.join("inner")));

        let marker = root_path.join("ran");
        for hint in [None, Some(String::new()), Some("   ".into())] {
            let Err(error) = session.run(
                format!("touch '{}'", marker.display()),
                hint.clone(),
                None,
                Duration::from_secs(3),
                &registry,
                &Foreground::default(),
                true,
            ) else {
                panic!("expected conflict error for {hint:?}");
            };
            assert!(error.contains("conflict"), "{hint:?}: {error}");
            assert!(!marker.exists(), "{hint:?}");
            assert_eq!(session.current_cwd(), moved.cwd_after, "{hint:?}");
        }
    }
}
