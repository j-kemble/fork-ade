pub const MAX_RADIUS: u32 = 24;
pub const MAX_BORDER_SIZE: u32 = 4;
pub const DEFAULT_RADIUS: u32 = 0;
pub const DEFAULT_BORDER_SIZE: u32 = 1;

pub fn parse_option_int(json: &str) -> Option<u32> {
    let parsed: serde_json::Value = serde_json::from_str(json).ok()?;
    let value = parsed.get("int")?.as_i64()?;
    if value <= 0 {
        return Some(0);
    }
    u32::try_from(value).ok().or(Some(u32::MAX))
}

#[cfg(target_os = "linux")]
mod platform {
    use super::{
        parse_option_int, DEFAULT_BORDER_SIZE, DEFAULT_RADIUS, MAX_BORDER_SIZE, MAX_RADIUS,
    };
    use std::io::{self, BufRead, BufReader, Read, Write};
    use std::net::Shutdown;
    use std::os::unix::net::UnixStream;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    const REQUEST_TIMEOUT: Duration = Duration::from_millis(250);
    const MAX_REPLY_BYTES: u64 = 8192;
    const STOP_POLL_INTERVAL: Duration = Duration::from_millis(250);
    const BACKOFF_INITIAL: Duration = Duration::from_secs(1);
    const BACKOFF_MAX: Duration = Duration::from_secs(60);

    fn hyprland_socket_path(name: &str) -> Option<PathBuf> {
        let signature = std::env::var("HYPRLAND_INSTANCE_SIGNATURE").ok()?;
        if signature.is_empty() {
            return None;
        }
        let runtime_dir = std::env::var_os("XDG_RUNTIME_DIR")?;
        if runtime_dir.is_empty() {
            return None;
        }
        Some(
            PathBuf::from(runtime_dir)
                .join("hypr")
                .join(signature)
                .join(name),
        )
    }

    // Hyprland serves one request per connection and closes it after replying.
    fn request(socket: &Path, command: &str) -> io::Result<String> {
        let mut stream = UnixStream::connect(socket)?;
        stream.set_read_timeout(Some(REQUEST_TIMEOUT))?;
        stream.set_write_timeout(Some(REQUEST_TIMEOUT))?;
        stream.write_all(command.as_bytes())?;
        let mut reply = String::new();
        stream.take(MAX_REPLY_BYTES).read_to_string(&mut reply)?;
        Ok(reply)
    }

    pub(super) fn query_chrome_at(socket: &Path) -> (u32, u32) {
        let option = |name: &str| {
            request(socket, &format!("j/getoption {name}"))
                .ok()
                .and_then(|json| parse_option_int(&json))
        };
        (
            option("decoration:rounding").map_or(DEFAULT_RADIUS, |v| v.min(MAX_RADIUS)),
            option("general:border_size").map_or(DEFAULT_BORDER_SIZE, |v| v.min(MAX_BORDER_SIZE)),
        )
    }

    pub fn query_hyprland_chrome() -> (u32, u32) {
        hyprland_socket_path(".socket.sock")
            .map_or((DEFAULT_RADIUS, DEFAULT_BORDER_SIZE), |socket| {
                query_chrome_at(&socket)
            })
    }

    fn sleep_interruptible(duration: Duration, stop: &AtomicBool) {
        let deadline = Instant::now() + duration;
        while !stop.load(Ordering::Relaxed) {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break;
            }
            std::thread::sleep(remaining.min(STOP_POLL_INTERVAL));
        }
    }

    #[derive(Default)]
    struct ListenerShared {
        stop: AtomicBool,
        stream: Mutex<Option<UnixStream>>,
    }

    /// Dropping it closes the socket, so the thread can block without a wakeup timer.
    pub struct EventListener {
        shared: Arc<ListenerShared>,
    }

    impl Drop for EventListener {
        fn drop(&mut self) {
            self.shared.stop.store(true, Ordering::Relaxed);
            let stream = self.shared.stream.lock().expect("listener stream poisoned");
            if let Some(stream) = stream.as_ref() {
                let _ = stream.shutdown(Shutdown::Both);
            }
        }
    }

    impl ListenerShared {
        // The stop check shares the lock with Drop so a connection made during
        // shutdown is never left blocking.
        fn adopt(&self, stream: &UnixStream) -> bool {
            let mut slot = self.stream.lock().expect("listener stream poisoned");
            if self.stop.load(Ordering::Relaxed) {
                return false;
            }
            *slot = stream.try_clone().ok();
            slot.is_some()
        }
    }

    pub fn spawn_event_listener<F>(on_config_reloaded: F) -> Option<EventListener>
    where
        F: Fn() -> bool + Send + 'static,
    {
        listen_at(hyprland_socket_path(".socket2.sock")?, on_config_reloaded)
    }

    pub(super) fn listen_at<F>(socket: PathBuf, on_config_reloaded: F) -> Option<EventListener>
    where
        F: Fn() -> bool + Send + 'static,
    {
        let shared = Arc::new(ListenerShared::default());
        let thread_shared = Arc::clone(&shared);
        std::thread::Builder::new()
            .name("runjunction-hyprland-events".into())
            .spawn(move || {
                let stop = &thread_shared.stop;
                let mut backoff = BACKOFF_INITIAL;
                while !stop.load(Ordering::Relaxed) {
                    if let Ok(stream) = UnixStream::connect(&socket) {
                        if !thread_shared.adopt(&stream) {
                            return;
                        }
                        backoff = BACKOFF_INITIAL;
                        let mut reader = BufReader::new(stream);
                        let mut line = Vec::new();
                        while matches!(reader.read_until(b'\n', &mut line), Ok(n) if n > 0) {
                            if line.starts_with(b"configreloaded>>") && !on_config_reloaded() {
                                return;
                            }
                            line.clear();
                        }
                    }
                    sleep_interruptible(backoff, stop);
                    backoff = (backoff * 2).min(BACKOFF_MAX);
                }
            })
            .ok()?;
        Some(EventListener { shared })
    }
}

