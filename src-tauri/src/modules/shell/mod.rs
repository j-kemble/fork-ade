// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
pub mod background;
pub mod ringbuffer;
pub mod session;

use std::collections::HashMap;
use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, RwLock};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Manager};

use super::cancel::EarlyCancels;
use crate::modules::fs::file::canonical_display;
use crate::modules::proc::group::ProcessGroup;

#[cfg(windows)]
use crate::modules::workspace::validate_wsl_distro_name;
use crate::modules::workspace::{
    authorize_spawn_cwd, resolve_path, WorkspaceEnv, WorkspaceRegistry,
};

use background::{BackgroundLogResponse, BackgroundProc, BackgroundProcInfo};
use session::{SessionRunOutput, ShellSession};

const DEFAULT_TIMEOUT_SECS: u64 = 30;
const MAX_TIMEOUT_SECS: u64 = 300;
const MAX_OUTPUT_BYTES: usize = 32 * 1024;
const HEAD_BYTES: usize = 8 * 1024;
const PIPE_DRAIN_TIMEOUT: Duration = Duration::from_millis(500);
const CLEANUP_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Serialize)]
pub struct CommandOutput {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub truncated: bool,
}

#[tauri::command]
pub async fn shell_run_command(
    app: AppHandle,
    command: String,
    cwd: Option<String>,
    timeout_secs: Option<u64>,
    workspace: Option<WorkspaceEnv>,
    request_id: Option<String>,
) -> Result<CommandOutput, String> {
    let state = app.state::<ShellState>();
    let run = state.begin(request_id)?;
    let workspace = WorkspaceEnv::from_option(workspace);
    tauri::async_runtime::spawn_blocking(move || {
        let registry = app.state::<WorkspaceRegistry>();
        let cwd = authorize_spawn_cwd(&registry, cwd.as_deref(), &workspace)?
            .map(|path| canonical_display(&path, &workspace))
            .transpose()?;
        run_blocking(
            command,
            cwd,
            workspace,
            timeout_duration(timeout_secs),
            &run.run,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

fn timeout_duration(seconds: Option<u64>) -> Duration {
    Duration::from_secs(
        seconds
            .unwrap_or(DEFAULT_TIMEOUT_SECS)
            .clamp(1, MAX_TIMEOUT_SECS),
    )
}

#[derive(Default)]
struct Foreground {
    lifecycle: Mutex<ForegroundLifecycle>,
}

#[derive(Default)]
struct ForegroundLifecycle {
    cancelled: bool,
    process: Option<Arc<ProcessGroup>>,
}

impl Foreground {
    fn spawn(&self, cmd: &mut Command) -> Result<Arc<ProcessGroup>, String> {
        let mut lifecycle = self.lifecycle.lock().unwrap();
        if lifecycle.cancelled {
            return Err("shell command cancelled".into());
        }
        let process = Arc::new(ProcessGroup::spawn(cmd).map_err(|e| e.to_string())?);
        lifecycle.process = Some(process.clone());
        Ok(process)
    }

    fn request_cancel(&self) -> Option<Arc<ProcessGroup>> {
        let mut lifecycle = self.lifecycle.lock().unwrap();
        lifecycle.cancelled = true;
        lifecycle.process.clone()
    }

    fn cancel(&self) {
        if let Some(process) = self.request_cancel() {
            process.kill();
        }
    }
}

#[derive(Default)]
struct ActiveRuns {
    runs: HashMap<String, Arc<Foreground>>,
    early: EarlyCancels,
    shutting_down: bool,
}

struct ForegroundRun {
    active: Arc<Mutex<ActiveRuns>>,
    id: String,
    run: Arc<Foreground>,
}

impl Drop for ForegroundRun {
    fn drop(&mut self) {
        self.active.lock().unwrap().runs.remove(&self.id);
    }
}

fn run_blocking(
    command: String,
    cwd: Option<String>,
    workspace: WorkspaceEnv,
    dur: Duration,
    run: &Foreground,
) -> Result<CommandOutput, String> {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return Err("empty command".into());
    }
    let mut cmd = build_oneshot_command(trimmed, &workspace, cwd.as_deref())?;
    if let (WorkspaceEnv::Local, Some(dir)) = (&workspace, cwd) {
        cmd.current_dir(dir);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let process = run.spawn(&mut cmd)?;
    let stdout = nonblocking(process.take_stdout().ok_or("no stdout pipe")?)?;
    let stderr = nonblocking(process.take_stderr().ok_or("no stderr pipe")?)?;
    let stdout = start_drain(stdout);
    let stderr = start_drain(stderr);

    let (tx, rx) = mpsc::channel();
    let waiter = process.clone();
    thread::spawn(move || {
        // Report the exit first so cleanup time never counts as a timeout.
        let _ = waiter.wait_exit();
        let _ = tx.send(None);
        let _ = tx.send(Some(waiter.wait_and_cleanup()));
    });

    let (exit_code, timed_out) = match rx.recv_timeout(dur) {
        // Bounded, because the caller may hold the session lock.
        Ok(_) => match rx.recv_timeout(CLEANUP_TIMEOUT) {
            Ok(Some(Ok(status))) => (status.code(), false),
            Ok(Some(Err(e))) => return Err(e.to_string()),
            _ => {
                process.kill();
                return Err("shell command cleanup did not finish".into());
            }
        },
        Err(mpsc::RecvTimeoutError::Timeout) => {
            process.kill();
            (None, true)
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            process.kill();
            return Err("shell wait thread disconnected".into());
        }
    };

    let deadline = Instant::now() + PIPE_DRAIN_TIMEOUT;
    let (stdout_bytes, stdout_truncated) = stdout.finish(deadline);
    let (stderr_bytes, stderr_truncated) = stderr.finish(deadline);
    Ok(CommandOutput {
        stdout: String::from_utf8_lossy(&stdout_bytes).into_owned(),
        stderr: String::from_utf8_lossy(&stderr_bytes).into_owned(),
        exit_code,
        timed_out,
        truncated: stdout_truncated || stderr_truncated,
    })
}

pub struct ShellState {
    sessions: RwLock<HashMap<u32, Arc<ShellSession>>>,
    bg: RwLock<HashMap<u32, Arc<BackgroundProc>>>,
    active: Arc<Mutex<ActiveRuns>>,
    shutting_down: AtomicBool,
    next_run_id: AtomicU64,
    next_session_id: AtomicU32,
    next_bg_id: AtomicU32,
}

impl Default for ShellState {
    fn default() -> Self {
        Self {
            sessions: RwLock::new(HashMap::new()),
            bg: RwLock::new(HashMap::new()),
            active: Arc::default(),
            shutting_down: AtomicBool::new(false),
            next_run_id: AtomicU64::new(1),
            next_session_id: AtomicU32::new(1),
            next_bg_id: AtomicU32::new(1),
        }
    }
}

impl ShellState {
    fn begin(&self, request_id: Option<String>) -> Result<ForegroundRun, String> {
        let id = match request_id {
            Some(id) => format!("request:{id}"),
            None => format!(
                "internal:{}",
                self.next_run_id.fetch_add(1, Ordering::Relaxed)
            ),
        };
        let mut active = self.active.lock().unwrap();
        if active.shutting_down {
            return Err("shell service is shutting down".into());
        }
        if active.runs.contains_key(&id) {
            return Err("duplicate shell request ID".into());
        }
        let run = Arc::new(Foreground::default());
        if active.early.take(&id) {
            run.cancel();
        }
        active.runs.insert(id.clone(), run.clone());
        Ok(ForegroundRun {
            active: self.active.clone(),
            id,
            run,
        })
    }

    pub fn kill_all(&self) {
        self.shutting_down.store(true, Ordering::Release);
        let active: Vec<_> = {
            let mut active = self.active.lock().unwrap();
            active.shutting_down = true;
            active.runs.values().cloned().collect()
        };
        let foreground: Vec<_> = active
            .iter()
            .filter_map(|run| run.request_cancel())
            .collect();
        let background: Vec<_> = self.bg.read().unwrap().values().cloned().collect();
        let groups: Vec<_> = foreground
            .iter()
            .map(Arc::as_ref)
            .chain(background.iter().map(|process| &process.process))
            .collect();
        ProcessGroup::kill_many(&groups);
    }
}

#[tauri::command]
pub async fn shell_cancel(
    state: tauri::State<'_, ShellState>,
    request_id: String,
) -> Result<(), String> {
    let id = format!("request:{request_id}");
    let (run, evicted) = {
        let mut active = state.active.lock().unwrap();
        let run = active.runs.get(&id).cloned();
        let evicted = if run.is_none() {
            active.early.record(id)
        } else {
            false
        };
        (run, evicted)
    };
    if let Some(run) = run {
        tauri::async_runtime::spawn_blocking(move || run.cancel())
            .await
            .map_err(|error| error.to_string())?;
    } else if evicted {
        log::warn!("too many early shell cancellations, dropping the oldest one");
    }
    Ok(())
}

#[tauri::command]
pub fn shell_session_open(
    state: tauri::State<ShellState>,
    registry: tauri::State<WorkspaceRegistry>,
    cwd: Option<String>,
    workspace: Option<WorkspaceEnv>,
) -> Result<u32, String> {
    let workspace = WorkspaceEnv::from_option(workspace);
    // Each run compares this path with where it resolves by then.
    let initial = match authorize_spawn_cwd(&registry, cwd.as_deref(), &workspace)? {
        Some(canonical) => canonical_display(&canonical, &workspace)?,
        None => {
            let home = if let WorkspaceEnv::Wsl { distro } = &workspace {
                crate::modules::workspace::wsl_home(distro.clone())?
            } else {
                crate::modules::fs::to_canon(dirs::home_dir().unwrap_or_else(|| PathBuf::from("/")))
            };
            std::fs::canonicalize(resolve_path(&home, &workspace))
                .ok()
                .and_then(|canonical| canonical_display(&canonical, &workspace).ok())
                .unwrap_or(home)
        }
    };
    let session = Arc::new(ShellSession::new(initial, workspace));
    let id = state.next_session_id.fetch_add(1, Ordering::Relaxed);
    state.sessions.write().unwrap().insert(id, session);
    Ok(id)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn shell_session_run(
    app: AppHandle,
    id: u32,
    command: String,
    cwd: Option<String>,
    timeout_secs: Option<u64>,
    workspace: Option<WorkspaceEnv>,
    request_id: Option<String>,
    pinned_cwd: Option<bool>,
) -> Result<SessionRunOutput, String> {
    let state = app.state::<ShellState>();
    let session = state
        .sessions
        .read()
        .unwrap()
        .get(&id)
        .cloned()
        .ok_or("no shell session")?;
    let run = state.begin(request_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        session.run(
            command,
            cwd,
            workspace,
            timeout_duration(timeout_secs),
            &app.state::<WorkspaceRegistry>(),
            &run.run,
            pinned_cwd.unwrap_or(false),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn shell_session_cwd(app: AppHandle, id: u32) -> Result<String, String> {
    let session = app
        .state::<ShellState>()
        .sessions
        .read()
        .unwrap()
        .get(&id)
        .cloned()
        .ok_or("no shell session")?;
    tauri::async_runtime::spawn_blocking(move || session.current_cwd())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn shell_session_close(state: tauri::State<ShellState>, id: u32) -> Result<(), String> {
    state.sessions.write().unwrap().remove(&id);
    Ok(())
}

#[tauri::command]
pub async fn shell_bg_spawn(
    app: AppHandle,
    command: String,
    cwd: Option<String>,
    workspace: Option<WorkspaceEnv>,
    pinned_cwd: Option<bool>,
) -> Result<u32, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<ShellState>();
        let registry = app.state::<WorkspaceRegistry>();
        let workspace = WorkspaceEnv::from_option(workspace);
        let canonical = authorize_spawn_cwd(&registry, cwd.as_deref(), &workspace)?
            .map(|path| canonical_display(&path, &workspace))
            .transpose()?;
        if pinned_cwd.unwrap_or(false) && canonical != cwd {
            return Err("conflict: reviewed cwd now resolves elsewhere".into());
        }
        let cwd = canonical;
        #[cfg(unix)]
        crate::modules::lsp::env::server_env_overlay();
        let mut bg = state.bg.write().unwrap();
        if state.shutting_down.load(Ordering::Acquire) {
            return Err("shell service is shutting down".into());
        }
        if bg.len() >= 32 {
            let oldest = bg
                .iter()
                .filter(|(_, proc)| proc.exited.load(Ordering::Acquire))
                .min_by_key(|(id, _)| *id)
                .map(|(&id, _)| id)
                .ok_or("background process limit reached")?;
            bg.remove(&oldest);
        }
        let proc = background::spawn(command, cwd, workspace)?;
        let id = state.next_bg_id.fetch_add(1, Ordering::Relaxed);
        bg.insert(id, proc);
        Ok(id)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn shell_bg_logs(
    state: tauri::State<ShellState>,
    handle: u32,
    since_offset: Option<u64>,
) -> Result<BackgroundLogResponse, String> {
    let proc = state
        .bg
        .read()
        .unwrap()
        .get(&handle)
        .cloned()
        .ok_or_else(|| "no background handle".to_string())?;
    Ok(proc.read_logs(since_offset))
}

#[tauri::command]
pub async fn shell_bg_kill(state: tauri::State<'_, ShellState>, handle: u32) -> Result<(), String> {
    let process = state.bg.read().unwrap().get(&handle).cloned();
    if let Some(process) = process {
        tauri::async_runtime::spawn_blocking(move || process.kill())
            .await
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn shell_bg_list(state: tauri::State<ShellState>) -> Result<Vec<BackgroundProcInfo>, String> {
    let map = state.bg.read().unwrap();
    let mut out = Vec::with_capacity(map.len());
    for (id, p) in map.iter() {
        out.push(p.info(*id));
    }
    out.sort_by_key(|i| i.handle);
    Ok(out)
}

pub(crate) fn build_oneshot_command(
    command: &str,
    #[cfg_attr(not(windows), allow(unused_variables))] workspace: &WorkspaceEnv,
    #[cfg_attr(not(windows), allow(unused_variables))] cwd: Option<&str>,
) -> Result<Command, String> {
    #[cfg(windows)]
    if let WorkspaceEnv::Wsl { distro } = workspace {
        validate_wsl_distro_name(distro)?;
        let mut cmd = Command::new("wsl.exe");
        cmd.arg("-d").arg(distro);
        if let Some(cwd) = cwd.filter(|s| !s.is_empty()) {
            cmd.arg("--cd").arg(cwd);
        }
        cmd.arg("--exec").arg("sh").arg("-lc").arg(command);
        return Ok(cmd);
    }
    #[cfg(unix)]
    {
        let mut cmd = Command::new("/bin/sh");
        cmd.arg("-c").arg(command);
        cmd.envs(crate::modules::lsp::env::server_env_overlay());
        for (key, value) in crate::modules::workspace::appimage_env_overrides() {
            match value {
                Some(v) => {
                    cmd.env(key, v);
                }
                None => {
                    cmd.env_remove(key);
                }
            }
        }
        Ok(cmd)
    }
    #[cfg(windows)]
    {
        let shell = crate::modules::pty::shell_init::windows_shell_path();
        let mut cmd = Command::new(&shell);
        let is_cmd = shell
            .file_name()
            .and_then(|s| s.to_str())
            .map(|s| s.eq_ignore_ascii_case("cmd.exe"))
            .unwrap_or(false);
        if is_cmd {
            cmd.arg("/C").arg(command);
        } else {
            cmd.arg("-NoProfile").arg("-Command").arg(command);
        }
        Ok(cmd)
    }
}

struct Capture {
    head: Vec<u8>,
    tail: ringbuffer::BoundedRingBuffer,
}

impl Capture {
    fn push(&mut self, bytes: &[u8]) {
        let head_len = (HEAD_BYTES - self.head.len()).min(bytes.len());
        self.head.extend_from_slice(&bytes[..head_len]);
        self.tail.push(&bytes[head_len..]);
    }

    fn snapshot(&self) -> (Vec<u8>, bool) {
        let (tail, _, dropped) = self.tail.read_from(0);
        let mut bytes = self.head.clone();
        if dropped > 0 {
            const MARKER_RESERVE: usize = 64;
            let reserve = MARKER_RESERVE.min(bytes.len());
            bytes.truncate(bytes.len() - reserve);
            let omitted = dropped + reserve as u64;
            bytes.extend_from_slice(format!("\n[... {omitted} bytes omitted ...]\n").as_bytes());
        }
        bytes.extend(tail);
        (bytes, dropped != 0)
    }
}

/// Makes reads return `WouldBlock` instead of waiting, so a drain thread can
/// stop while a process that escaped cleanup still holds the pipe open.
#[cfg(unix)]
fn nonblocking<R: Read + std::os::fd::AsRawFd>(pipe: R) -> Result<R, String> {
    let fd = pipe.as_raw_fd();
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    Ok(pipe)
}

#[cfg(windows)]
fn nonblocking<R: Read + std::os::windows::io::AsRawHandle>(
    pipe: R,
) -> Result<PeekedPipe<R>, String> {
    Ok(PeekedPipe(pipe))
}

#[cfg(windows)]
struct PeekedPipe<R>(R);

#[cfg(windows)]
impl<R: Read + std::os::windows::io::AsRawHandle> Read for PeekedPipe<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        // Declared here because windows-sys gates it behind another feature.
        #[link(name = "kernel32")]
        extern "system" {
            fn PeekNamedPipe(
                pipe: *mut std::ffi::c_void,
                buffer: *mut std::ffi::c_void,
                buffer_size: u32,
                read: *mut u32,
                available: *mut u32,
                left_in_message: *mut u32,
            ) -> i32;
        }
        const ERROR_BROKEN_PIPE: i32 = 109;

        let mut available = 0;
        let peeked = unsafe {
            PeekNamedPipe(
                self.0.as_raw_handle(),
                std::ptr::null_mut(),
                0,
                std::ptr::null_mut(),
                &mut available,
                std::ptr::null_mut(),
            )
        };
        if peeked == 0 {
            let error = std::io::Error::last_os_error();
            return match error.raw_os_error() {
                Some(ERROR_BROKEN_PIPE) => Ok(0),
                _ => Err(error),
            };
        }
        if available == 0 {
            return Err(std::io::ErrorKind::WouldBlock.into());
        }
        self.0.read(buf)
    }
}

struct Drain {
    stop: Arc<AtomicBool>,
    done: mpsc::Receiver<()>,
    capture: Arc<Mutex<Capture>>,
}

impl Drop for Drain {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
    }
}

impl Drain {
    fn finish(self, deadline: Instant) -> (Vec<u8>, bool) {
        let incomplete = self
            .done
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .is_err();
        self.stop.store(true, Ordering::Release);
        let (bytes, truncated) = self.capture.lock().unwrap().snapshot();
        (bytes, truncated || incomplete)
    }
}

fn start_drain<R: Read + Send + 'static>(mut reader: R) -> Drain {
    let capture = Arc::new(Mutex::new(Capture {
        head: Vec::new(),
        tail: ringbuffer::BoundedRingBuffer::new(MAX_OUTPUT_BYTES - HEAD_BYTES),
    }));
    let writer = capture.clone();
    let (tx, done) = mpsc::channel();
    let stop = Arc::new(AtomicBool::new(false));
    let stop_worker = stop.clone();
    thread::spawn(move || {
        let mut buf = [0u8; 8192];
        while !stop_worker.load(Ordering::Acquire) {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => writer.lock().unwrap().push(&buf[..n]),
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(10));
                }
                Err(_) => break,
            }
        }
        let _ = tx.send(());
    });
    Drain {
        stop,
        done,
        capture,
    }
}

#[cfg(all(test, windows))]
mod windows_tests {
    use super::*;
    use std::io::ErrorKind;

    #[test]
    fn pipe_reads_do_not_block_and_report_the_end() {
        let mut child = Command::new("cmd.exe")
            .args(["/C", "set /p line= & echo done"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut pipe = nonblocking(child.stdout.take().unwrap()).unwrap();
        let mut buf = [0; 64];
        assert_eq!(
            pipe.read(&mut buf).unwrap_err().kind(),
            ErrorKind::WouldBlock
        );
        drop(child.stdin.take());
        let (bytes, truncated) = start_drain(pipe).finish(Instant::now() + Duration::from_secs(10));
        assert!(!truncated);
        assert!(String::from_utf8_lossy(&bytes).contains("done"));
        child.wait().unwrap();
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn run(cmd: &str, timeout_secs: u64) -> CommandOutput {
        run_blocking(
            cmd.into(),
            None,
            WorkspaceEnv::Local,
            Duration::from_secs(timeout_secs),
            &Foreground::default(),
        )
        .expect("run")
    }

    #[test]
    fn run_blocking_captures_stdout_and_zero_exit() {
        let out = run("printf 'hello\\n'", 5);
        assert_eq!(out.stdout, "hello\n");
        assert_eq!(out.exit_code, Some(0));
        assert!(!out.timed_out);
        assert!(!out.truncated);
    }

    #[test]
    fn run_blocking_captures_stderr_and_nonzero_exit() {
        let out = run("printf 'oops\\n' >&2; exit 3", 5);
        assert!(out.stderr.contains("oops"));
        assert_eq!(out.exit_code, Some(3));
    }

    #[test]
    fn run_blocking_times_out_long_running_command() {
        let out = run("sleep 10", 1);
        assert!(out.timed_out);
        assert_eq!(out.exit_code, None);
    }

    #[test]
    fn run_blocking_stops_grandchildren_that_outlive_the_command() {
        let start = Instant::now();
        let out = run("sleep 30 & printf done", 10);
        assert_eq!(out.stdout, "done");
        assert_eq!(out.exit_code, Some(0));
        assert!(!out.timed_out && !out.truncated);
        assert!(start.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn run_blocking_truncates_huge_output() {
        let big = MAX_OUTPUT_BYTES + 4096;
        let out = run(&format!("head -c {big} /dev/zero"), 10);
        assert!(out.truncated);
        assert!(out.stdout.len() <= MAX_OUTPUT_BYTES);
    }

    #[test]
    fn marks_omitted_bytes_between_head_and_tail() {
        let input_len = MAX_OUTPUT_BYTES + 1000;
        let out = run(
            &format!("printf head; head -c {input_len} /dev/zero; printf tail"),
            5,
        );
        assert!(out.truncated);
        assert!(out.stdout.starts_with("head"));
        assert!(out.stdout.ends_with("tail"));
        assert!(out.stdout.contains("\n[... 1072 bytes omitted ...]\n"));
        assert!(out.stdout.len() <= MAX_OUTPUT_BYTES);
    }

    #[test]
    fn build_oneshot_command_uses_sh_minus_c_on_unix() {
        let cmd = build_oneshot_command("echo hi", &WorkspaceEnv::Local, None).unwrap();
        assert_eq!(cmd.get_program(), "/bin/sh");
        let args: Vec<_> = cmd.get_args().collect();
        assert_eq!(args, vec!["-c", "echo hi"]);
    }
}
