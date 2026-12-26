// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
//! Rust half of the AI path guard. Keep it in sync with
//! `src/modules/ai/lib/security.ts`: both run `secret_path_cases.json`.
use std::borrow::Cow;
use std::path::Path;

const SYSTEM_DIRS: &[&str] = &[
    "etc",
    "private/etc",
    "proc",
    "sys",
    "dev",
    "var/db",
    "var/root",
    "private/var/db",
    "private/var/root",
];

// Protected wherever they appear, together with variants such as `.ssh-work`.
const PROTECTED_DIRS: &[&str] = &[
    ".ssh",
    ".gnupg",
    ".aws",
    ".azure",
    ".kube",
    ".docker",
    ".codex",
    ".config/gh",
    ".config/git",
    ".config/gcloud",
    ".config/op",
    ".git",
    ".terraform.d",
    ".mozilla/firefox",
    ".config/mozilla/firefox",
    "library/keychains",
    "library/cookies",
    "library/application support/firefox/profiles",
    "library/mozilla/firefox/profiles",
    "appdata/roaming/gcloud",
];

// Common names in ordinary repositories, so they only count below a Windows
// profile or system directory.
const PROFILE_DIRS: &[&str] = &[
    "microsoft/credentials",
    "microsoft/protect",
    "microsoft/vault",
    "github cli",
    "mozilla/firefox/profiles",
];

const MACHINE_ROOTS: &[&str] = &["windows", "programdata"];
const APP_DATA: &[&str] = &["appdata", "application data"];

// Parents of per-user directories. Roaming profiles are often redirected to
// another drive or share, such as `D:\Profiles\me`.
const PROFILE_ROOTS: &[&str] = &[
    "users",
    "users$",
    "documents and settings",
    "documents and settings$",
    "profile",
    "profile$",
    "profiles",
    "profiles$",
    "roaming",
    "roaming$",
    "home$",
];

// Secret under any name around them, even with a source file extension.
const SECRET_SUFFIXES: &[&str] = &[
    ".env",
    ".envrc",
    ".git-credentials",
    ".vault-token",
    ".npmrc",
    ".netrc",
    ".pgpass",
    ".pypirc",
    ".pem",
    ".key",
    ".p12",
    ".pfx",
    ".asc",
    ".gpg",
    ".keystore",
    ".jks",
    ".ppk",
    ".kdbx",
    ".tfvars",
    ".tfstate",
];
const SECRET_FILES: &[&str] = &["key4.db", "logins.json"];
const KEY_FILES: &[&str] = &["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"];
// Words that end in "id", as in `valid_rsa`, unlike `myid_rsa`.
const ID_WORDS: &[&str] = &[
    "valid", "invalid", "solid", "hybrid", "rapid", "android", "uuid", "guid", "grid", "openid",
    "fluid", "rigid", "liquid", "void", "paid", "said", "avoid", "mid", "kid", "bid", "did", "lid",
    "rid", "aid",
];

// Ordinary words, which also name source files such as `credentials.ts`.
const GENERIC_SUFFIXES: &[&str] = &["credentials", ".secret", ".secrets", "_netrc"];
const GENERIC_WORDS: &[&str] = &["known_hosts", "authorized_keys", "htpasswd"];
const DATA_FORMATS: &[&str] = &[
    ".json",
    ".yaml",
    ".yml",
    ".toml",
    ".env",
    ".txt",
    ".ini",
    ".cfg",
    ".conf",
    ".csv",
    ".xml",
    ".properties",
    ".bak",
    ".backup",
    ".bkp",
    ".old",
    ".orig",
    ".sql",
    ".dump",
];

const BACKUP_WORDS: &[&str] = &[
    "backup", "backups", "bak", "bkp", "old", "orig", "original", "copy", "save", "saved", "prev",
    "previous", "tmp", "temp", "archive", "swp", "tar", "gz", "tgz", "zip",
];
const ENVIRONMENT_WORDS: &[&str] = &[
    "production",
    "prod",
    "development",
    "dev",
    "staging",
    "stage",
    "local",
];

