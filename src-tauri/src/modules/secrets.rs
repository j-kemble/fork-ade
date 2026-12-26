// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
//! Secret storage with platform-appropriate backends.
//!
//! - macOS: macOS Keychain (via `keyring` crate)
//! - Windows: Credential Manager (via `keyring` crate)
//! - Linux: a file in the app's local data dir, mode 0600. The default
//!   `keyring` backend on Linux is the Secret Service over D-Bus, which
//!   silently fails on systems without gnome-keyring/kwallet (and on the
//!   "login" collection not being created). For an open-source desktop
//!   app shipped via AppImage/deb/rpm, we cannot assume a keyring daemon
//!   exists. The file backend is the same approach Brave/Chromium fall
//!   back to in that scenario; user-only file permissions provide the
//!   isolation the secret-service collection would have otherwise.
//!
//! The frontend talks to `secrets_get`, `secrets_set`, `secrets_delete`,
//! and `secrets_get_all`. The platform backend is selected in Rust.
//!
//! All commands take `&AppHandle` so we can resolve the data directory
//! once via Tauri's path API.

use std::sync::Mutex;

use tauri::AppHandle;

#[cfg(target_os = "linux")]
use std::collections::HashMap;
#[cfg(target_os = "linux")]
use std::fs;
#[cfg(target_os = "linux")]
use std::path::{Path, PathBuf};
#[cfg(target_os = "linux")]
use tauri::Manager;

#[derive(Default)]
pub struct SecretsState {
    #[cfg(target_os = "linux")]
    cache: Mutex<Option<CachedStore>>,
    #[cfg(not(target_os = "linux"))]
    _phantom: Mutex<()>,
}

#[cfg(target_os = "linux")]
struct CachedStore {
    stamp: Option<FileStamp>,
    map: HashMap<String, String>,
}

#[cfg(target_os = "linux")]
#[derive(PartialEq, Eq)]
struct FileStamp {
    dev: u64,
    ino: u64,
    len: u64,
    mtime: (i64, i64),
    ctime: (i64, i64),
}

#[cfg(target_os = "linux")]
fn file_stamp(path: &Path) -> Result<Option<FileStamp>, String> {
    use std::os::unix::fs::MetadataExt;
    match fs::symlink_metadata(path) {
        Ok(metadata) => Ok(Some(FileStamp {
            dev: metadata.dev(),
            ino: metadata.ino(),
            len: metadata.len(),
            mtime: (metadata.mtime(), metadata.mtime_nsec()),
            ctime: (metadata.ctime(), metadata.ctime_nsec()),
        })),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

/// Serializes access with other processes until dropped. It lives next to the
/// store because every write replaces the store file itself.
#[cfg(target_os = "linux")]
struct FileLock(#[allow(dead_code)] fs::File);

#[cfg(target_os = "linux")]
const LOCK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);
#[cfg(target_os = "linux")]
const MAX_STORE_BYTES: u64 = 2 * 1024 * 1024;

#[cfg(target_os = "linux")]
impl FileLock {
    fn acquire(store: &Path, operation: libc::c_int) -> Result<Option<Self>, String> {
        use std::os::fd::AsRawFd;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let lock_path = store.with_extension("json.lock");
        let is_read = operation == libc::LOCK_SH;
        let file = match fs::OpenOptions::new()
            .read(true)
            .write(!is_read)
            .create(!is_read)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&lock_path)
        {
            Ok(file) => file,
            Err(error)
                if is_read
                    && matches!(
                        error.kind(),
                        std::io::ErrorKind::NotFound
                            | std::io::ErrorKind::PermissionDenied
                            | std::io::ErrorKind::ReadOnlyFilesystem
                    ) =>
            {
                return Ok(None);
            }
            Err(error) => return Err(format!("secrets lock: {error}")),
        };
        if !is_read {
            let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
        }
        let deadline = std::time::Instant::now() + LOCK_TIMEOUT;
        // Closing the file releases the lock. Use LOCK_NB so a hung peer
        // cannot wedge all secrets IPC indefinitely.
        while unsafe { libc::flock(file.as_raw_fd(), operation | libc::LOCK_NB) } != 0 {
            let error = std::io::Error::last_os_error();
            if error.kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            if error.kind() == std::io::ErrorKind::WouldBlock
                && std::time::Instant::now() < deadline
            {
                std::thread::sleep(std::time::Duration::from_millis(10));
                continue;
            }
            return Err(format!("secrets lock: {error}"));
        }
        Ok(Some(Self(file)))
    }
}

#[cfg(target_os = "linux")]
pub(crate) fn key(service: &str, account: &str) -> String {
    format!("{}::{}", service, account)
}

#[cfg(target_os = "linux")]
fn store_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    secure_store_dir(&dir).map_err(|error| error.to_string())?;
    Ok(dir.join("secrets.json"))
}

