pub mod hyprland;
pub mod palette;

pub use palette::{OmarchyChrome, OmarchyMode, OmarchyPalette, OmarchyThemeSnapshot};

use palette::ShellBorders;
use std::io::Read;
use std::path::Path;
use tauri::Manager;

pub const OMARCHY_THEME_CHANGED_EVENT: &str = "fork-ade://omarchy-theme-changed";

const MAX_TOML_BYTES: u64 = 64 * 1024;
const MAX_THEME_NAME_BYTES: u64 = 1024;
#[cfg(any(target_os = "linux", test))]
const MAX_OS_RELEASE_BYTES: u64 = 16 * 1024;

pub fn unavailable_snapshot() -> OmarchyThemeSnapshot {
    OmarchyThemeSnapshot {
        available: false,
        theme_name: None,
        mode: OmarchyMode::Dark,
        palette: None,
        chrome: OmarchyChrome {
            radius: hyprland::DEFAULT_RADIUS,
            border_size: hyprland::DEFAULT_BORDER_SIZE,
            active_border: None,
            control_border: None,
            focus_border: None,
            popup_border: None,
        },
    }
}

fn read_bounded_utf8(path: &Path, max_bytes: u64) -> Option<String> {
    let file = std::fs::File::open(path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > max_bytes {
        return None;
    }
    let mut buf = String::new();
    file.take(max_bytes + 1).read_to_string(&mut buf).ok()?;
    if buf.len() as u64 > max_bytes {
        return None;
    }
    Some(buf)
}

#[cfg(any(target_os = "linux", test))]
fn detect_omarchy_available_with(
    current_dir: &Path,
    os_release_path: &Path,
    omarchy_path_env: Option<&str>,
    system_version_path: &Path,
) -> bool {
    if current_dir.join("theme").join("colors.toml").is_file() {
        return true;
    }
    if read_bounded_utf8(os_release_path, MAX_OS_RELEASE_BYTES)
        .is_some_and(|s| palette::is_omarchy_os_release(&s))
    {
        return true;
    }
    if omarchy_path_env
        .filter(|s| !s.is_empty())
        .is_some_and(|p| Path::new(p).join("version").is_file())
    {
        return true;
    }
    system_version_path.is_file()
}

#[cfg(target_os = "linux")]
pub fn detect_omarchy_available(
    current_dir: &Path,
    os_release_path: &Path,
    omarchy_path_env: Option<&str>,
) -> bool {
    detect_omarchy_available_with(
        current_dir,
        os_release_path,
        omarchy_path_env,
        Path::new("/usr/share/omarchy/version"),
    )
}

pub fn read_snapshot_from(
    current_dir: &Path,
    user_shell_toml: Option<&Path>,
    available: bool,
    radius: u32,
    border_size: u32,
) -> OmarchyThemeSnapshot {
    if !available {
        return unavailable_snapshot();
    }

    let theme_dir = current_dir.join("theme");
    let has_light_mode = theme_dir.join("light.mode").exists();
    let theme_name = read_bounded_utf8(&current_dir.join("theme.name"), MAX_THEME_NAME_BYTES)
        .and_then(|raw| palette::format_theme_display_name(&raw));

    let parsed = read_bounded_utf8(&theme_dir.join("colors.toml"), MAX_TOML_BYTES)
        .and_then(|raw| palette::parse_colors_toml(&raw, has_light_mode));

    let (mode, parsed_palette) = match parsed {
        Some((mode, p)) => (mode, Some(p)),
        None => (
            if has_light_mode {
                OmarchyMode::Light
            } else {
                OmarchyMode::Dark
            },
            None,
        ),
    };

    let borders = match &parsed_palette {
        Some(p) => {
            let theme_shell = read_bounded_utf8(&theme_dir.join("shell.toml"), MAX_TOML_BYTES);
            let user_shell =
                user_shell_toml.and_then(|path| read_bounded_utf8(path, MAX_TOML_BYTES));
            palette::parse_shell_toml_borders(theme_shell.as_deref(), user_shell.as_deref(), p)
        }
        None => ShellBorders::default(),
    };

    OmarchyThemeSnapshot {
        available: true,
        theme_name,
        mode,
        palette: parsed_palette,
        chrome: OmarchyChrome {
            radius: radius.min(hyprland::MAX_RADIUS),
            border_size: border_size.min(hyprland::MAX_BORDER_SIZE),
            active_border: borders.active_border,
            control_border: borders.control_border,
            focus_border: borders.focus_border,
            popup_border: borders.popup_border,
        },
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use super::*;
    use notify::{Config, Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
    use std::collections::HashSet;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc::{self, RecvTimeoutError};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};
    use tauri::{AppHandle, Emitter};

    const DEBOUNCE_QUIET: Duration = Duration::from_millis(80);
    const DEBOUNCE_MAX: Duration = Duration::from_millis(300);

    pub fn omarchy_current_dir() -> Option<PathBuf> {
        dirs::home_dir().map(|h| {
            h.join(".local")
                .join("state")
                .join("omarchy")
                .join("current")
        })
    }

    pub fn omarchy_config_dir() -> Option<PathBuf> {
        dirs::home_dir().map(|h| h.join(".config").join("omarchy"))
    }

    pub fn read_live_snapshot() -> OmarchyThemeSnapshot {
        let Some(current_dir) = omarchy_current_dir() else {
            return unavailable_snapshot();
        };
        let omarchy_path_env = std::env::var("OMARCHY_PATH").ok();
        let available = detect_omarchy_available(
            &current_dir,
            Path::new("/etc/os-release"),
            omarchy_path_env.as_deref(),
        );
        if !available {
            return unavailable_snapshot();
        }
        let (radius, border_size) = hyprland::query_hyprland_chrome();
        let user_shell = omarchy_config_dir().map(|d| d.join("shell.toml"));
        read_snapshot_from(
            &current_dir,
            user_shell.as_deref(),
            true,
            radius,
            border_size,
        )
    }

    enum WatchSignal {
        Changed,
        Stop,
    }

    pub(super) struct ActiveWatcher {
        stop: Arc<AtomicBool>,
        publish_gate: Arc<Mutex<bool>>,
        wake_tx: mpsc::Sender<WatchSignal>,
        latest: Arc<Mutex<OmarchyThemeSnapshot>>,
        _hyprland: Option<hyprland::EventListener>,
    }

    impl ActiveWatcher {
        pub(super) fn latest(&self) -> OmarchyThemeSnapshot {
            self.latest
                .lock()
                .expect("omarchy snapshot poisoned")
                .clone()
        }
    }

    impl Drop for ActiveWatcher {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Release);
            let _ = self.wake_tx.send(WatchSignal::Stop);
            // Synchronize retirement with publication so a worker finishing
            // read_snapshot() cannot emit after a replacement watcher starts.
            let mut retired = self
                .publish_gate
                .lock()
                .expect("omarchy publish gate poisoned");
            *retired = true;
        }
    }

    #[derive(Default)]
    struct WatchStateInner {
        subscribers: HashSet<String>,
        watcher: Option<ActiveWatcher>,
    }

    #[derive(Default)]
    pub struct OmarchyWatchState {
        inner: Mutex<WatchStateInner>,
    }

    fn nearest_existing_ancestor(path: &Path) -> Option<PathBuf> {
        let mut cursor = Some(path);
        while let Some(dir) = cursor {
            if dir.is_dir() {
                return Some(dir.to_path_buf());
            }
            cursor = dir.parent();
        }
        None
    }

    fn collect_watch_targets(current_dir: &Path, config_dir: Option<&Path>) -> Vec<PathBuf> {
        let mut seen = HashSet::new();
        let mut targets = Vec::new();
        let mut push_unique = |path: PathBuf| {
            if path.is_dir() && seen.insert(path.clone()) {
                targets.push(path);
            }
        };

        if let Some(ancestor) = nearest_existing_ancestor(current_dir) {
            push_unique(ancestor);
        }
        if let Some(parent) = current_dir.parent() {
            if let Some(ancestor) = nearest_existing_ancestor(parent) {
                push_unique(ancestor);
            }
        }
        push_unique(current_dir.to_path_buf());
        push_unique(current_dir.join("theme"));

        if let Some(cfg) = config_dir {
            if let Some(ancestor) = nearest_existing_ancestor(cfg) {
                push_unique(ancestor);
            }
            push_unique(cfg.to_path_buf());
        }

        targets
    }

    // Re-arming clears stale inotify descriptors after atomic `rm -rf theme && mv next-theme theme` swaps.
    fn arm_watches(
        watcher: &mut RecommendedWatcher,
        armed: &mut Vec<PathBuf>,
        current_dir: &Path,
        config_dir: Option<&Path>,
    ) {
        for old in armed.drain(..) {
            let _ = watcher.unwatch(&old);
        }
        for target in collect_watch_targets(current_dir, config_dir) {
            if watcher.watch(&target, RecursiveMode::NonRecursive).is_ok() {
                armed.push(target);
            }
        }
    }

    pub(super) fn spawn_watcher<R, E>(
        current_dir: PathBuf,
        config_dir: Option<PathBuf>,
        initial: OmarchyThemeSnapshot,
        enable_hyprland: bool,
        read_snapshot: R,
        on_change: E,
    ) -> Result<ActiveWatcher, String>
    where
        R: Fn() -> OmarchyThemeSnapshot + Send + 'static,
        E: Fn(OmarchyThemeSnapshot) + Send + 'static,
    {
        let (tx, rx) = mpsc::channel::<WatchSignal>();
        let stop = Arc::new(AtomicBool::new(false));

        let fs_tx = tx.clone();
        let mut watcher = RecommendedWatcher::new(
            move |res: notify::Result<Event>| {
                let Ok(ev) = res else { return };
                // Ignore read-access notifications so our own snapshot reads do not self-trigger.
                if matches!(ev.kind, EventKind::Access(_)) {
                    return;
                }
                let _ = fs_tx.send(WatchSignal::Changed);
            },
            Config::default(),
        )
        .map_err(|e| e.to_string())?;

        let mut armed = Vec::new();
        arm_watches(
            &mut watcher,
            &mut armed,
            &current_dir,
            config_dir.as_deref(),
        );

        // A swap may land between the initial read and arming watches, so the
        // thread re-reads once, debounced to avoid emitting mid-swap state.
        let _ = tx.send(WatchSignal::Changed);

        let hypr_tx = tx.clone();
        let hyprland_events = enable_hyprland
            .then(|| {
                hyprland::spawn_event_listener(move || hypr_tx.send(WatchSignal::Changed).is_ok())
            })
            .flatten();

        let latest = Arc::new(Mutex::new(initial));
        let publish_gate = Arc::new(Mutex::new(false));
        let thread_latest = Arc::clone(&latest);
        let thread_publish_gate = Arc::clone(&publish_gate);
        let thread_stop = Arc::clone(&stop);
        std::thread::Builder::new()
            .name("fork-ade-omarchy-watch".into())
            .spawn(move || {
                let mut watcher = watcher;
                let mut armed = armed;

                loop {
                    match rx.recv() {
                        Ok(WatchSignal::Changed) => {}
                        Ok(WatchSignal::Stop) | Err(_) => return,
                    }
                    if thread_stop.load(Ordering::Acquire) {
                        return;
                    }

                    let deadline = Instant::now() + DEBOUNCE_MAX;
                    loop {
                        let remaining = deadline.saturating_duration_since(Instant::now());
                        if remaining.is_zero() {
                            break;
                        }
                        match rx.recv_timeout(DEBOUNCE_QUIET.min(remaining)) {
                            Ok(WatchSignal::Changed) => continue,
                            Ok(WatchSignal::Stop) | Err(RecvTimeoutError::Disconnected) => return,
                            Err(RecvTimeoutError::Timeout) => break,
                        }
                    }

                    if thread_stop.load(Ordering::Acquire) {
                        return;
                    }

                    arm_watches(
                        &mut watcher,
                        &mut armed,
                        &current_dir,
                        config_dir.as_deref(),
                    );
                    let next = read_snapshot();
                    let retired = thread_publish_gate
                        .lock()
                        .expect("omarchy publish gate poisoned");
                    if *retired || thread_stop.load(Ordering::Acquire) {
                        return;
                    }
                    {
                        let mut latest = thread_latest.lock().expect("omarchy snapshot poisoned");
                        if next == *latest {
                            continue;
                        }
                        *latest = next.clone();
                    }
                    on_change(next);
                }
            })
            .map_err(|e| e.to_string())?;

        Ok(ActiveWatcher {
            stop,
            publish_gate,
            wake_tx: tx,
            latest,
            _hyprland: hyprland_events,
        })
    }

    impl OmarchyWatchState {
        pub fn snapshot(&self) -> OmarchyThemeSnapshot {
            self.snapshot_or(read_live_snapshot)
        }

        pub(super) fn snapshot_or(
            &self,
            read: impl FnOnce() -> OmarchyThemeSnapshot,
        ) -> OmarchyThemeSnapshot {
            let cached = {
                let guard = self.inner.lock().expect("omarchy watch state poisoned");
                guard.watcher.as_ref().map(ActiveWatcher::latest)
            };
            cached.unwrap_or_else(read)
        }

        pub fn subscribe(
            &self,
            label: &str,
            app: &AppHandle,
        ) -> Result<OmarchyThemeSnapshot, String> {
            let Some(current_dir) = omarchy_current_dir() else {
                return Ok(unavailable_snapshot());
            };
            self.subscribe_with(label, read_live_snapshot, |initial| {
                let emit_app = app.clone();
                spawn_watcher(
                    current_dir,
                    omarchy_config_dir(),
                    initial,
                    true,
                    read_live_snapshot,
                    move |next| {
                        let _ = emit_app.emit(OMARCHY_THEME_CHANGED_EVENT, next);
                    },
                )
            })
        }

        // The disk and Hyprland read stays outside the lock: release_window
        // takes it on the UI thread when a window is destroyed.
        pub(super) fn subscribe_with(
            &self,
            label: &str,
            read: impl FnOnce() -> OmarchyThemeSnapshot,
            spawn: impl FnOnce(OmarchyThemeSnapshot) -> Result<ActiveWatcher, String>,
        ) -> Result<OmarchyThemeSnapshot, String> {
            let snapshot = self.snapshot_or(read);
            if !snapshot.available {
                return Ok(snapshot);
            }
            let mut guard = self.inner.lock().expect("omarchy watch state poisoned");
            let watcher = match guard.watcher.take() {
                Some(active) => active,
                None => spawn(snapshot)?,
            };
            let latest = watcher.latest();
            guard.watcher = Some(watcher);
            guard.subscribers.insert(label.to_string());
            Ok(latest)
        }

        pub fn release_window(&self, label: &str) {
            let retired = {
                let mut guard = self.inner.lock().expect("omarchy watch state poisoned");
                guard.subscribers.remove(label);
                if guard.subscribers.is_empty() {
                    guard.watcher.take()
                } else {
                    None
                }
            };
            drop(retired);
        }

        pub fn shutdown(&self) {
            let retired = {
                let mut guard = self.inner.lock().expect("omarchy watch state poisoned");
                guard.subscribers.clear();
                guard.watcher.take()
            };
            drop(retired);
        }
    }
}