// Also attached without a separator, as in `.envbackup` or `id_rsakey`.
const GLUED_WORDS: &[&str] = &[
    "key", "keys", "priv", "private", "pub", "public", "secret", "secrets", "cred", "creds",
    "token", "tokens", "file", "final",
];
const CONFIG_FORMATS: &[&str] = &[".json", ".yaml", ".yml", ".toml"];
// What tools that deal with secrets are called, as in `secret-scanning.yml`.
const TOOLING_WORDS: &[&str] = &[
    "scanning", "scanner", "lint", "linter", "policy", "rule", "rules", "pattern", "patterns",
    "schema", "store",
];
// Folders of other tools, whose names start like a protected directory.
const OTHER_TOOLS: &[&str] = &[
    ".git-blame-ignore-revs",
    ".git-hooks",
    ".azure-pipelines",
    ".aws-sam",
    "gh-dash",
    "git-cola",
];

const SOURCE_EXTENSIONS: &[&str] = &[
    "ts", "tsx", "mts", "mtsx", "cts", "ctsx", "js", "jsx", "mjs", "mjsx", "cjs", "cjsx", "rs",
    "py", "go", "java", "kt", "rb", "php", "cs", "swift", "c", "cc", "cpp", "h", "hh", "hpp",
    "vue", "svelte", "css", "scss",
];
// Files that make a directory called `credentials` a package or its docs.
const DOC_EXTENSIONS: &[&str] = &["md", "mdx", "rst"];
const MANIFESTS: &[&str] = &["package.json", "tsconfig.json", "cargo.toml", "go.mod"];

pub(crate) fn secret_path(path: &Path) -> bool {
    // Bytes that are not UTF-8 turn into U+FFFD, which ends a name like any
    // other character that is not a letter.
    let mut path = fold_case(&super::to_canon(path));
    if uses_backslashes(&path) {
        path = path.replace('\\', "/");
    }
    let path = strip_prefixes(&path);
    // `//a/b/c` names a network share on Windows but `/a/b/c` on Unix, so both
    // readings are checked.
    let share = split_share(&path);
    // Both readings are the same without such names.
    let windows_names =
        path.contains(':') || path.split('/').any(|segment| segment.ends_with(['.', ' ']));
    [false, true]
        .into_iter()
        .take(1 + usize::from(windows_names))
        .any(|windows| {
            let mut roots = segments(&path, windows);
            if let Some((_, inner)) = share {
                roots.extend(segments(inner, windows));
            }
            roots.iter().any(|segments| in_secret_root(segments))
                || share.is_some_and(|(share, _)| {
                    segments(share, windows)
                        .iter()
                        .any(|path| in_profile_dir(path))
                })
        })
}

fn in_secret_root(segments: &[&str]) -> bool {
    has_secret_segment(segments)
        || SYSTEM_DIRS
            .iter()
            .any(|dir| matches_at(segments, 0, dir, |_, _, _| false))
        || PROTECTED_DIRS
            .iter()
            .any(|dir| (0..segments.len()).any(|at| matches_at(segments, at, dir, is_variant)))
        || in_profile_dir(segments)
}

/// On Unix a backslash belongs to the name, unless the path is spelled like a
/// Windows one.
fn uses_backslashes(path: &str) -> bool {
    matches!(path.as_bytes(), [drive, b':', b'\\' | b'/', ..] if drive.is_ascii_alphabetic())
        || [r"\\", r".\", r"..\"]
            .iter()
            .any(|prefix| path.starts_with(prefix))
}

// Case-insensitive filesystems also fold letters such as the long s, which
// `to_lowercase` alone keeps.
fn fold_case(path: &str) -> String {
    if path.is_ascii() {
        path.to_ascii_lowercase()
    } else {
        path.to_uppercase().to_lowercase()
    }
}

/// Drops the verbatim and drive prefixes. A verbatim share keeps its slashes.
fn strip_prefixes(path: &str) -> Cow<'_, str> {
    let path: Cow<str> = match path
        .strip_prefix("//?/")
        .or_else(|| path.strip_prefix("//./"))
    {
        Some(rest) => format!("//{}", rest.strip_prefix("unc/").unwrap_or(rest)).into(),
        None => path.into(),
    };
    let start = match path.as_bytes() {
        [b'/', b'/', drive, b':', b'/', ..] if drive.is_ascii_alphabetic() => 4,
        [drive, b':', ..] if drive.is_ascii_alphabetic() => 2,
        _ => return path,
    };
    path[start..].to_string().into()
}

