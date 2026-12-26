// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;
use std::{
    fs,
    io::{Read, Write},
};

use serde::Serialize;
use tauri::Emitter;
use tempfile::NamedTempFile;

use super::secret_path::{is_parent, secret_path};
use crate::modules::workspace::{resolve_path, WorkspaceEnv};

const MAX_READ_BYTES: u64 = 10 * 1024 * 1024; // 10 MB
/// Ceiling for explicit "open anyway"; mirrored as FORCE_READ_LIMIT in useDocument.ts.
const FORCE_MAX_READ_BYTES: u64 = 50 * 1024 * 1024;
const BINARY_SNIFF_BYTES: usize = 8 * 1024;

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ReadResult {
    Text {
        content: String,
        size: u64,
        mtime: u64,
        stamp: String,
    },
    Binary {
        size: u64,
    },
    /// File exceeds MAX_READ_BYTES. UI decides whether to offer "open anyway".
    TooLarge {
        size: u64,
        limit: u64,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
pub enum StatKind {
    File,
    Dir,
    Symlink,
}

#[derive(Serialize)]
pub struct FileStat {
    pub size: u64,
    pub mtime: u64,
    pub stamp: String,
    pub kind: StatKind,
}

#[derive(Debug, Serialize)]
pub struct WriteResult {
    pub mtime: u64,
    pub stamp: String,
}

#[cfg(not(windows))]
fn stamp_mtime(meta: &fs::Metadata) -> String {
    let Ok(modified) = meta.modified() else {
        return "unknown".into();
    };
    let (sign, duration) = match modified.duration_since(UNIX_EPOCH) {
        Ok(duration) => ("", duration),
        Err(error) => ("-", error.duration()),
    };
    format!(
        "{sign}{}:{:09}",
        duration.as_secs(),
        duration.subsec_nanos()
    )
}

#[cfg(unix)]
fn file_stamp(meta: &fs::Metadata) -> String {
    use std::os::unix::fs::MetadataExt;
    format!(
        "v1:{}:{}:{}:{}:{}:{}",
        stamp_mtime(meta),
        meta.len(),
        meta.dev(),
        meta.ino(),
        meta.ctime(),
        meta.ctime_nsec()
    )
}

#[cfg(windows)]
fn file_stamp(meta: &fs::Metadata) -> String {
    use std::os::windows::fs::MetadataExt;
    format!(
        "v1:{}:{}:{}",
        meta.file_size(),
        meta.last_write_time(),
        meta.creation_time()
    )
}

#[cfg(not(any(unix, windows)))]
fn file_stamp(meta: &fs::Metadata) -> String {
    format!("v1:{}:{}", stamp_mtime(meta), meta.len())
}

fn mtime_millis(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[tauri::command]
pub async fn fs_read_file(
    path: String,
    workspace: Option<WorkspaceEnv>,
    force: Option<bool>,
    exclude_secrets: Option<bool>,
) -> Result<ReadResult, String> {
    let workspace = WorkspaceEnv::from_option(workspace);
    super::blocking(move || {
        read_guarded_file(
            &resolve_path(&path, &workspace),
            force.unwrap_or(false),
            exclude_secrets.unwrap_or(false),
        )
    })
    .await
}

const SECRET_REFUSED: &str = "refused: the path is a sensitive file or a protected directory";

/// Resolves a path for an AI tool, refusing secrets on either side of a link.
pub(super) fn non_secret_path(path: &Path) -> Result<PathBuf, String> {
    if secret_path(path) {
        return Err(SECRET_REFUSED.into());
    }
    let canonical = fs::canonicalize(path).map_err(|e| e.to_string())?;
    if secret_path(&canonical) {
        return Err(SECRET_REFUSED.into());
    }
    Ok(canonical)
}

#[cfg(target_os = "macos")]
fn opened_path(file: &fs::File) -> std::io::Result<PathBuf> {
    use std::os::{fd::AsRawFd, unix::ffi::OsStrExt};
    let mut buf = [0u8; libc::PATH_MAX as usize];
    if unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GETPATH, buf.as_mut_ptr()) } == -1 {
        return Err(std::io::Error::last_os_error());
    }
    let len = buf.iter().position(|&byte| byte == 0).unwrap_or(buf.len());
    Ok(std::ffi::OsStr::from_bytes(&buf[..len]).into())
}

#[cfg(all(unix, not(target_os = "macos")))]
fn opened_path(file: &fs::File) -> std::io::Result<PathBuf> {
    use std::os::fd::AsRawFd;
    fs::read_link(format!("/proc/self/fd/{}", file.as_raw_fd()))
}

/// Checks what was really opened, in case a link was swapped in after the
/// path was resolved. Note that on Unix a hardlink to a secret inode shares
/// the same inode as the secret, so checking the opened path rejects symlink
/// swaps to secret names while comparing `(dev, ino)` detects target replacement.
#[cfg(unix)]
pub(super) fn check_opened_secret(file: &fs::File) -> Result<(), String> {
    if secret_path(&opened_path(file).map_err(|e| e.to_string())?) {
        return Err(SECRET_REFUSED.into());
    }
    Ok(())
}

#[cfg(windows)]
pub(super) fn check_opened_secret(_file: &fs::File) -> Result<(), String> {
    Ok(())
}

#[cfg(unix)]
fn check_opened(file: &fs::File, canonical: &Path) -> Result<(), String> {
    use std::os::unix::fs::MetadataExt;
    check_opened_secret(file)?;
    let opened = file.metadata().map_err(|e| e.to_string())?;
    let current = fs::metadata(canonical).map_err(|e| e.to_string())?;
    if (opened.dev(), opened.ino()) != (current.dev(), current.ino()) {
        return Err("conflict: file changed while it was opened".into());
    }
    Ok(())
}

#[cfg(windows)]
fn check_opened(_file: &fs::File, canonical: &Path) -> Result<(), String> {
    if non_secret_path(canonical)? != canonical {
        return Err("conflict: file changed while it was opened".into());
    }
    Ok(())
}

fn read_guarded_file(p: &Path, force: bool, exclude_secrets: bool) -> Result<ReadResult, String> {
    if !exclude_secrets {
        return read_file_sync(p, force, |_| Ok(()));
    }
    let canonical = non_secret_path(p)?;
    read_file_sync(&canonical, force, |file| check_opened(file, &canonical))
}

fn read_file_sync(
    p: &Path,
    force: bool,
    check: impl FnOnce(&fs::File) -> Result<(), String>,
) -> Result<ReadResult, String> {
    let meta = std::fs::metadata(p).map_err(|e| {
        log::debug!("fs_read_file stat({}) failed: {e}", p.display());
        e.to_string()
    })?;

    if !meta.is_file() {
        return Err("path is not a regular file".into());
    }
    let size = meta.len();
    let limit = if force {
        FORCE_MAX_READ_BYTES
    } else {
        MAX_READ_BYTES
    };
    if size > limit {
        return Ok(ReadResult::TooLarge { size, limit });
    }

    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let file = options.open(p).map_err(|e| e.to_string())?;
    check(&file)?;
    let meta = file.metadata().map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("path is not a regular file".into());
    }
    if meta.len() > limit {
        return Ok(ReadResult::TooLarge {
            size: meta.len(),
            limit,
        });
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    let size = bytes.len() as u64;
    if size > limit {
        return Ok(ReadResult::TooLarge { size, limit });
    }

    // Null-byte sniff on the first chunk. Not perfect (misses UTF-16 BOM
    // cases) but catches the common "this is a PNG" mistake cheaply.
    let sniff_len = bytes.len().min(BINARY_SNIFF_BYTES);
    if bytes[..sniff_len].contains(&0) {
        return Ok(ReadResult::Binary { size });
    }

    match String::from_utf8(bytes) {
        Ok(content) => Ok(ReadResult::Text {
            content,
            size,
            mtime: mtime_millis(&meta),
            stamp: file_stamp(&meta),
        }),
        Err(_) => Ok(ReadResult::Binary { size }),
    }
}

#[derive(Serialize, Clone)]
struct FileWrittenEvent {
    path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    source: Option<String>,
}

static WRITES: Mutex<()> = Mutex::new(());

/// Writes `content` to a file that stays private until it replaces the target.
fn stage(parent: &Path, content: &[u8]) -> std::io::Result<NamedTempFile> {
    let mut tmp = NamedTempFile::new_in(parent)?;
    tmp.write_all(content)?;
    tmp.as_file().sync_all()?;
    Ok(tmp)
}

/// The permissions the umask and the directory allow for a new file, which
/// only the kernel knows without changing the umask of the whole process.
#[cfg(unix)]
fn new_file_permissions(parent: &Path) -> std::io::Result<fs::Permissions> {
    use std::os::unix::fs::PermissionsExt;
    let probe = tempfile::Builder::new()
        .permissions(fs::Permissions::from_mode(0o666))
        .tempfile_in(parent)?;
    Ok(probe.as_file().metadata()?.permissions())
}

#[cfg(windows)]
#[allow(clippy::permissions_set_readonly_false)]
fn clear_readonly(file: &fs::File, permissions: Option<&fs::Permissions>) {
    if let Some(mut permissions) = permissions
        .filter(|permissions| permissions.readonly())
        .cloned()
    {
        permissions.set_readonly(false);
        let _ = file.set_permissions(permissions);
    }
}

/// A canonical path. On Windows without the verbatim prefix, which would give
/// `..`, trailing dots and trailing spaces another meaning in names added to it.
fn canonical_base(path: &Path) -> std::io::Result<PathBuf> {
    let canonical = fs::canonicalize(path)?;
    #[cfg(windows)]
    let canonical = PathBuf::from(super::to_canon(&canonical));
    Ok(canonical)
}

/// Resolves the deepest part of a path that exists and appends the rest.
fn resolve_through_ancestor(path: &Path) -> std::io::Result<PathBuf> {
    use std::io::{Error, ErrorKind};
    let parts: Vec<_> = path.components().collect();
    for end in (0..=parts.len()).rev() {
        // `C:` alone is the current directory of that drive, not its root.
        if matches!(parts[..end], [Component::Prefix(_)]) {
            break;
        }
        let existing: PathBuf = if end == 0 {
            Component::CurDir.as_os_str().into()
        } else {
            parts[..end].iter().collect()
        };
        match canonical_base(&existing) {
            Ok(mut resolved) => {
                resolved.extend(&parts[end..]);
                return Ok(resolved);
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
    }
    Err(Error::new(
        ErrorKind::NotFound,
        "could not resolve parent directory",
    ))
}

/// Drops parent segments without climbing above the root, a drive or a share.
fn drop_parents(path: &Path, windows_names: bool) -> PathBuf {
    let parts: Vec<_> = path.components().collect();
    let drive_mount = windows_names
        && matches!(
            parts[..],
            [Component::RootDir, Component::Normal(mnt), Component::Normal(drive), ..]
                if mnt == "mnt"
                    && matches!(drive.as_encoded_bytes(), [letter] if letter.is_ascii_alphabetic())
        );
    let mut kept: Vec<Component> = Vec::new();
    let mut floor = if drive_mount { 3 } else { 0 };
    for part in parts {
        let parent = match part {
            Component::Prefix(_) | Component::RootDir => {
                floor = floor.max(kept.len() + 1);
                false
            }
            Component::CurDir => continue,
            Component::ParentDir => true,
            Component::Normal(name) => is_parent(&name.to_string_lossy(), windows_names),
        };
        if !parent {
            kept.push(part);
        } else if kept.len() > floor {
            kept.pop();
        }
    }
    kept.iter().collect()
}

/// Resolves until no parent segment is left, because dropping one can put a
/// link back on the path. `security.ts` does the same in `settlePath`.
fn settle_path(start: &Path, windows_names: bool) -> std::io::Result<PathBuf> {
    let mut path = start.to_path_buf();
    for _ in 0..4 {
        let next = drop_parents(&path, windows_names);
        if next == path {
            return Ok(path);
        }
        path = resolve_through_ancestor(&next)?;
    }
    Err(std::io::Error::other("parent segments remain"))
}

fn ensure_writable_non_secret(target: &Path) -> std::io::Result<()> {
    let refuse_secret = |path: &Path| {
        if secret_path(path) {
            let kind = std::io::ErrorKind::PermissionDenied;
            return Err(std::io::Error::new(kind, SECRET_REFUSED));
        }
        Ok(())
    };
    refuse_secret(target)?;
    let start = resolve_through_ancestor(target)?;
    for windows_names in [false, true] {
        refuse_secret(&settle_path(&start, windows_names)?)?;
    }
    Ok(())
}

fn write_atomic(
    target: &Path,
    content: &[u8],
    expected_mtime: Option<u64>,
    expected_stamp: Option<String>,
    expected_not_exists: bool,
    exclude_secrets: bool,
) -> std::io::Result<WriteResult> {
    write_atomic_with(
        target,
        content,
        expected_mtime,
        expected_stamp,
        expected_not_exists,
        exclude_secrets,
        || {},
    )
}

fn write_atomic_with(
    target: &Path,
    content: &[u8],
    expected_mtime: Option<u64>,
    expected_stamp: Option<String>,
    expected_not_exists: bool,
    exclude_secrets: bool,
    on_staged: impl FnOnce(),
) -> std::io::Result<WriteResult> {
    write_atomic_hooks(
        target,
        content,
        expected_mtime,
        expected_stamp,
        expected_not_exists,
        exclude_secrets,
        on_staged,
        || {},
    )
}

#[allow(clippy::too_many_arguments)]
fn write_atomic_hooks(
    target: &Path,
    content: &[u8],
    expected_mtime: Option<u64>,
    expected_stamp: Option<String>,
    expected_not_exists: bool,
    exclude_secrets: bool,
    on_staged: impl FnOnce(),
    before_persist: impl FnOnce(),
) -> std::io::Result<WriteResult> {
    use std::io::{Error, ErrorKind};

    let (Some(parent), Some(name)) = (target.parent(), target.file_name()) else {
        return Err(Error::new(ErrorKind::InvalidInput, "path has no parent"));
    };
    let parent = if parent.as_os_str().is_empty() {
        Path::new(".")
    } else {
        parent
    };
    if exclude_secrets {
        ensure_writable_non_secret(target)?;
    }
    let directory = canonical_base(parent)?;
    let tmp = stage(&directory, content)?;
    on_staged();

    // Writing can be slow, so only the checks and the rename are serialized.
    let _guard = WRITES
        .lock()
        .map_err(|_| Error::other("file write lock poisoned"))?;
    let check_path = || {
        if exclude_secrets {
            ensure_writable_non_secret(target)?;
        }
        if canonical_base(parent)? != directory {
            return Err(Error::other(
                "conflict: directory changed while the file was written",
            ));
        }
        Ok(())
    };
    check_path()?;
    let destination = directory.join(name);
    let existing = |result: std::io::Result<fs::Metadata>| match result {
        Ok(metadata) => Ok(Some(metadata)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    };
    let current_file =
        || Ok::<_, Error>(existing(fs::metadata(&destination))?.filter(fs::Metadata::is_file));
    let permissions = if expected_not_exists {
        None
    } else {
        current_file()?.map(|metadata| metadata.permissions())
    };
    if let Some(permissions) = &permissions {
        tmp.as_file().set_permissions(permissions.clone())?;
    } else {
        #[cfg(unix)]
        tmp.as_file()
            .set_permissions(new_file_permissions(&directory)?)?;
    }

    before_persist();
    let check_version = || {
        check_path()?;
        let has_entry = existing(fs::symlink_metadata(&destination))?.is_some();
        if expected_not_exists && has_entry {
            return Err(Error::new(
                ErrorKind::AlreadyExists,
                "conflict: file already exists",
            ));
        }
        let current = current_file()?;
        let changed = if expected_stamp.is_some() {
            expected_stamp != current.as_ref().map(file_stamp)
        } else {
            expected_mtime.is_some() && expected_mtime != current.as_ref().map(mtime_millis)
        };
        if changed {
            return Err(Error::other("conflict: file changed since it was reviewed"));
        }
        Ok(())
    };
    let checked = check_version();
    #[cfg(windows)]
    if checked.is_err() {
        clear_readonly(tmp.as_file(), permissions.as_ref());
    }
    checked?;

    // A small race remains because POSIX and Windows rename cannot check the version atomically.
    let file = if expected_not_exists {
        tmp.persist_noclobber(&destination).map_err(|error| {
            #[cfg(windows)]
            clear_readonly(error.file.as_file(), permissions.as_ref());
            if error.error.kind() == ErrorKind::AlreadyExists {
                Error::new(ErrorKind::AlreadyExists, "conflict: file already exists")
            } else {
                error.error
            }
        })?
    } else {
        tmp.persist(&destination).map_err(|error| {
            #[cfg(windows)]
            clear_readonly(error.file.as_file(), permissions.as_ref());
            error.error
        })?
    };
    #[cfg(windows)]
    let meta = {
        let fallback = file.metadata()?;
        // NTFS may finalize the last-write time only after the handle closes.
        drop(file);
        fs::metadata(&destination).unwrap_or(fallback)
    };
    #[cfg(not(windows))]
    let meta = file.metadata()?;
    Ok(WriteResult {
        mtime: mtime_millis(&meta),
        stamp: file_stamp(&meta),
    })
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn fs_write_file(
    path: String,
    content: String,
    workspace: Option<WorkspaceEnv>,
    source: Option<String>,
    expected_mtime: Option<u64>,
    expected_stamp: Option<String>,
    expected_not_exists: Option<bool>,
    exclude_secrets: Option<bool>,
    app: tauri::AppHandle,
) -> Result<WriteResult, String> {
    let workspace = WorkspaceEnv::from_option(workspace);
    let write_path = path.clone();
    let result = super::blocking(move || {
        write_atomic(
            &resolve_path(&write_path, &workspace),
            content.as_bytes(),
            expected_mtime,
            expected_stamp,
            expected_not_exists.unwrap_or(false),
            exclude_secrets.unwrap_or(false),
        )
        .map_err(|e| e.to_string())
    })
    .await?;
    let _ = app.emit(
        "fs:file-written",
        FileWrittenEvent {
            path: path.clone(),
            source,
        },
    );

    Ok(result)
}

#[tauri::command]
pub async fn fs_canonicalize(
    path: String,
    workspace: Option<WorkspaceEnv>,
) -> Result<String, String> {
    super::blocking(move || {
        let workspace = WorkspaceEnv::from_option(workspace);
        let p = resolve_path(&path, &workspace);
        let canon = std::fs::canonicalize(&p).map_err(|e| e.to_string())?;
        canonical_display(&canon, &workspace)
    })
    .await
}

pub(crate) fn canonical_display(
    canonical: &Path,
    #[cfg_attr(not(windows), allow(unused_variables))] workspace: &WorkspaceEnv,
) -> Result<String, String> {
    let canonical = super::to_canon(canonical);
    #[cfg(windows)]
    if let WorkspaceEnv::Wsl { distro } = workspace {
        return wsl_canonical_path(&canonical, distro);
    }
    Ok(canonical)
}

#[cfg(any(windows, test))]
fn wsl_canonical_path(canonical: &str, distro: &str) -> Result<String, String> {
    if let Some((drive, suffix)) = canonical.split_once(":/") {
        if drive.len() == 1 && drive.as_bytes()[0].is_ascii_alphabetic() {
            return Ok(format!("/mnt/{}/{suffix}", drive.to_ascii_lowercase()));
        }
    }
    if let Some(unc) = canonical.strip_prefix("//") {
        let mut parts = unc.splitn(3, '/');
        let server = parts.next().unwrap_or_default();
        let share = parts.next().unwrap_or_default();
        if (server.eq_ignore_ascii_case("wsl.localhost") || server.eq_ignore_ascii_case("wsl$"))
            && share.eq_ignore_ascii_case(distro)
        {
            return Ok(format!("/{}", parts.next().unwrap_or_default()));
        }
    }
    Err("canonical path is outside the WSL workspace".into())
}

#[tauri::command]
pub async fn fs_stat(path: String, workspace: Option<WorkspaceEnv>) -> Result<FileStat, String> {
    super::blocking(move || {
        let workspace = WorkspaceEnv::from_option(workspace);
        let p = resolve_path(&path, &workspace);
        let meta = std::fs::metadata(&p).map_err(|e| e.to_string())?;
        // fs::metadata follows symlinks, so the link check needs symlink_metadata.
        let kind = if std::fs::symlink_metadata(&p)
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(false)
        {
            StatKind::Symlink
        } else if meta.is_dir() {
            StatKind::Dir
        } else {
            StatKind::File
        };
        Ok(FileStat {
            size: meta.len(),
            mtime: mtime_millis(&meta),
            stamp: file_stamp(&meta),
            kind,
        })
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wsl_canonical_paths_stay_in_their_distro() {
        assert_eq!(
            wsl_canonical_path("//wsl.localhost/Ubuntu/etc/passwd", "Ubuntu").unwrap(),
            "/etc/passwd"
        );
        assert_eq!(
            wsl_canonical_path("C:/Users/me", "Ubuntu").unwrap(),
            "/mnt/c/Users/me"
        );
        assert_eq!(
            wsl_canonical_path("//wsl$/ubuntu/home/me", "Ubuntu").unwrap(),
            "/home/me"
        );
        assert_eq!(wsl_canonical_path("C:/", "Ubuntu").unwrap(), "/mnt/c/");
        assert!(wsl_canonical_path("//wsl$/Other/etc/passwd", "Ubuntu").is_err());
    }

    #[cfg(windows)]
    #[test]
    fn wsl_guest_paths_survive_a_round_trip_through_the_host() {
        let workspace = WorkspaceEnv::Wsl {
            distro: "Ubuntu".into(),
        };
        for guest in ["/home/me/repo", "/mnt/c/Users/me", "/mnt/d/"] {
            let host = resolve_path(guest, &workspace);
            assert_eq!(canonical_display(&host, &workspace).unwrap(), guest);
        }
    }

    #[cfg(unix)]
    #[test]
    fn writing_at_a_symlink_preserves_its_target_permissions() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("target");
        let link = dir.path().join("link");
        fs::write(&target, "original").unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o640)).unwrap();
        symlink(&target, &link).unwrap();

        write_atomic(&link, b"updated", None, None, false, false).unwrap();
        assert_eq!(fs::read(&link).unwrap(), b"updated");
        assert_eq!(
            fs::metadata(&link).unwrap().permissions().mode() & 0o777,
            0o640
        );
        assert_eq!(fs::read(&target).unwrap(), b"original");
    }

    #[cfg(unix)]
    #[test]
    fn symlink_writes_compare_the_target_version() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("target");
        let link = dir.path().join("link");
        fs::write(&target, "original").unwrap();
        let set_modified = |seconds| {
            let time = std::time::UNIX_EPOCH + std::time::Duration::from_secs(seconds);
            let file = fs::File::options().write(true).open(&target).unwrap();
            file.set_modified(time).unwrap();
        };
        set_modified(1_000);
        symlink(&target, &link).unwrap();
        let read_version = || {
            let ReadResult::Text { mtime, stamp, .. } =
                read_guarded_file(&link, false, false).unwrap()
            else {
                panic!("expected text");
            };
            (mtime, stamp)
        };
        let (mtime, stamp) = read_version();
        std::thread::sleep(std::time::Duration::from_millis(20));

        for seconds in [2_000, 1_000] {
            set_modified(seconds);
            let error = write_atomic(
                &link,
                b"updated",
                Some(mtime),
                Some(stamp.clone()),
                false,
                false,
            )
            .unwrap_err();
            assert!(error.to_string().contains("conflict"), "{error}");
            assert_eq!(fs::read(&link).unwrap(), b"original");
        }

        let (restored_mtime, fresh_stamp) = read_version();
        assert_eq!(restored_mtime, mtime);
        write_atomic(
            &link,
            b"updated",
            Some(mtime),
            Some(fresh_stamp),
            false,
            false,
        )
        .unwrap();
        assert_eq!(fs::read(&link).unwrap(), b"updated");
        assert_eq!(fs::read(&target).unwrap(), b"original");
    }

    #[test]
    fn a_different_size_conflicts_with_an_identical_mtime() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("note.txt");
        let version = write_atomic(&target, b"old", None, None, true, false).unwrap();
        let modified = fs::metadata(&target).unwrap().modified().unwrap();

        fs::write(&target, "outside edit").unwrap();
        set_test_mtime(&target, modified);
        assert_eq!(fs::metadata(&target).unwrap().modified().unwrap(), modified);

        let error = write_atomic(
            &target,
            b"new",
            Some(version.mtime),
            Some(version.stamp),
            false,
            false,
        )
        .unwrap_err();
        assert!(error.to_string().contains("conflict"), "{error}");
        assert_eq!(fs::read(&target).unwrap(), b"outside edit");
    }

    #[test]
    fn a_submillisecond_mtime_change_conflicts() {
        use std::time::Duration;
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("note.txt");
        fs::write(&target, "old").unwrap();
        let before = UNIX_EPOCH + Duration::new(1_000, 100_000);
        let after = UNIX_EPOCH + Duration::new(1_000, 200_000);
        set_test_mtime(&target, before);
        let version = fs::metadata(&target).unwrap();
        let stamp = file_stamp(&version);

        fs::write(&target, "out").unwrap();
        set_test_mtime(&target, after);
        let current = fs::metadata(&target).unwrap();
        assert_eq!(version.modified().unwrap(), before);
        assert_eq!(current.modified().unwrap(), after);
        assert_eq!(mtime_millis(&version), mtime_millis(&current));
        assert_eq!(version.len(), current.len());

        let error = write_atomic(&target, b"new", None, Some(stamp), false, false).unwrap_err();
        assert!(error.to_string().contains("conflict"), "{error}");
        assert_eq!(fs::read(&target).unwrap(), b"out");
    }

    #[test]
    fn a_change_after_permission_setup_conflicts_without_leaving_a_temp_file() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("note.txt");
        let version = write_atomic(&target, b"old", None, None, true, false).unwrap();
        let error = write_atomic_hooks(
            &target,
            b"new",
            None,
            Some(version.stamp),
            false,
            false,
            || {},
            || fs::write(&target, "outside edit").unwrap(),
        )
        .unwrap_err();
        assert!(error.to_string().contains("conflict"), "{error}");
        assert_eq!(fs::read(&target).unwrap(), b"outside edit");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    fn set_test_mtime(path: &Path, time: std::time::SystemTime) {
        fs::File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(time)
            .unwrap();
    }

    #[test]
    fn detects_version_and_create_conflicts_without_replacing_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("reviewed.txt");
        let version = write_atomic(&path, b"first", None, None, true, false).unwrap();
        assert!(write_atomic(&path, b"later", None, None, true, false)
            .unwrap_err()
            .to_string()
            .contains("conflict"));
        assert!(
            write_atomic(&path, b"later", Some(version.mtime + 1), None, false, false)
                .unwrap_err()
                .to_string()
                .contains("conflict")
        );
        assert_eq!(fs::read(&path).unwrap(), b"first");
        write_atomic(&path, b"later", Some(version.mtime), None, false, false).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"later");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            // The kernel applied the process umask to both files.
            let plain = dir.path().join("plain.txt");
            fs::write(&plain, b"").unwrap();
            let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode(&path), mode(&plain));
        }
    }

    #[cfg(unix)]
    #[test]
    fn content_stays_private_while_staged() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
        let target = dir.path().join("new.txt");
        write_atomic_with(&target, b"text", None, None, true, false, || {
            let staged = fs::read_dir(dir.path()).unwrap().next().unwrap().unwrap();
            assert_eq!(fs::read(staged.path()).unwrap(), b"text");
            assert_eq!(mode(&staged.path()), 0o600);
        })
        .unwrap();
        let plain = dir.path().join("plain.txt");
        fs::write(&plain, "").unwrap();
        assert_eq!(mode(&target), mode(&plain));
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[cfg(unix)]
    #[test]
    fn permissions_and_versions_are_read_after_staging() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("note.txt");
        fs::write(&target, "old").unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o600)).unwrap();
        write_atomic_with(&target, b"new", None, None, false, false, || {
            fs::set_permissions(&target, fs::Permissions::from_mode(0o751)).unwrap();
        })
        .unwrap();
        let mode = fs::metadata(&target).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o751);
        assert_eq!(fs::read(&target).unwrap(), b"new");
    }

    #[test]
    fn changes_made_while_staging_are_conflicts() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("note.txt");
        let version = write_atomic(&target, b"old", None, None, true, false).unwrap();
        let error = write_atomic_with(
            &target,
            b"new",
            Some(version.mtime),
            None,
            false,
            false,
            || {
                let file = fs::File::options().write(true).open(&target).unwrap();
                file.set_modified(UNIX_EPOCH + std::time::Duration::from_secs(1_000))
                    .unwrap();
            },
        )
        .unwrap_err();
        assert!(error.to_string().contains("conflict"), "{error}");
        assert_eq!(fs::read(&target).unwrap(), b"old");

        fs::remove_file(&target).unwrap();
        let error = write_atomic_with(&target, b"new", None, None, true, false, || {
            fs::write(&target, "other").unwrap();
        })
        .unwrap_err();
        assert!(error.to_string().contains("conflict"), "{error}");
        assert_eq!(fs::read(&target).unwrap(), b"other");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn concurrent_exclusive_creates_leave_one_winner() {
        const WRITERS: usize = 6;
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("note.txt");
        let barrier = std::sync::Barrier::new(WRITERS);
        let content = |writer: usize| vec![b'a' + writer as u8; 64 * 1024];
        let winners: Vec<_> = std::thread::scope(|scope| {
            let writers: Vec<_> = (0..WRITERS)
                .map(|writer| {
                    let (target, barrier) = (&target, &barrier);
                    scope.spawn(move || {
                        write_atomic_with(target, &content(writer), None, None, true, false, || {
                            barrier.wait();
                        })
                    })
                })
                .collect();
            writers
                .into_iter()
                .enumerate()
                .filter_map(|(writer, handle)| handle.join().unwrap().ok().map(|_| writer))
                .collect()
        });
        assert_eq!(winners.len(), 1);
        assert_eq!(fs::read(&target).unwrap(), content(winners[0]));
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn a_dangling_link_counts_as_an_existing_entry() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let link = dir.path().join("link");
        symlink(dir.path().join("gone"), &link).unwrap();
        let error = write_atomic(&link, b"text", None, None, true, false).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::AlreadyExists);
        write_atomic(&link, b"text", None, None, false, false).unwrap();
        assert!(fs::symlink_metadata(&link).unwrap().is_file());
        assert!(!dir.path().join("gone").exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_parent_retargeted_while_staging_is_refused() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        for name in ["first", "second", ".ssh"] {
            fs::create_dir(dir.path().join(name)).unwrap();
        }
        let link = dir.path().join("link");
        for (destination, guarded, expected) in [
            (".ssh", true, SECRET_REFUSED),
            ("second", true, "conflict"),
            ("second", false, "conflict"),
        ] {
            let _ = fs::remove_file(&link);
            symlink(dir.path().join("first"), &link).unwrap();
            let target = link.join("note.txt");
            let error = write_atomic_with(&target, b"text", None, None, false, guarded, || {
                fs::remove_file(&link).unwrap();
                symlink(dir.path().join(destination), &link).unwrap();
            })
            .unwrap_err();
            assert!(error.to_string().contains(expected), "{error}");
            for name in ["first", "second", ".ssh"] {
                let left = fs::read_dir(dir.path().join(name)).unwrap().count();
                assert_eq!(left, 0, "{name}");
            }
        }
    }

    // The cwd belongs to the whole process, so the test runs itself again in
    // the directory it needs.
    #[test]
    fn bare_names_are_written_to_the_current_directory() {
        const CHILD: &str = "FORK_ADE_TEST_BARE_WRITE";
        if let Ok(expected) = std::env::var(CHILD) {
            let result = write_atomic(Path::new("notes.txt"), b"text", None, None, true, true);
            match expected.as_str() {
                "written" => assert!(result.is_ok(), "{result:?}"),
                _ => assert_eq!(result.unwrap_err().to_string(), SECRET_REFUSED),
            }
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let secrets = dir.path().join(".ssh");
        fs::create_dir(&secrets).unwrap();
        let module = module_path!().split_once("::").unwrap().1;
        let test = format!("{module}::bare_names_are_written_to_the_current_directory");
        for (cwd, expected) in [(dir.path(), "written"), (&secrets, "refused")] {
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", &test, "--nocapture"])
                .env(CHILD, expected)
                .current_dir(cwd)
                .output()
                .unwrap();
            let stdout = String::from_utf8_lossy(&output.stdout);
            assert!(output.status.success(), "{stdout}");
            assert!(stdout.contains("1 passed"), "{stdout}");
            let written = fs::read(cwd.join("notes.txt")).ok();
            assert_eq!(written.is_some(), expected == "written");
            assert!(written.is_none_or(|text| text == b"text"));
        }
    }

    #[test]
    fn parent_segments_are_dropped_like_in_the_frontend_guard() {
        for (path, literal, windows) in [
            ("/a/../b", "/b", "/b"),
            ("/a/.. /b", "/a/.. /b", "/b"),
            ("/a/.. ./b", "/a/.. ./b", "/b"),
            ("/a/.. .x/b", "/a/.. .x/b", "/a/.. .x/b"),
            ("/a/.../b", "/a/.../b", "/a/.../b"),
            ("/../../b", "/b", "/b"),
            ("/mnt/c/a/../../../x", "/x", "/mnt/c/x"),
            ("/mnt/cc/../../x", "/x", "/x"),
        ] {
            let drop = |windows_names| drop_parents(Path::new(path), windows_names);
            assert_eq!(drop(false), Path::new(literal), "{path}");
            assert_eq!(drop(true), Path::new(windows), "{path}");
        }
        #[cfg(windows)]
        for (path, expected) in [
            (r"C:\a\..\..\b", "C:/b"),
            ("C:/a/.. /.. ./b", "C:/b"),
            ("//server/share/../../b", "//server/share/b"),
        ] {
            assert_eq!(drop_parents(Path::new(path), true), Path::new(expected));
        }
    }

    #[cfg(unix)]
    #[test]
    fn guarded_writes_follow_links_around_parent_segments() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        fs::create_dir_all(root.join(".ssh/deep")).unwrap();
        fs::create_dir_all(root.join("data/deep")).unwrap();
        symlink(root.join(".ssh"), root.join("keys")).unwrap();
        symlink(root.join(".ssh/deep"), root.join("deep-keys")).unwrap();
        symlink(root.join("data/deep"), root.join("deep")).unwrap();
        let check = |path: String| ensure_writable_non_secret(&root.join(path));
        for parent in ["..", ".. ", ".. .", "..:stream"] {
            assert!(check(format!("gone/{parent}/keys/new")).is_err());
            assert!(check(format!("deep-keys/gone/{parent}/{parent}/new")).is_err());
            assert!(check(format!("deep/gone/{parent}/new")).is_ok());
            assert!(check(format!("gone/{parent}/new")).is_ok());
        }
        for name in ["...", "a ", "a:b", r"a\b"] {
            assert!(check(format!("gone/{name}/new")).is_ok(), "{name}");
        }
        let loops = root.join("loop");
        symlink(&loops, &loops).unwrap();
        assert!(check("loop/new".into()).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn guarded_reads_refuse_secrets_behind_links() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let secret = dir.path().join(".env");
        let public = dir.path().join("notes.txt");
        let link = dir.path().join("link.txt");
        fs::write(&secret, "KEY=1").unwrap();
        fs::write(&public, "text").unwrap();
        symlink(&secret, &link).unwrap();

        for path in [&secret, &link] {
            assert!(read_guarded_file(path, false, false).is_ok());
            let error = read_guarded_file(path, false, true).err().unwrap();
            assert_eq!(error, SECRET_REFUSED);
        }
        assert!(read_guarded_file(&public, false, true).is_ok());
        let missing = read_guarded_file(&dir.path().join("none"), false, true);
        assert!(missing.err().unwrap().contains("os error 2"));

        // Hard links share an identity, whichever name the system reports.
        let other = dir.path().join("other.txt");
        fs::hard_link(&public, &other).unwrap();
        assert!(read_guarded_file(&public, false, true).is_ok());
        assert!(read_guarded_file(&other, false, true).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn a_target_swapped_after_resolution_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap();
        let inner = root.join("inner");
        let secrets = root.join(".ssh");
        for dir in [&inner, &secrets] {
            fs::create_dir(dir).unwrap();
            fs::write(dir.join("config"), "text").unwrap();
        }
        let resolved = non_secret_path(&inner.join("config")).unwrap();
        fs::rename(&inner, root.join("moved")).unwrap();
        std::os::unix::fs::symlink(&secrets, &inner).unwrap();
        let opened = fs::File::open(&resolved).unwrap();
        assert_eq!(
            check_opened(&opened, &resolved).unwrap_err(),
            SECRET_REFUSED
        );

        let first = fs::File::open(root.join("moved/config")).unwrap();
        fs::write(root.join("other"), "text").unwrap();
        assert!(check_opened(&first, &root.join("other"))
            .unwrap_err()
            .contains("conflict"));
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_fifo_without_opening_it_for_reading() {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pipe");
        let name = CString::new(path.as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
        assert!(read_guarded_file(&path, false, false)
            .err()
            .unwrap()
            .contains("regular file"));
    }

    #[test]
    fn read_file_classifies_utf8_as_text() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("a.txt");
        std::fs::write(&f, b"hello world").unwrap();
        match read_guarded_file(&f, false, false).unwrap() {
            ReadResult::Text {
                content,
                size,
                mtime,
                stamp,
            } => {
                assert_eq!(content, "hello world");
                assert_eq!(size, 11);
                assert!(mtime > 0);
                assert_eq!(stamp, file_stamp(&fs::metadata(&f).unwrap()));
            }
            _ => panic!("expected text"),
        }
    }

    #[test]
    fn read_file_detects_binary_via_null_byte() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("a.bin");
        std::fs::write(&f, b"PNG\0\x89image").unwrap();
        assert!(matches!(
            read_guarded_file(&f, false, false).unwrap(),
            ReadResult::Binary { .. }
        ));
    }

    #[test]
    fn read_file_detects_binary_via_invalid_utf8() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("a.bin");
        // Invalid UTF-8 with no null byte: must still classify as binary.
        std::fs::write(&f, [0xff, 0xfe, 0xfd, 0xfc]).unwrap();
        assert!(matches!(
            read_guarded_file(&f, false, false).unwrap(),
            ReadResult::Binary { .. }
        ));
    }

    #[test]
    fn force_lifts_the_default_size_limit() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("big.txt");
        std::fs::write(&f, vec![b'a'; (MAX_READ_BYTES + 1) as usize]).unwrap();
        assert!(matches!(
            read_guarded_file(&f, false, false).unwrap(),
            ReadResult::TooLarge { .. }
        ));
        assert!(matches!(
            read_guarded_file(&f, true, false).unwrap(),
            ReadResult::Text { .. }
        ));
    }

    #[test]
    fn overwrites_existing_target() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("note.txt");
        std::fs::write(&target, b"old").unwrap();
        write_atomic(&target, b"new", None, None, false, false).unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"new");
    }

    #[cfg(unix)]
    #[test]
    fn does_not_follow_legacy_staging_symlink() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let outside = dir.path().join("outside.txt");
        std::fs::write(&outside, b"untouched").unwrap();

        let target = dir.path().join("note.txt");
        // Pre-stage a symlink at the legacy deterministic staging path.
        let legacy = dir.path().join(".note.txt.fork-ade.tmp");
        symlink(&outside, &legacy).unwrap();

        write_atomic(&target, b"payload", None, None, false, false).unwrap();

        assert_eq!(std::fs::read(&target).unwrap(), b"payload");
        // The pre-staged symlink target must not have been written through.
        assert_eq!(std::fs::read(&outside).unwrap(), b"untouched");
    }

    #[cfg(unix)]
    #[test]
    fn replacing_a_dangling_symlink_uses_new_file_permissions() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = tempfile::tempdir().unwrap();
        let link = dir.path().join("dangling.txt");
        symlink(dir.path().join("missing-target"), &link).unwrap();

        let err = write_atomic(&link, b"nope", None, None, true, false).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::AlreadyExists);

        let sibling = dir.path().join("sibling.txt");
        std::fs::write(&sibling, b"ok").unwrap();
        let expected_mode = std::fs::metadata(&sibling).unwrap().permissions().mode() & 0o777;

        write_atomic(&link, b"replaced", None, None, false, false).unwrap();
        let meta = std::fs::symlink_metadata(&link).unwrap();
        assert!(meta.file_type().is_file());
        assert_eq!(meta.permissions().mode() & 0o777, expected_mode);
        assert_eq!(std::fs::read(&link).unwrap(), b"replaced");
    }
}
