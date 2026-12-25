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

// Protected wherever they appear, together with copies such as `.ssh-backup`.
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
    ".tfvars",
    ".tfstate",
];
const SECRET_WORDS: &[&str] = &[
    "_netrc",
    "key4.db",
    "logins.json",
    "id_rsa",
    "id_dsa",
    "id_ecdsa",
    "id_ed25519",
];

// Ordinary words, which also name source files such as `credentials.ts`.
const GENERIC_SUFFIXES: &[&str] = &["credentials", ".secret", ".secrets"];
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
    // On Unix a backslash belongs to the name, unless this is a Windows path.
    if path.starts_with(r"\\") || path.get(1..3) == Some(r":\") {
        path = path.replace('\\', "/");
    }
    let path = strip_prefixes(&path);
    let literal = segments(&path, false);
    let mut roots = vec![segments(&path, true)];
    let mut profiles = roots.clone();
    // `//a/b/c` names a network share on Windows but `/a/b/c` on Unix, so both
    // readings are checked.
    if let Some((share, inner)) = split_share(&path) {
        roots.push(segments(inner, true));
        profiles.extend([segments(share, true), segments(inner, true)]);
    }

    has_secret_segment(&literal)
        || roots.iter().any(|segments| {
            has_secret_segment(segments)
                || SYSTEM_DIRS
                    .iter()
                    .any(|dir| matches_at(segments, 0, dir, false))
                || PROTECTED_DIRS.iter().any(|dir| {
                    (0..segments.len()).any(|start| matches_at(segments, start, dir, true))
                })
        })
        || profiles.iter().any(|segments| in_profile_dir(segments))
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

fn segments(path: &str, windows_names: bool) -> Vec<&str> {
    let mut parts = Vec::new();
    for raw in path.split('/') {
        // Windows ignores stream names, trailing dots and trailing spaces.
        let segment = if windows_names {
            raw.split(':').next().unwrap_or_default().trim_end()
        } else {
            raw
        };
        if segment == ".." {
            parts.pop();
            continue;
        }
        let name = if windows_names {
            segment.trim_end_matches(['.', ' '])
        } else {
            segment
        };
        if !name.is_empty() && name != "." {
            parts.push(name);
        }
    }
    parts
}

fn starts_with_letter(text: &str) -> bool {
    text.starts_with(|c: char| c.is_ascii_lowercase())
}

/// Whether only the given words, digits and punctuation follow a name.
fn only_words(rest: &str, words: &[&[&str]]) -> bool {
    !starts_with_letter(rest)
        && rest
            .split(|c: char| !c.is_ascii_lowercase())
            .all(|word| word.is_empty() || words.iter().any(|list| list.contains(&word)))
}

fn matches_at(segments: &[&str], start: usize, dir: &str, copies: bool) -> bool {
    let mut rest = segments[start.min(segments.len())..].iter();
    dir.split('/').all(|name| {
        rest.next()
            .and_then(|segment| segment.strip_prefix(name))
            .is_some_and(|suffix| {
                suffix.is_empty() || (copies && only_words(suffix, &[BACKUP_WORDS]))
            })
    })
}

fn in_profile_dir(path: &[&str]) -> bool {
    let at = |start: usize| {
        PROFILE_DIRS
            .iter()
            .any(|dir| matches_at(path, start, dir, true))
    };
    // WSL mounts drives as `/mnt/c`.
    let offset = match path {
        ["mnt", drive, ..] if drive.len() == 1 => 2,
        _ => 0,
    };
    let root = path.get(offset).copied().unwrap_or_default();
    if matches!(root, "windows" | "programdata") && (offset + 1..path.len()).any(at) {
        return true;
    }
    if PROFILE_ROOTS.contains(&root)
        && (at(offset + 2)
            || matches!(path.get(offset + 2), Some(&("roaming" | "local"))) && at(offset + 3))
    {
        return true;
    }
    path.iter().enumerate().any(|(index, segment)| {
        matches!(*segment, "appdata" | "application data") && (index + 1..=index + 3).any(at)
    })
}

/// Whether any segment names a secret, as in `.env/settings`.
fn has_secret_segment(segments: &[&str]) -> bool {
    let Some((leaf, parents)) = segments.split_last() else {
        return false;
    };
    let in_project = has_extension(leaf, SOURCE_EXTENSIONS)
        || has_extension(leaf, DOC_EXTENSIONS)
        || MANIFESTS.contains(leaf);
    let generic = |name: &str| generic_name(name) && !has_extension(name, SOURCE_EXTENSIONS);
    segments.iter().any(|name| secret_name(name))
        || generic(leaf)
        || (!in_project && parents.iter().any(|name| generic(name)))
}

fn has_extension(name: &str, extensions: &[&str]) -> bool {
    name.rsplit_once('.')
        .is_some_and(|(_, extension)| extensions.contains(&extension))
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
    contains_name(name, SECRET_SUFFIXES, false)
        || contains_name(name, SECRET_WORDS, true)
        || ["service-account", "service_account", "serviceaccount"]
            .iter()
            .any(|word| {
                after(name, word, false)
                    .next()
                    .is_some_and(|rest| contains_name(rest, &[".json"], false))
            })
}

fn generic_name(name: &str) -> bool {
    contains_name(name, GENERIC_SUFFIXES, false)
        || contains_name(name, GENERIC_WORDS, true)
        || ["secret", "credential"].iter().any(|word| {
            after(name, word, false).any(|rest| {
                let rest = rest.strip_prefix('s').unwrap_or(rest);
                !starts_with_letter(rest)
                    && DATA_FORMATS.iter().any(|format| {
                        rest.match_indices(format).any(|(index, _)| {
                            !starts_with_letter(&rest[index + format.len()..])
                                && only_words(&rest[..index], &[BACKUP_WORDS, ENVIRONMENT_WORDS])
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