/// Splits `//server/share/rest` into `share/rest` and `/rest`.
fn split_share(path: &str) -> Option<(&str, &str)> {
    let (server, share) = path.strip_prefix("//")?.split_once('/')?;
    let end = share.find('/').unwrap_or(share.len());
    (!server.is_empty() && end > 0).then(|| (share, &share[end..]))
}

/// Whether a segment leads to the parent directory. Windows ignores stream
/// names, and dots and spaces after `.. `. `...` is no parent anywhere.
pub(super) fn is_parent(segment: &str, windows_names: bool) -> bool {
    if !windows_names {
        return segment == "..";
    }
    let name = segment.split(':').next().unwrap_or_default();
    name.strip_prefix("..").is_some_and(|rest| {
        rest.is_empty()
            || (rest.starts_with(' ') && rest.bytes().all(|byte| matches!(byte, b' ' | b'.')))
    })
}

/// WSL mounts drives as `/mnt/c`.
fn is_drive_mount(segments: &[&str]) -> bool {
    matches!(segments, ["mnt", drive, ..] if matches!(drive.as_bytes(), [b'a'..=b'z']))
}

/// The segments of a path from the root, and those below a WSL drive mount. A
/// `..` cannot climb out of a drive on Windows, but it can on Linux.
fn segments(path: &str, windows_names: bool) -> Vec<Vec<&str>> {
    let mut parts = Vec::new();
    let mut drive: Option<Vec<&str>> = None;
    for raw in path.split('/') {
        if is_parent(raw, windows_names) {
            parts.pop();
            if let Some(drive) = &mut drive {
                drive.pop();
            }
            continue;
        }
        let name = if windows_names {
            // Windows drops the stream name, trailing dots and trailing spaces.
            let name = raw.split(':').next().unwrap_or_default();
            name.trim_end_matches(['.', ' '])
        } else if raw == "." {
            ""
        } else {
            raw
        };
        if name.is_empty() {
            continue;
        }
        parts.push(name);
        if let Some(drive) = &mut drive {
            drive.push(name);
        } else if parts.len() == 2 && is_drive_mount(&parts) {
            drive = Some(Vec::new());
        }
    }
    // Having climbed out of the mount, the path can end up in another one.
    let other = drive
        .as_ref()
        .filter(|drive| is_drive_mount(&parts) && parts.len() - 2 != drive.len())
        .map(|_| parts[2..].to_vec());
    [Some(parts), drive, other].into_iter().flatten().collect()
}

fn starts_with_letter(text: &str) -> bool {
    text.starts_with(|c: char| c.is_ascii_lowercase())
}

fn words(text: &str) -> impl Iterator<Item = &str> {
    text.split(|c: char| !c.is_ascii_lowercase())
        .filter(|word| !word.is_empty())
}

fn is_backup(suffix: &str, _segment: &str, _is_parent: bool) -> bool {
    !starts_with_letter(suffix) && words(suffix).all(|word| BACKUP_WORDS.contains(&word))
}

fn is_variant(suffix: &str, segment: &str, is_parent: bool) -> bool {
    // Parents such as `library` are ordinary words, unlike `.ssh`.
    if is_parent && !segment.starts_with('.') {
        return is_backup(suffix, segment, is_parent);
    }
    !starts_with_letter(suffix)
        && !OTHER_TOOLS.contains(&segment)
        && segment
            .strip_prefix(".docker-compose")
            .is_none_or(starts_with_letter)
}

fn matches_at(
    segments: &[&str],
    start: usize,
    dir: &str,
    is_copy: impl Fn(&str, &str, bool) -> bool,
) -> bool {
    let mut rest = segments[start.min(segments.len())..].iter();
    let last = dir.matches('/').count();
    dir.split('/').enumerate().all(|(index, name)| {
        rest.next()
            .and_then(|segment| Some((segment.strip_prefix(name)?, segment)))
            .is_some_and(|(suffix, segment)| {
                suffix.is_empty() || is_copy(suffix, segment, index < last)
            })
    })
}