#[cfg(target_os = "linux")]
fn secure_store_dir(dir: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)?;
    // Checking and changing one open directory leaves no gap in which a
    // symlink could be planted.
    fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(dir)
        .map_err(|e| {
            std::io::Error::new(
                e.kind(),
                format!("secrets directory must not be a symlink: {e}"),
            )
        })?
        .set_permissions(fs::Permissions::from_mode(0o700))
}

#[cfg(target_os = "linux")]
enum ReadStoreError {
    Parse(String),
    Other(String),
}

#[cfg(target_os = "linux")]
pub(crate) fn read_store_at(path: &Path) -> Result<HashMap<String, String>, String> {
    read_store_checked(path).map_err(|error| match error {
        ReadStoreError::Parse(message) | ReadStoreError::Other(message) => message,
    })
}

#[cfg(target_os = "linux")]
fn read_store_checked(path: &Path) -> Result<HashMap<String, String>, ReadStoreError> {
    use std::io::Read;
    use std::os::unix::fs::OpenOptionsExt;
    let other = |error: std::io::Error| ReadStoreError::Other(error.to_string());
    let file = match fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
    {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(HashMap::new()),
        Err(error) => return Err(other(error)),
    };
    let metadata = file.metadata().map_err(other)?;
    if !metadata.is_file() {
        return Err(ReadStoreError::Other(
            "secrets store is not a regular file".into(),
        ));
    }
    let mut bytes = Vec::new();
    file.take(MAX_STORE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(other)?;
    if bytes.len() as u64 > MAX_STORE_BYTES {
        return Err(ReadStoreError::Other(
            "secrets store exceeds maximum size".into(),
        ));
    }
    serde_json::from_slice(&bytes).map_err(|error| ReadStoreError::Parse(error.to_string()))
}

// Some filesystems cannot sync a directory at all, which is not a failure.
#[cfg(target_os = "linux")]
fn dir_sync_unsupported(error: &std::io::Error) -> bool {
    error.kind() == std::io::ErrorKind::Unsupported
        || matches!(
            error.raw_os_error(),
            Some(libc::EINVAL | libc::EBADF | libc::EROFS | libc::EOPNOTSUPP)
        )
}

#[cfg(all(test, target_os = "linux"))]
pub(crate) fn write_store_at(path: &Path, map: &HashMap<String, String>) -> Result<(), String> {
    commit_store_at(stage_store_at(path, map)?, path)
}

#[cfg(target_os = "linux")]
fn stage_store_at(
    path: &Path,
    map: &HashMap<String, String>,
) -> Result<tempfile::NamedTempFile, String> {
    use std::io::Write;
    use std::os::unix::fs::PermissionsExt;

    let dir = path.parent().ok_or("secrets file has no parent")?;
    let bytes = serde_json::to_vec(map).map_err(|e| e.to_string())?;
    let mut file = tempfile::NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
    file.as_file()
        .set_permissions(fs::Permissions::from_mode(0o600))
        .map_err(|e| e.to_string())?;
    file.write_all(&bytes).map_err(|e| e.to_string())?;
    file.as_file().sync_all().map_err(|e| e.to_string())?;
    Ok(file)
}

#[cfg(target_os = "linux")]
fn commit_store_at(file: tempfile::NamedTempFile, path: &Path) -> Result<(), String> {
    let dir = path.parent().ok_or("secrets file has no parent")?;
    file.persist(path).map_err(|e| e.error.to_string())?;
    // Makes the rename durable.
    match fs::File::open(dir).and_then(|dir| dir.sync_all()) {
        Err(error) if !dir_sync_unsupported(&error) => Err(error.to_string()),
        _ => Ok(()),
    }
}

#[cfg(target_os = "linux")]
impl SecretsState {
    fn read<R>(
        &self,
        path: &Path,
        read: impl FnOnce(&HashMap<String, String>) -> R,
    ) -> Result<R, String> {
        self.read_with(path, read, || {})
    }

    fn read_with<R>(
        &self,
        path: &Path,
        read: impl FnOnce(&HashMap<String, String>) -> R,
        on_parse_error: impl FnOnce(),
    ) -> Result<R, String> {
        // Acquire the cross-process lock before the in-process mutex so a slow
        // peer never blocks unrelated cache operations.
        let _lock = FileLock::acquire(path, libc::LOCK_SH)?;
        let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        // Stamp before reading: a racing edit then looks stale next time.
        let mut stamp = file_stamp(path)?;
        let cached = match cache.take() {
            Some(cached) if cached.stamp == stamp => cached,
            _ => {
                let map = match read_store_checked(path) {
                    Ok(map) => map,
                    Err(ReadStoreError::Parse(error)) => {
                        on_parse_error();
                        let current = file_stamp(path)?;
                        if current == stamp {
                            return Err(error);
                        }
                        stamp = current;
                        read_store_at(path)?
                    }
                    Err(ReadStoreError::Other(error)) => return Err(error),
                };
                CachedStore { stamp, map }
            }
        };
        Ok(read(&cache.insert(cached).map))
    }

    fn update(
        &self,
        path: &Path,
        update: impl FnMut(&mut HashMap<String, String>),
    ) -> Result<(), String> {
        self.update_with(path, update, || {}, || {})
    }

    fn update_with(
        &self,
        path: &Path,
        mut update: impl FnMut(&mut HashMap<String, String>),
        mut on_parse_error: impl FnMut(),
        mut on_staged: impl FnMut(),
    ) -> Result<(), String> {
        let _lock = FileLock::acquire(path, libc::LOCK_EX)?;
        let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        // Never start from the cache: that would undo external edits.
        *cache = None;
        for _ in 0..3 {
            let before = file_stamp(path)?;
            let mut map = match read_store_checked(path) {
                Ok(map) => map,
                Err(ReadStoreError::Parse(error)) => {
                    on_parse_error();
                    if file_stamp(path)? != before {
                        continue;
                    }
                    return Err(error);
                }
                Err(ReadStoreError::Other(error)) => return Err(error),
            };
            update(&mut map);
            let staged = stage_store_at(path, &map)?;
            on_staged();
            if file_stamp(path)? != before {
                drop(staged);
                continue;
            }
            // Writers that ignore the lock can still change the store before rename.
            return commit_store_at(staged, path);
        }
        Err("conflict: secrets store modified concurrently".into())
    }
}

#[cfg(target_os = "linux")]
async fn with_state<R: Send + 'static>(
    app: AppHandle,
    run: impl FnOnce(&SecretsState, &Path) -> Result<R, String> + Send + 'static,
) -> Result<R, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = store_path(&app)?;
        run(&app.state::<SecretsState>(), &path)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(not(target_os = "linux"))]
