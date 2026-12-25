// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
//! Rust half of the AI path guard. Keep it in sync with
//! `src/modules/ai/lib/security.ts`: both run `secret_path_cases.json`.
use std::path::Path;

const SYSTEM_DIRS: &[&str] = &[
    "/etc/",
    "/private/etc/",
    "/proc/",
    "/sys/",
    "/dev/",
    "/var/db/",
    "/var/root/",
    "/private/var/db/",
    "/private/var/root/",
];

const PROTECTED_DIRS: &[&str] = &[
    "/.ssh/",
    "/.gnupg/",
    "/.aws/",
    "/.azure/",
    "/.kube/",
    "/.docker/",
    "/.codex/",
    "/.config/gh/",
    "/.config/git/",
    "/.config/gcloud/",
    "/.config/op/",
    "/.git/",
    "/.terraform.d/",
    "/.mozilla/firefox/",
    "/.config/mozilla/firefox/",
    "/library/keychains/",
    "/library/cookies/",
    "/library/application support/firefox/profiles/",
    "/microsoft/credentials/",
    "/microsoft/protect/",
    "/appdata/roaming/gcloud/",
    "/appdata/roaming/github cli/",
    "/appdata/roaming/mozilla/firefox/profiles/",
];

const NAMES: &[&str] = &[
    ".env",
    ".envrc",
    ".git-credentials",
    ".vault-token",
    ".npmrc",
    ".netrc",
    "_netrc",
    ".pgpass",
    ".pypirc",
    "authorized_keys",
    "known_hosts",
    "htpasswd",
    ".htpasswd",
    "key4.db",
    "logins.json",
    "id_rsa",
    "id_dsa",
    "id_ecdsa",
    "id_ed25519",
];

const EXTENSIONS: &[&str] = &[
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

const SECRET_WORDS: &[&str] = &["secret", "secrets", "credential", "credentials"];
const SECRET_FORMATS: &[&str] = &[".json", ".yaml", ".yml", ".toml", ".env"];

const SOURCE_EXTENSIONS: &[&str] = &[
    "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "rs", "py", "go", "java", "kt", "rb",
    "php", "cs", "swift", "c", "cc", "cpp", "h", "hh", "hpp", "vue", "svelte",
];

pub(crate) fn secret_path(path: &Path) -> bool {
    let path = super::to_canon(path)
        .replace('\\', "/")
        .to_ascii_lowercase();
    let raw_name = path.rsplit('/').next().unwrap_or_default();
    comparison_forms(&path).iter().any(|form| {
        let name = form.trim_end_matches('/').rsplit('/').next();
        SYSTEM_DIRS.iter().any(|dir| form.starts_with(dir))
            || PROTECTED_DIRS.iter().any(|dir| form.contains(dir))
            || secret_name(name.unwrap_or_default())
    }) || secret_name(raw_name)
}

/// `//a/b/c` names a network share on Windows but `/a/b/c` on Unix, so both
/// readings are checked. Every form starts and ends with a slash.
fn comparison_forms(path: &str) -> Vec<String> {
    let mut path = path;
    if let Some(rest) = path
        .strip_prefix("//?/")
        .or_else(|| path.strip_prefix("//./"))
    {
        // The share is stripped again below, which needs the leading slashes.
        path = match rest.strip_prefix("unc/") {
            Some(_) => return comparison_forms(&format!("//{}", &rest[4..])),
            None => rest,
        };
    }
    if path.as_bytes().get(1) == Some(&b':') && path.as_bytes()[0].is_ascii_alphabetic() {
        path = &path[2..];
    }
    let mut forms = vec![normalize(path)];
    if let Some(unc) = path.strip_prefix("//") {
        let mut parts = unc.splitn(3, '/');
        if let (Some(_), Some(_), rest) = (parts.next(), parts.next(), parts.next()) {
            forms.push(normalize(rest.unwrap_or_default()));
        }
    }
    forms
}

fn normalize(path: &str) -> String {
    let mut parts = Vec::new();
    for segment in path.split('/') {
        // Windows ignores trailing dots, trailing spaces and stream names.
        let segment = segment.split(':').next().unwrap_or_default().trim_end();
        if segment == ".." {
            parts.pop();
            continue;
        }
        let segment = segment.trim_end_matches(['.', ' ']);
        if !segment.is_empty() {
            parts.push(segment);
        }
    }
    if parts.is_empty() {
        return "/".into();
    }
    format!("/{}/", parts.join("/"))
}

// A backup or copy suffix such as `.bak`, `-old` or `~` keeps the file just
// as sensitive.
fn ends(rest: &str) -> bool {
    rest.is_empty()
        || rest.starts_with(|c: char| {
            matches!(c, '.' | '_' | '-' | '~' | ':' | '#' | '$') || c.is_whitespace()
        })
}

fn secret_name(base: &str) -> bool {
    // Editor lock and autosave names: `.#name`, `#name#` and `~$name`.
    let base = [".#", "#", "~$"]
        .iter()
        .find_map(|prefix| base.strip_prefix(prefix))
        .unwrap_or(base);
    let has_extension = |extension: &str| {
        base.match_indices(extension)
            .any(|(index, _)| ends(&base[index + extension.len()..]))
    };
    // What follows a word that starts the name or one of its parts.
    let after_word = |word: &str, accept: &dyn Fn(&str) -> bool| {
        base.match_indices(word).any(|(index, _)| {
            (index == 0 || base[..index].ends_with(['-', '_', '.']))
                && accept(&base[index + word.len()..])
        })
    };
    let is_source = base
        .rsplit_once('.')
        .is_some_and(|(_, extension)| SOURCE_EXTENSIONS.contains(&extension));

    NAMES
        .iter()
        .any(|name| base.strip_prefix(name).is_some_and(ends))
        || EXTENSIONS.iter().any(|extension| has_extension(extension))
        || (!is_source
            && (has_extension(".env") || base.strip_prefix("credentials").is_some_and(ends)))
        || SECRET_WORDS.iter().any(|word| {
            after_word(word, &|rest| {
                SECRET_FORMATS
                    .iter()
                    .any(|format| rest.strip_prefix(format).is_some_and(ends))
            })
        })
        || ["service-account", "service_account", "serviceaccount"]
            .iter()
            .any(|word| {
                after_word(word, &|rest| {
                    rest.match_indices(".json")
                        .any(|(index, json)| ends(&rest[index + json.len()..]))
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
}