/// Whether a segment is one of the names or a backup such as `Windows.old`.
/// `Windows11` is another name, so a separator has to follow.
fn is_anchor(segment: &str, names: &[&str]) -> bool {
    names.iter().any(|name| {
        segment.strip_prefix(name).is_some_and(|suffix| {
            !suffix.starts_with(|c: char| c.is_ascii_digit()) && is_backup(suffix, segment, false)
        })
    })
}

fn in_profile_dir(path: &[&str]) -> bool {
    let at = |start: usize| {
        PROFILE_DIRS
            .iter()
            .any(|dir| matches_at(path, start, dir, is_backup))
    };
    let root = path.first().copied().unwrap_or_default();
    if is_anchor(root, MACHINE_ROOTS) && (1..path.len()).any(at) {
        return true;
    }
    if is_anchor(root, PROFILE_ROOTS)
        && (at(2) || matches!(path.get(2), Some(&("roaming" | "local"))) && at(3))
    {
        return true;
    }
    path.iter()
        .enumerate()
        .any(|(index, segment)| is_anchor(segment, APP_DATA) && (index + 1..=index + 3).any(at))
}

/// Whether any segment names a secret, as in `.env/settings`.
fn has_secret_segment(segments: &[&str]) -> bool {
    let Some((leaf, parents)) = segments.split_last() else {
        return false;
    };
    let is_code = has_extension(leaf, SOURCE_EXTENSIONS) && !has_copy_extension(leaf);
    let in_project = is_code || has_extension(leaf, DOC_EXTENSIONS) || MANIFESTS.contains(leaf);
    segments.iter().any(|name| secret_name(name))
        || (!is_code && generic_name(leaf))
        || (!in_project
            && parents
                .iter()
                .any(|name| generic_name(name) || secret_folder(name)))
}

fn has_extension(name: &str, extensions: &[&str]) -> bool {
    name.rsplit_once('.')
        .is_some_and(|(_, extension)| extensions.contains(&extension))
}

/// `credentials.bak.ts` is a copy of a secret, not code.
fn has_copy_extension(name: &str) -> bool {
    after(name, ".", false).any(|rest| {
        let word = leading_word(rest);
        let formats = DATA_FORMATS.iter().map(|format| &format[1..]);
        formats
            .chain(BACKUP_WORDS.iter().copied())
            .any(|copy| word.strip_prefix(copy).is_some_and(only_glued_words))
    })
}

fn leading_word(text: &str) -> &str {
    let end = text.find(|c: char| !c.is_ascii_lowercase());
    &text[..end.unwrap_or(text.len())]
}

/// What follows each place a word appears. With `bounded`, no letter may come
/// before the word.
fn after<'a>(name: &'a str, word: &'a str, bounded: bool) -> impl Iterator<Item = &'a str> + 'a {
    name.match_indices(word)
        .filter(move |(index, _)| {
            !bounded || !name[..*index].ends_with(|c: char| c.is_ascii_lowercase())
        })
        .map(move |(index, _)| &name[index + word.len()..])
}

/// A name only ends where no further letter follows, so `.env1`, `.env+bak`
/// and `.env (1)` stay secret while `.environment` does not match.
fn contains_name(name: &str, words: &[&str], bounded: bool) -> bool {
    words
        .iter()
        .any(|word| after(name, word, bounded).any(|rest| !starts_with_letter(rest)))
}

fn secret_name(name: &str) -> bool {
    SECRET_SUFFIXES
        .iter()
        .any(|word| after(name, word, false).any(ends_name))
        || contains_name(name, SECRET_FILES, false)
        || contains_name(name, &["_netrc"], true)
        || private_key_file(name)
        || name
            .strip_prefix(".secret")
            .is_some_and(|rest| !starts_with_letter(rest.strip_prefix('s').unwrap_or(rest)))
        || service_account_file(name)
        || secret_data_file(name)
}

