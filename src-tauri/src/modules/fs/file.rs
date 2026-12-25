// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;
use std::{
    fs,
    io::{Read, Write},
};

use serde::Serialize;
use tauri::Emitter;
use tempfile::NamedTempFile;

use super::secret_path::secret_path;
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
    pub kind: StatKind,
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

/// Writes `content` next to the target. A new file gets the permissions the
/// umask allows, applied by the kernel when it is created. The replacement of
/// an existing file stays private until that file's permissions are copied.
fn stage(parent: &Path, content: &[u8], new_file: bool) -> std::io::Result<NamedTempFile> {
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    if new_file {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o666));
    }
    #[cfg(not(unix))]
    let _ = new_file;
    let mut tmp = builder.tempfile_in(parent)?;
    tmp.write_all(content)?;
    Ok(tmp)
}

fn ensure_writable_non_secret(target: &Path) -> std::io::Result<()> {
    use std::io::{Error, ErrorKind};
    if secret_path(target) {
        return Err(Error::new(ErrorKind::PermissionDenied, SECRET_REFUSED));
    }
    let mut ancestor = target;
    let mut suffix = Vec::new();
    while !ancestor.as_os_str().is_empty() {
        match fs::canonicalize(ancestor) {
            Ok(mut resolved) => {
                for segment in suffix.into_iter().rev() {
                    resolved.push(segment);
                }
                if secret_path(&resolved) {
                    return Err(Error::new(ErrorKind::PermissionDenied, SECRET_REFUSED));
                }
                return Ok(());
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {
                if let Some(name) = ancestor.file_name() {
                    suffix.push(name.to_os_string());
                }
                match ancestor.parent() {
                    Some(parent) if parent != ancestor => ancestor = parent,
                    _ => break,
                }
            }
            Err(error) => return Err(error),
        }
    }
    Err(Error::new(
        ErrorKind::NotFound,
        "could not resolve parent directory",
    ))
}

fn write_atomic(
    target: &Path,
    content: &[u8],
    expected_mtime: Option<u64>,
    expected_not_exists: bool,
    exclude_secrets: bool,
) -> std::io::Result<u64> {
    use std::io::{Error, ErrorKind};

    let parent = target
        .parent()
        .ok_or_else(|| Error::new(ErrorKind::InvalidInput, "path has no parent"))?;
    let _guard = WRITES
        .lock()
        .map_err(|_| Error::other("file write lock poisoned"))?;
    if exclude_secrets {
        ensure_writable_non_secret(target)?;
    }
    let original = match fs::symlink_metadata(target) {
        Ok(metadata) => Some(metadata),
        Err(error) if error.kind() == ErrorKind::NotFound => None,
        Err(error) => return Err(error),
    };
    let existing_perms = match fs::metadata(target) {
        Ok(metadata) if metadata.is_file() => Some(metadata.permissions()),
        Ok(_) => None,
        Err(error) if error.kind() == ErrorKind::NotFound => None,
        Err(error) => return Err(error),
    };
    let is_new = existing_perms.is_none() && original.is_none();
    let tmp = stage(parent, content, is_new)?;
    tmp.as_file().sync_all()?;
    if expected_not_exists && original.is_some() {
        return Err(Error::new(
            ErrorKind::AlreadyExists,
            "conflict: file already exists",
        ));
    }
    if let Some(expected) = expected_mtime {
        // Reads report the mtime behind a symlink, so compare the same one.
        let current = fs::metadata(target).ok();
        if !current
            .is_some_and(|metadata| metadata.is_file() && mtime_millis(&metadata) == expected)
        {
            return Err(Error::other("conflict: file changed since it was reviewed"));
        }
    }
    if exclude_secrets {
        ensure_writable_non_secret(target)?;
    }
    if let Some(perms) = existing_perms {
        tmp.as_file().set_permissions(perms)?;
    }
    let file = if expected_not_exists {
        tmp.persist_noclobber(target).map_err(|error| {
            if error.error.kind() == ErrorKind::AlreadyExists {
                Error::new(ErrorKind::AlreadyExists, "conflict: file already exists")
            } else {
                error.error
            }
        })?
    } else {
        tmp.persist(target).map_err(|e| e.error)?
    };
    Ok(mtime_millis(&file.metadata()?))
}

/// Returns the new mtime so the editor can track disk state for conflict
/// detection without a follow-up stat.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn fs_write_file(
    path: String,
    content: String,
    workspace: Option<WorkspaceEnv>,
    source: Option<String>,
    expected_mtime: Option<u64>,
    expected_not_exists: Option<bool>,
    exclude_secrets: Option<bool>,
    app: tauri::AppHandle,
) -> Result<u64, String> {
    let workspace = WorkspaceEnv::from_option(workspace);
    let write_path = path.clone();
    let mtime = super::blocking(move || {
        write_atomic(
            &resolve_path(&write_path, &workspace),
            content.as_bytes(),
            expected_mtime,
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

    Ok(mtime)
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
        assert!(wsl_canonical_path("//wsl$/Other/etc/passwd", "Ubuntu").is_err());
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

        write_atomic(&link, b"updated", None, false, false).unwrap();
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
        let ReadResult::Text { mtime, .. } = read_guarded_file(&link, false, false).unwrap() else {
            panic!("expected text");
        };

        set_modified(2_000);
        assert!(write_atomic(&link, b"updated", Some(mtime), false, false)
            .unwrap_err()
            .to_string()
            .contains("conflict"));
        assert_eq!(fs::read(&link).unwrap(), b"original");

        set_modified(1_000);
        write_atomic(&link, b"updated", Some(mtime), false, false).unwrap();
        assert_eq!(fs::read(&link).unwrap(), b"updated");
    }

    #[test]
    fn detects_version_and_create_conflicts_without_replacing_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("reviewed.txt");
        let version = write_atomic(&path, b"first", None, true, false).unwrap();
        assert!(write_atomic(&path, b"later", None, true, false)
            .unwrap_err()
            .to_string()
            .contains("conflict"));
        assert!(
            write_atomic(&path, b"later", Some(version + 1), false, false)
                .unwrap_err()
                .to_string()
                .contains("conflict")
        );
        assert_eq!(fs::read(&path).unwrap(), b"first");
        write_atomic(&path, b"later", Some(version), false, false).unwrap();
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
    fn replacements_stay_private_while_staged() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let staged = stage(dir.path(), b"text", false).unwrap();
        let mode = staged.as_file().metadata().unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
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
            } => {
                assert_eq!(content, "hello world");
                assert_eq!(size, 11);
                assert!(mtime > 0);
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
        write_atomic(&target, b"new", None, false, false).unwrap();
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

        write_atomic(&target, b"payload", None, false, false).unwrap();

        assert_eq!(std::fs::read(&target).unwrap(), b"payload");
        // The pre-staged symlink target must not have been written through.
        assert_eq!(std::fs::read(&outside).unwrap(), b"untouched");
    }
}