fn entry(service: &str, account: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(service, account).map_err(|e| e.to_string())
}

#[cfg(not(target_os = "linux"))]
fn read_password(service: &str, account: &str) -> Result<Option<String>, String> {
    password_result(entry(service, account)?.get_password())
}

#[cfg(not(target_os = "linux"))]
fn password_result(result: keyring::Result<String>) -> Result<Option<String>, String> {
    match result {
        Ok(password) => Ok(Some(password)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

#[tauri::command]
pub async fn secrets_get(
    app: AppHandle,
    service: String,
    account: String,
) -> Result<Option<String>, String> {
    #[cfg(target_os = "linux")]
    {
        with_state(app, move |state, path| {
            state.read(path, |m| m.get(&key(&service, &account)).cloned())
        })
        .await
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = app;
        tauri::async_runtime::spawn_blocking(move || read_password(&service, &account))
            .await
            .map_err(|e| e.to_string())?
    }
}

#[tauri::command]
pub async fn secrets_set(
    app: AppHandle,
    service: String,
    account: String,
    password: String,
) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        with_state(app, move |state, path| {
            state.update(path, |m| {
                m.insert(key(&service, &account), password.clone());
            })
        })
        .await
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = app;
        tauri::async_runtime::spawn_blocking(move || {
            let e = entry(&service, &account)?;
            e.set_password(&password).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| e.to_string())?
    }
}

#[tauri::command]
pub async fn secrets_delete(
    app: AppHandle,
    service: String,
    account: String,
) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        with_state(app, move |state, path| {
            state.update(path, |m| {
                m.remove(&key(&service, &account));
            })
        })
        .await
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = app;
        tauri::async_runtime::spawn_blocking(move || {
            let e = entry(&service, &account)?;
            match e.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
                Err(err) => Err(err.to_string()),
            }
        })
        .await
        .map_err(|e| e.to_string())?
    }
}