#[cfg(target_os = "linux")]
pub use platform::{query_hyprland_chrome, spawn_event_listener, EventListener};

#[cfg(not(target_os = "linux"))]
pub fn query_hyprland_chrome() -> (u32, u32) {
    (DEFAULT_RADIUS, DEFAULT_BORDER_SIZE)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_option_json() {
        assert_eq!(
            parse_option_int(r#"{"option": "decoration:rounding", "int": 10, "set": true}"#),
            Some(10)
        );
        assert_eq!(
            parse_option_int(r#"{"option": "general:border_size", "int": 2, "set": true}"#),
            Some(2)
        );
        assert_eq!(
            parse_option_int(r#"{"option": "decoration:rounding", "int": 0, "set": false}"#),
            Some(0)
        );
    }

    #[test]
    fn clamps_negative_and_rejects_malformed_option_json() {
        assert_eq!(
            parse_option_int(r#"{"option": "decoration:rounding", "int": -5}"#),
            Some(0)
        );
        assert_eq!(
            parse_option_int(r#"{"option": "decoration:rounding", "float": 4.5}"#),
            None
        );
        assert_eq!(parse_option_int("not json"), None);
        assert_eq!(
            parse_option_int(r#"{"option": "decoration:rounding", "int": "10"}"#),
            None
        );
    }

    #[cfg(target_os = "linux")]
    mod socket {
        use super::super::platform::{listen_at, query_chrome_at};
        use super::*;
        use std::io::{Read, Write};
        use std::os::unix::net::UnixListener;
        use std::sync::mpsc;
        use std::time::Duration;
        use tempfile::TempDir;

        const WAIT: Duration = Duration::from_secs(3);

        #[test]
        fn queries_options_over_the_request_socket_and_clamps() {
            let dir = TempDir::new().unwrap();
            let path = dir.path().join(".socket.sock");
            let listener = UnixListener::bind(&path).unwrap();
            let server = std::thread::spawn(move || {
                let mut seen = Vec::new();
                for reply in [r#"{"int": 99, "set": true}"#, r#"{"int": 2, "set": true}"#] {
                    let (mut stream, _) = listener.accept().unwrap();
                    let mut buf = [0u8; 256];
                    let n = stream.read(&mut buf).unwrap();
                    seen.push(String::from_utf8_lossy(&buf[..n]).into_owned());
                    stream.write_all(reply.as_bytes()).unwrap();
                }
                seen
            });

            assert_eq!(query_chrome_at(&path), (MAX_RADIUS, 2));
            assert_eq!(
                server.join().unwrap(),
                [
                    "j/getoption decoration:rounding",
                    "j/getoption general:border_size"
                ]
            );
        }

        #[test]
        fn falls_back_to_defaults_without_a_usable_reply() {
            let dir = TempDir::new().unwrap();
            let path = dir.path().join(".socket.sock");
            assert_eq!(
                query_chrome_at(&path),
                (DEFAULT_RADIUS, DEFAULT_BORDER_SIZE)
            );

            // Accepts into the backlog but never answers, like a hung compositor.
            let _silent = UnixListener::bind(&path).unwrap();
            assert_eq!(
                query_chrome_at(&path),
                (DEFAULT_RADIUS, DEFAULT_BORDER_SIZE)
            );
        }

        #[test]
        fn event_listener_reports_reloads_and_disconnects_on_drop() {
            let dir = TempDir::new().unwrap();
            let path = dir.path().join(".socket2.sock");
            let server = UnixListener::bind(&path).unwrap();
            let (tx, rx) = mpsc::channel();
            let listener = listen_at(path, move || tx.send(()).is_ok()).unwrap();

            let (mut stream, _) = server.accept().unwrap();
            stream.write_all(b"workspace>>2\nconfigrel").unwrap();
            stream.write_all(b"oaded>>\n").unwrap();
            rx.recv_timeout(WAIT).expect("reload is reported");

            drop(listener);
            stream.set_read_timeout(Some(WAIT)).unwrap();
            assert_eq!(stream.read(&mut [0u8; 8]).unwrap(), 0);
            assert!(rx.recv_timeout(WAIT).is_err());
        }
    }
}