/// Whether a name ends here, or after more words as in `.envbackup`.
fn ends_name(rest: &str) -> bool {
    only_glued_words(leading_word(rest))
}

fn only_glued_words(text: &str) -> bool {
    let mut rests = vec![text];
    while let Some(rest) = rests.pop() {
        if rest.is_empty() {
            return true;
        }
        for list in [BACKUP_WORDS, ENVIRONMENT_WORDS, GLUED_WORDS] {
            rests.extend(list.iter().filter_map(|word| rest.strip_prefix(word)));
        }
    }
    false
}

fn private_key_file(name: &str) -> bool {
    KEY_FILES.iter().any(|key| {
        name.match_indices(key).any(|(index, _)| {
            let id = &name[..index + "id".len()];
            let word = id.rsplit(|c: char| !c.is_ascii_lowercase()).next();
            !word.is_some_and(|word| ID_WORDS.contains(&word))
                && ends_name(&name[index + key.len()..])
        })
    })
}

/// GCP service account keys, such as `serviceAccountKey.json`.
fn service_account_file(name: &str) -> bool {
    after(name, "service", false).any(|rest| {
        rest.trim_start_matches(|c: char| !c.is_ascii_lowercase())
            .strip_prefix("account")
            .is_some_and(|rest| {
                (ends_name(rest) || rest.strip_prefix('s').is_some_and(ends_name))
                    && contains_name(rest, DATA_FORMATS, false)
            })
    })
}

fn generic_name(name: &str) -> bool {
    contains_name(name, GENERIC_SUFFIXES, false) || contains_name(name, GENERIC_WORDS, true)
}

/// What follows `secret` or `credentials`, unless they are part of a word.
fn after_plural<'a>(
    name: &'a str,
    word: &'a str,
    bounded: bool,
) -> impl Iterator<Item = &'a str> + 'a {
    after(name, word, bounded)
        .map(|rest| rest.strip_prefix('s').unwrap_or(rest))
        .filter(|rest| !starts_with_letter(rest))
}

fn names_tooling(text: &str) -> bool {
    words(text).next().is_some() && words(text).all(|word| TOOLING_WORDS.contains(&word))
}

/// Such as `prod-secrets`.
fn secret_folder(name: &str) -> bool {
    after_plural(name, "secret", true).next().is_some()
}

fn secret_data_file(name: &str) -> bool {
    ["secret", "credential"].iter().any(|word| {
        after_plural(name, word, false).any(|rest| {
            DATA_FORMATS.iter().any(|format| {
                rest.match_indices(format).any(|(index, _)| {
                    !starts_with_letter(&rest[index + format.len()..])
                        && !(CONFIG_FORMATS.contains(format) && names_tooling(&rest[..index]))
                })
            })
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_cases_match_the_frontend_guard() {
        #[derive(serde::Deserialize)]
        struct Cases {
            blocked: Vec<String>,
            allowed: Vec<String>,
        }
        let cases: Cases = serde_json::from_str(include_str!("secret_path_cases.json")).unwrap();
        for path in cases.blocked {
            assert!(secret_path(Path::new(&path)), "{path}");
        }
        for path in cases.allowed {
            assert!(!secret_path(Path::new(&path)), "{path}");
        }
    }
    #[cfg(unix)]
    #[test]
    fn unix_backslashes_and_invalid_bytes_stay_in_the_name() {
        use std::ffi::OsStr;
        use std::os::unix::ffi::OsStrExt;
        for name in [
            &b"/repo/.env\\backup"[..],
            b"/repo/old\\id_rsa",
            b"/repo/.env\xff",
            b"/repo/server.pem\xff\xfe",
            b"/repo/\xffid_rsa",
            b"/repo/\xff/.ssh/config",
            b"/repo/\xff.npmrc",
        ] {
            assert!(secret_path(Path::new(OsStr::from_bytes(name))), "{name:?}");
        }
        // One file name, not a path into `/etc`.
        assert!(!secret_path(Path::new(r"/repo/..\..\etc\passwd")));
        assert!(!secret_path(Path::new(OsStr::from_bytes(
            b"/repo/a\xff.rs"
        ))));
    }
}