#[cfg(all(test, not(target_os = "linux")))]
mod keyring_tests {
    use super::password_result;

    #[test]
    fn only_a_missing_entry_reads_as_no_password() {
        assert_eq!(password_result(Ok("p".into())), Ok(Some("p".into())));
        assert_eq!(password_result(Err(keyring::Error::NoEntry)), Ok(None));
        let locked = keyring::Error::NoStorageAccess("locked".into());
        assert!(password_result(Err(locked)).is_err());
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use std::os::unix::fs::MetadataExt;
    use tempfile::TempDir;

    #[test]
    fn tightens_an_existing_secrets_directory() {
        use std::os::unix::fs::PermissionsExt;
        let root = TempDir::new().unwrap();
        let dir = root.path().join("app");
        fs::create_dir(&dir).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
        secure_store_dir(&dir).unwrap();
        assert_eq!(fs::metadata(&dir).unwrap().mode() & 0o777, 0o700);
    }

    #[test]
    fn refuses_a_symlinked_secrets_directory() {
        use std::os::unix::fs::PermissionsExt;
        let root = TempDir::new().unwrap();
        let target = root.path().join("target");
        let link = root.path().join("app");
        fs::create_dir(&target).unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o755)).unwrap();
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert!(secure_store_dir(&link).is_err());
        assert_eq!(fs::metadata(&target).unwrap().mode() & 0o777, 0o755);
    }

    #[test]
    fn external_edits_are_visible_and_never_overwritten() {
        let tmp = TempDir::new().unwrap();
        let p = tmp.path().join("secrets.json");
        let state = SecretsState::default();
        let get = |name: &str| state.read(&p, |m| m.get(name).cloned()).unwrap();
        let set = |name: &str, value: &str| {
            let (name, value) = (name.to_owned(), value.to_owned());
            state.update(&p, |m| {
                m.insert(name.clone(), value.clone());
            })
        };

        assert_eq!(get("a"), None);
        set("a", "1").unwrap();
        assert_eq!(get("a").as_deref(), Some("1"));

        write_store_at(&p, &HashMap::from([("b".into(), "2".into())])).unwrap();
        assert_eq!(get("a"), None);
        assert_eq!(get("b").as_deref(), Some("2"));

        write_store_at(&p, &HashMap::from([("c".into(), "3".into())])).unwrap();
        set("d", "4").unwrap();
        assert_eq!((get("b"), get("c")), (None, Some("3".into())));

        fs::remove_file(&p).unwrap();
        assert_eq!(get("c"), None);
        set("e", "5").unwrap();
        assert_eq!(read_store_at(&p).unwrap().len(), 1);

        fs::write(&p, b"not json").unwrap();
        assert!(set("f", "6").is_err());
        assert_eq!(fs::read(&p).unwrap(), b"not json");
    }

    #[test]
    fn retries_an_outside_edit_after_staging() {
        let tmp = TempDir::new().unwrap();
        let path = tmp.path().join("secrets.json");
        let state = SecretsState::default();
        let mut outside = Some(HashMap::from([("outside".into(), "edit".into())]));
        state
            .update_with(
                &path,
                |map| {
                    map.insert("app".into(), "edit".into());
                },
                || panic!("unexpected parse error"),
                || {
                    if let Some(map) = outside.take() {
                        write_store_at(&path, &map).unwrap();
                    }
                },
            )
            .unwrap();
        assert_eq!(
            read_store_at(&path).unwrap(),
            HashMap::from([
                ("outside".into(), "edit".into()),
                ("app".into(), "edit".into())
            ])
        );
        assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 2);
    }

    #[test]
    fn conflicts_after_three_outside_edits_and_removes_every_staged_file() {
        let tmp = TempDir::new().unwrap();
        let path = tmp.path().join("secrets.json");
        let state = SecretsState::default();
        let mut attempts = 0;
        let error = state
            .update_with(
                &path,
                |map| {
                    map.insert("app".into(), "edit".into());
                },
                || panic!("unexpected parse error"),
                || {
                    attempts += 1;
                    write_store_at(
                        &path,
                        &HashMap::from([("outside".into(), attempts.to_string())]),
                    )
                    .unwrap();
                },
            )
            .unwrap_err();
        assert_eq!(attempts, 3);
        assert_eq!(error, "conflict: secrets store modified concurrently");
        assert_eq!(
            read_store_at(&path).unwrap(),
            HashMap::from([("outside".into(), "3".into())])
        );
        assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 2);
    }

    #[test]
    fn update_retries_a_torn_read_and_merges_both_edits() {
        let tmp = TempDir::new().unwrap();
        let path = tmp.path().join("secrets.json");
        fs::write(&path, br#"{"outside":"#).unwrap();
        let state = SecretsState::default();
        let mut parse_errors = 0;
        state
            .update_with(
                &path,
                |map| {
                    map.insert("app".into(), "edit".into());
                },
                || {
                    parse_errors += 1;
                    fs::write(&path, br#"{"outside":"edit"}"#).unwrap();
                },
                || {},
            )
            .unwrap();
        assert_eq!(parse_errors, 1);
        assert_eq!(
            read_store_at(&path).unwrap(),
            HashMap::from([
                ("outside".into(), "edit".into()),
                ("app".into(), "edit".into())
            ])
        );
    }

    #[test]
    fn read_retries_a_torn_read_once() {
        let tmp = TempDir::new().unwrap();
        let path = tmp.path().join("secrets.json");
        fs::write(&path, br#"{"outside":"#).unwrap();
        let state = SecretsState::default();
        let read = state
            .read_with(&path, Clone::clone, || {
                fs::write(&path, br#"{"outside":"edit"}"#).unwrap();
            })
            .unwrap();
        assert_eq!(read, HashMap::from([("outside".into(), "edit".into())]));

        fs::write(&path, br#"{"outside":"#).unwrap();
        let mut parse_errors = 0;
        let result = state.read_with(&path, Clone::clone, || {
            parse_errors += 1;
            fs::write(&path, br#"{"outside":"still incomplete"#).unwrap();
        });
        assert!(result.is_err());
        assert_eq!(parse_errors, 1);
    }

    #[test]
    fn unchanged_corrupt_store_stops_reads_and_updates() {
        let tmp = TempDir::new().unwrap();
        let path = tmp.path().join("secrets.json");
        fs::write(&path, b"not json").unwrap();
        let state = SecretsState::default();
        let mut read_parse_errors = 0;
        let mut update_parse_errors = 0;
        let read = state.read_with(&path, Clone::clone, || read_parse_errors += 1);
        let update = state.update_with(
            &path,
            |_| panic!("corrupt store must not be updated"),
            || update_parse_errors += 1,
            || panic!("corrupt store must not be staged"),
        );
        assert_eq!(read.unwrap_err(), update.unwrap_err());
        assert_eq!((read_parse_errors, update_parse_errors), (1, 1));
        assert_eq!(fs::read(&path).unwrap(), b"not json");
        assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 2);
    }

    #[test]
    fn concurrent_updates_from_separate_instances_keep_every_entry() {
        let tmp = TempDir::new().unwrap();
        let p = tmp.path().join("secrets.json");
        std::thread::scope(|scope| {
            for writer in 0..4 {
                let p = &p;
                scope.spawn(move || {
                    // One state per thread, like one per process: only the
                    // lock file is shared.
                    let state = SecretsState::default();
                    for i in 0..10 {
                        state
                            .update(p, |m| {
                                m.insert(format!("{writer}-{i}"), "v".into());
                            })
                            .unwrap();
                    }
                });
            }
        });
        assert_eq!(read_store_at(&p).unwrap().len(), 40);
        let lock = fs::metadata(tmp.path().join("secrets.json.lock")).unwrap();
        assert_eq!(lock.mode() & 0o777, 0o600);
    }

    #[test]
    fn symlinked_store_and_lock_files_are_refused() {
        let tmp = TempDir::new().unwrap();
        let p = tmp.path().join("secrets.json");
        let target = tmp.path().join("target");
        fs::write(&target, "{}").unwrap();
        std::os::unix::fs::symlink(&target, &p).unwrap();
        assert!(read_store_at(&p).is_err());
        fs::remove_file(&p).unwrap();
        std::os::unix::fs::symlink(&target, tmp.path().join("secrets.json.lock")).unwrap();
        assert!(SecretsState::default().update(&p, |_| ()).is_err());
        assert!(!p.exists());
    }

    #[test]
    fn a_same_size_rewrite_with_a_restored_mtime_is_noticed() {
        let tmp = TempDir::new().unwrap();
        let p = tmp.path().join("secrets.json");
        write_store_at(&p, &HashMap::from([("a".into(), "1".into())])).unwrap();
        let state = SecretsState::default();
        let get = || state.read(&p, |m| m["a"].clone()).unwrap();
        assert_eq!(get(), "1");
        let modified = fs::metadata(&p).unwrap().modified().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        fs::write(&p, r#"{"a":"2"}"#).unwrap();
        let file = fs::File::options().write(true).open(&p).unwrap();
        file.set_modified(modified).unwrap();
        assert_eq!(get(), "2");
    }

    #[test]
    fn only_unsupported_directory_syncs_are_ignored() {
        let error = std::io::Error::from_raw_os_error;
        for code in [libc::EINVAL, libc::EBADF, libc::EROFS, libc::EOPNOTSUPP] {
            assert!(dir_sync_unsupported(&error(code)), "{code}");
        }
        for code in [libc::EIO, libc::ENOSPC, libc::EACCES] {
            assert!(!dir_sync_unsupported(&error(code)), "{code}");
        }
    }

    #[test]
    fn unchanged_files_are_served_from_the_cache() {
        let tmp = TempDir::new().unwrap();
        let p = tmp.path().join("secrets.json");
        write_store_at(&p, &HashMap::from([("a".into(), "1".into())])).unwrap();
        let state = SecretsState::default();
        state.read(&p, |_| ()).unwrap();
        if let Some(cached) = state.cache.lock().unwrap().as_mut() {
            cached.map.insert("a".into(), "cached".into());
        }
        let value = state.read(&p, |m| m["a"].clone()).unwrap();
        assert_eq!(value, "cached");
    }

    #[test]
    fn key_format_is_service_double_colon_account() {
        assert_eq!(key("openai", "alice"), "openai::alice");
        assert_eq!(key("", ""), "::");
    }

    #[test]
    fn read_store_at_missing_path_is_empty() {
        let tmp = TempDir::new().unwrap();
        let p = tmp.path().join("nope.json");
        let map = read_store_at(&p).unwrap();
        assert!(map.is_empty());
    }

    #[test]
    fn write_then_read_roundtrip() {
        let tmp = TempDir::new().unwrap();
        let p = tmp.path().join("secrets.json");
        let mut m = HashMap::new();
        m.insert(key("svc", "alice"), "p1".into());
        m.insert(key("svc", "bob"), "p2".into());

        write_store_at(&p, &m).unwrap();
        let loaded = read_store_at(&p).unwrap();
        assert_eq!(loaded, m);
    }

    #[test]
    fn write_uses_mode_0600() {
        let tmp = TempDir::new().unwrap();
        let p = tmp.path().join("secrets.json");
        write_store_at(&p, &HashMap::new()).unwrap();

        let mode = fs::metadata(&p).unwrap().mode() & 0o777;
        assert_eq!(mode, 0o600, "secrets file must be user-only readable");
    }

    #[test]
    fn write_does_not_leave_tmp_file_on_success() {
        let tmp = TempDir::new().unwrap();
        let p = tmp.path().join("secrets.json");
        write_store_at(&p, &HashMap::new()).unwrap();

        let tmp_path = p.with_extension("json.tmp");
        assert!(
            !tmp_path.exists(),
            "tmp file must be renamed away on success"
        );
    }

    #[test]
    fn write_overwrites_existing_atomically() {
        let tmp = TempDir::new().unwrap();
        let p = tmp.path().join("secrets.json");

        let mut first = HashMap::new();
        first.insert("a".into(), "1".into());
        write_store_at(&p, &first).unwrap();

        let mut second = HashMap::new();
        second.insert("b".into(), "2".into());
        write_store_at(&p, &second).unwrap();

        let loaded = read_store_at(&p).unwrap();
        assert_eq!(loaded, second);
        assert!(!loaded.contains_key("a"));
    }

    #[test]
    fn read_store_at_garbage_file_errors() {
        let tmp = TempDir::new().unwrap();
        let p = tmp.path().join("secrets.json");
        fs::write(&p, b"not json").unwrap();
        assert!(read_store_at(&p).is_err());
    }
}

/// Batch read for the cold-boot fan-out.
#[tauri::command]
pub async fn secrets_get_all(
    app: AppHandle,
    service: String,
    accounts: Vec<String>,
) -> Result<Vec<Option<String>>, String> {
    #[cfg(target_os = "linux")]
    {
        with_state(app, move |state, path| {
            state.read(path, |m| {
                accounts
                    .iter()
                    .map(|a| m.get(&key(&service, a)).cloned())
                    .collect()
            })
        })
        .await
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = app;
        tauri::async_runtime::spawn_blocking(move || {
            accounts
                .iter()
                .map(|account| read_password(&service, account))
                .collect()
        })
        .await
        .map_err(|e| e.to_string())?
    }
}