#[cfg(not(target_os = "linux"))]
mod platform {
    use super::*;
    use tauri::AppHandle;

    #[derive(Default)]
    pub struct OmarchyWatchState {}

    impl OmarchyWatchState {
        pub fn snapshot(&self) -> OmarchyThemeSnapshot {
            unavailable_snapshot()
        }

        pub fn subscribe(
            &self,
            _label: &str,
            _app: &AppHandle,
        ) -> Result<OmarchyThemeSnapshot, String> {
            Ok(unavailable_snapshot())
        }

        pub fn release_window(&self, _label: &str) {}

        pub fn shutdown(&self) {}
    }
}

pub use platform::OmarchyWatchState;

// Sync commands run on the GTK main thread, so anything touching disk or the
// compositor goes through the blocking pool instead.
#[tauri::command]
pub async fn omarchy_theme_snapshot(app: tauri::AppHandle) -> Result<OmarchyThemeSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || app.state::<OmarchyWatchState>().snapshot())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn omarchy_theme_watch_start(
    window: tauri::WebviewWindow,
) -> Result<OmarchyThemeSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let app = window.app_handle();
        let state = app.state::<OmarchyWatchState>();
        let snapshot = state.subscribe(window.label(), app);
        // The window can be destroyed, and already released, while this runs.
        if app.get_webview_window(window.label()).is_none() {
            state.release_window(window.label());
        }
        snapshot
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn omarchy_theme_watch_stop(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, OmarchyWatchState>,
) -> Result<(), String> {
    state.release_window(window.label());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    const DARK_COLORS: &str = r##"
mode = "dark"
background = "#1a1b26"
foreground = "#c0caf5"
accent = "#7aa2f7"
"##;

    #[cfg(target_os = "linux")]
    const LIGHT_COLORS: &str = r##"
mode = "light"
background = "#eff1f5"
foreground = "#4c4f69"
accent = "#1e66f5"
"##;

    #[test]
    fn detects_omarchy_across_signals() {
        let dir = TempDir::new().unwrap();
        let current = dir.path().join("current");
        let os_release = dir.path().join("os-release");
        let omarchy_path = dir.path().join("omarchy-share");
        let sys_version = dir.path().join("missing-sys-version");

        assert!(!detect_omarchy_available_with(
            &current,
            &os_release,
            None,
            &sys_version
        ));

        fs::write(&os_release, "ID=omarchy\n").unwrap();
        assert!(detect_omarchy_available_with(
            &current,
            &os_release,
            None,
            &sys_version
        ));

        fs::write(&os_release, "ID=arch\n").unwrap();
        assert!(!detect_omarchy_available_with(
            &current,
            &os_release,
            None,
            &sys_version
        ));

        fs::create_dir_all(&omarchy_path).unwrap();
        fs::write(omarchy_path.join("version"), "4.6.2\n").unwrap();
        assert!(detect_omarchy_available_with(
            &current,
            &os_release,
            omarchy_path.to_str(),
            &sys_version
        ));

        fs::create_dir_all(current.join("theme")).unwrap();
        fs::write(current.join("theme").join("colors.toml"), DARK_COLORS).unwrap();
        assert!(detect_omarchy_available_with(
            &current,
            &os_release,
            None,
            &sys_version
        ));
    }

    #[test]
    fn reads_snapshot_with_shell_and_user_override() {
        let dir = TempDir::new().unwrap();
        let current = dir.path().join("current");
        let theme = current.join("theme");
        let user_shell = dir.path().join("user-shell.toml");
        fs::create_dir_all(&theme).unwrap();
        fs::write(current.join("theme.name"), "tokyo-night\n").unwrap();
        fs::write(theme.join("colors.toml"), DARK_COLORS).unwrap();
        fs::write(
            theme.join("shell.toml"),
            "[hyprland]\nactive-border = \"rgba(7aa2f7ff)\"\n[popups]\nborder = \"hyprland.active-border\"\n",
        )
        .unwrap();
        fs::write(
            &user_shell,
            "[controls]\nnormal-border = \"foreground\"\nnormal-border-alpha = 0.5\n",
        )
        .unwrap();

        let snap = read_snapshot_from(&current, Some(&user_shell), true, 12, 2);
        assert!(snap.available);
        assert_eq!(snap.theme_name.as_deref(), Some("Tokyo Night"));
        assert_eq!(snap.mode, OmarchyMode::Dark);
        assert_eq!(snap.chrome.radius, 12);
        assert_eq!(snap.chrome.border_size, 2);
        assert_eq!(snap.chrome.active_border.as_deref(), Some("#7aa2f7"));
        assert_eq!(snap.chrome.popup_border.as_deref(), Some("#7aa2f7"));
        assert_eq!(
            snap.chrome.control_border.as_deref(),
            Some("rgba(192, 202, 245, 0.5)")
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn watcher_catches_atomic_theme_swap_and_followup_edit() {
        use std::sync::mpsc;
        use std::time::Duration;

        let dir = TempDir::new().unwrap();
        let current = dir.path().join("current");
        let config = dir.path().join("config");
        let theme = current.join("theme");
        fs::create_dir_all(&theme).unwrap();
        fs::create_dir_all(&config).unwrap();
        fs::write(current.join("theme.name"), "tokyo-night\n").unwrap();
        fs::write(theme.join("colors.toml"), DARK_COLORS).unwrap();

        let user_shell = config.join("shell.toml");
        let initial = read_snapshot_from(&current, Some(&user_shell), true, 0, 1);
        assert_eq!(initial.theme_name.as_deref(), Some("Tokyo Night"));
        assert_eq!(initial.mode, OmarchyMode::Dark);

        let (events_tx, events_rx) = mpsc::channel::<OmarchyThemeSnapshot>();
        let read_current = current.clone();
        let read_user_shell = user_shell.clone();
        let _active = platform::spawn_watcher(
            current.clone(),
            Some(config.clone()),
            initial,
            false,
            move || read_snapshot_from(&read_current, Some(&read_user_shell), true, 0, 1),
            move |snap| {
                let _ = events_tx.send(snap);
            },
        )
        .expect("watcher starts");

        // Simulate `omarchy-theme-set`: rm -rf theme && mv next-theme theme + update theme.name.
        let next_theme = current.join("next-theme");
        fs::create_dir_all(&next_theme).unwrap();
        fs::write(next_theme.join("colors.toml"), LIGHT_COLORS).unwrap();
        fs::remove_dir_all(&theme).unwrap();
        fs::rename(&next_theme, &theme).unwrap();
        fs::write(current.join("theme.name"), "catppuccin-latte\n").unwrap();

        let swapped = events_rx
            .recv_timeout(Duration::from_secs(3))
            .expect("receives atomic swap event");
        assert_eq!(swapped.theme_name.as_deref(), Some("Catppuccin Latte"));
        assert_eq!(swapped.mode, OmarchyMode::Light);
        assert_eq!(
            swapped.palette.as_ref().map(|p| p.background.as_str()),
            Some("#eff1f5")
        );

        // Verify the newly swapped `theme/` inode is now watched for in-place edits too.
        fs::write(
            theme.join("colors.toml"),
            "mode = \"light\"\nbackground = \"#ffffff\"\nforeground = \"#111111\"\n",
        )
        .unwrap();
        let edited = events_rx
            .recv_timeout(Duration::from_secs(3))
            .expect("receives follow-up in-place edit event");
        assert_eq!(
            edited.palette.as_ref().map(|p| p.background.as_str()),
            Some("#ffffff")
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn live_watcher_serves_cached_snapshots_until_the_last_window_leaves() {
        use std::cell::Cell;
        use std::sync::mpsc;
        use std::time::Duration;

        let dir = TempDir::new().unwrap();
        let current = dir.path().join("current");
        let theme = current.join("theme");
        fs::create_dir_all(&theme).unwrap();
        fs::write(theme.join("colors.toml"), DARK_COLORS).unwrap();

        let reads = Cell::new(0);
        let read = || {
            reads.set(reads.get() + 1);
            read_snapshot_from(&current, None, true, 0, 1)
        };
        let (events_tx, events_rx) = mpsc::channel();
        let spawn = |initial| {
            let watched = current.clone();
            let events_tx = events_tx.clone();
            platform::spawn_watcher(
                current.clone(),
                None,
                initial,
                false,
                move || read_snapshot_from(&watched, None, true, 0, 1),
                move |snap| {
                    let _ = events_tx.send(snap);
                },
            )
        };

        let state = OmarchyWatchState::default();
        let first = state.subscribe_with("main", read, spawn).unwrap();
        assert_eq!(first.mode, OmarchyMode::Dark);
        assert_eq!(state.snapshot_or(read), first);
        assert_eq!(state.subscribe_with("settings", read, spawn), Ok(first));
        assert_eq!(reads.get(), 1);

        fs::write(theme.join("colors.toml"), LIGHT_COLORS).unwrap();
        let changed = events_rx
            .recv_timeout(Duration::from_secs(3))
            .expect("receives edit event");
        assert_eq!(changed.mode, OmarchyMode::Light);
        assert_eq!(state.snapshot_or(read), changed);
        assert_eq!(reads.get(), 1);

        state.release_window("settings");
        state.snapshot_or(read);
        assert_eq!(reads.get(), 1);
        state.release_window("main");
        state.snapshot_or(read);
        assert_eq!(reads.get(), 2);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn retired_watcher_does_not_publish_after_drop() {
        use std::sync::{mpsc, Arc, Barrier};
        use std::time::Duration;

        let dir = TempDir::new().unwrap();
        let current = dir.path().join("current");
        let theme = current.join("theme");
        fs::create_dir_all(&theme).unwrap();
        fs::write(theme.join("colors.toml"), DARK_COLORS).unwrap();

        let initial = read_snapshot_from(&current, None, true, 0, 1);
        let entered_read = Arc::new(Barrier::new(2));
        let release_read = Arc::new(Barrier::new(2));
        let worker_entered = Arc::clone(&entered_read);
        let worker_release = Arc::clone(&release_read);
        let read_current = current.clone();
        let (events_tx, events_rx) = mpsc::channel();

        let watcher = platform::spawn_watcher(
            current.clone(),
            None,
            initial,
            false,
            move || {
                worker_entered.wait();
                worker_release.wait();
                read_snapshot_from(&read_current, None, true, 0, 1)
            },
            move |snap| {
                let _ = events_tx.send(snap);
            },
        )
        .expect("watcher starts");

        fs::write(theme.join("colors.toml"), LIGHT_COLORS).unwrap();
        entered_read.wait();
        drop(watcher);
        release_read.wait();

        assert!(events_rx.recv_timeout(Duration::from_millis(200)).is_err());
    }
}
