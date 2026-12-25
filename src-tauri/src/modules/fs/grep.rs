// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
use std::collections::HashMap;
use std::io::Read;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use globset::{Glob, GlobSet, GlobSetBuilder};
use grep_regex::{RegexMatcher, RegexMatcherBuilder};
use grep_searcher::sinks::UTF8;
use grep_searcher::{BinaryDetection, SearcherBuilder};
use ignore::{WalkBuilder, WalkState};
use serde::Serialize;

use super::to_canon;
use crate::modules::cancel::EarlyCancels;
use crate::modules::workspace::{resolve_path, WorkspaceEnv};

const SCAN_CAP: usize = 50_000;
const SEARCH_TIMEOUT: Duration = Duration::from_secs(15);
const FILE_SIZE_CAP: u64 = 5 * 1024 * 1024;
const DEFAULT_MAX_RESULTS: usize = 200;
const HARD_MAX_RESULTS: usize = 2000;

/// Supersession counter for interactive content search. Each new interactive
/// query bumps the generation; in-flight walks observe the change and quit,
/// so fast typing stops superseded searches server-side instead of letting
/// them run to completion.
#[derive(Default)]
pub struct ContentSearchState {
    generation: AtomicU64,
    requests: Arc<Mutex<GrepRequests>>,
}

#[derive(Default)]
struct GrepRequests {
    active: HashMap<String, Arc<AtomicBool>>,
    early: EarlyCancels,
}

struct GrepRequest {
    id: Option<String>,
    requests: Arc<Mutex<GrepRequests>>,
    cancelled: Arc<AtomicBool>,
}

impl GrepRequest {
    fn register(state: &ContentSearchState, id: Option<String>) -> Result<Self, String> {
        let cancelled = Arc::new(AtomicBool::new(false));
        if let Some(id) = &id {
            let mut requests = state.requests.lock().unwrap_or_else(|e| e.into_inner());
            if requests.active.contains_key(id) {
                return Err("duplicate grep request ID".into());
            }
            if requests.early.take(id) {
                cancelled.store(true, Ordering::Relaxed);
            }
            requests.active.insert(id.clone(), cancelled.clone());
        }
        Ok(Self {
            id,
            requests: state.requests.clone(),
            cancelled,
        })
    }
}

impl Drop for GrepRequest {
    fn drop(&mut self) {
        if let Some(id) = &self.id {
            self.requests
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .active
                .remove(id);
        }
    }
}

#[tauri::command]
pub fn fs_grep_cancel(state: tauri::State<'_, ContentSearchState>, request_id: String) {
    let mut requests = state.requests.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(flag) = requests.active.get(&request_id) {
        flag.store(true, Ordering::Relaxed);
    } else {
        requests.early.record(request_id);
    }
}

fn secret_path(path: &Path) -> bool {
    let normalized = to_canon(path).replace('\\', "/").to_ascii_lowercase();
    let scoped = normalized
        .trim_start_matches("//?/")
        .trim_start_matches("unc/");
    let scoped = if scoped.as_bytes().get(1) == Some(&b':') {
        &scoped[2..]
    } else {
        scoped
    };
    let mut parts = Vec::new();
    for segment in scoped.split('/') {
        let segment = segment
            .split(':')
            .next()
            .unwrap_or("")
            .trim_end_matches(' ');
        match segment {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            _ => parts.push(segment.trim_end_matches('.')),
        }
    }
    let normalized = format!("/{}/", parts.join("/"));
    if [
        "/etc/",
        "/private/etc/",
        "/proc/",
        "/sys/",
        "/dev/",
        "/var/db/",
        "/var/root/",
        "/private/var/db/",
        "/private/var/root/",
    ]
    .iter()
    .any(|prefix| normalized.starts_with(prefix))
    {
        return true;
    }
    if [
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
        "/library/keychains/",
        "/library/cookies/",
        "/appdata/roaming/microsoft/credentials/",
        "/appdata/local/microsoft/credentials/",
        "/appdata/roaming/gcloud/",
        "/appdata/roaming/github cli/",
    ]
    .iter()
    .any(|segment| normalized.contains(segment))
    {
        return true;
    }
    secret_name(parts.last().copied().unwrap_or_default())
}

// Mirrors SECRET_BASENAME_PATTERNS in src/modules/ai/lib/security.ts.
fn secret_name(base: &str) -> bool {
    const NAMES: &[&str] = &[
        ".env",
        ".envrc",
        ".git-credentials",
        ".credentials.json",
        ".vault-token",
        "credentials",
        ".npmrc",
        ".netrc",
        "_netrc",
        ".pgpass",
        ".pypirc",
        "authorized_keys",
        "known_hosts",
        "htpasswd",
    ];
    const KEY_PREFIXES: &[&str] = &["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"];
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
    const SECRET_FORMATS: &[&str] = &[".json", ".yaml", ".yml", ".toml", ".env"];
    const SOURCE_EXTENSIONS: &[&str] = &[
        "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "rs", "py", "go", "java", "kt", "rb",
        "php", "cs", "swift", "c", "cc", "cpp", "h", "hh", "hpp", "vue", "svelte",
    ];

    // A backup or copy suffix such as `.bak` keeps the file just as sensitive.
    let ends =
        |rest: &str| rest.is_empty() || rest.starts_with(|c: char| c == '.' || c.is_whitespace());
    let has_extension = |extension: &str| {
        base.match_indices(extension)
            .any(|(index, _)| ends(&base[index + extension.len()..]))
    };
    let is_source = || {
        base.rsplit_once('.')
            .is_some_and(|(_, extension)| SOURCE_EXTENSIONS.contains(&extension))
    };

    NAMES
        .iter()
        .any(|name| base.strip_prefix(name).is_some_and(ends))
        || KEY_PREFIXES.iter().any(|prefix| base.starts_with(prefix))
        || EXTENSIONS.iter().any(|extension| has_extension(extension))
        || (has_extension(".env") && !is_source())
        || ["secret", "secrets"].iter().any(|word| {
            base.match_indices(word).any(|(index, _)| {
                let rest = &base[index + word.len()..];
                (index == 0 || base[..index].ends_with(['-', '_', '.']))
                    && SECRET_FORMATS
                        .iter()
                        .any(|format| rest.strip_prefix(format).is_some_and(ends))
            })
        })
        || (["service-account", "service_account", "serviceaccount"]
            .iter()
            .any(|prefix| base.starts_with(prefix))
            && has_extension(".json"))
}

fn guarded_root(
    root: &str,
    workspace: &WorkspaceEnv,
    exclude_secrets: bool,
) -> Result<std::path::PathBuf, String> {
    let path = resolve_path(root, workspace);
    if !exclude_secrets {
        return Ok(path);
    }
    let canonical = std::fs::canonicalize(&path).map_err(|e| e.to_string())?;
    if secret_path(Path::new(root)) || secret_path(&canonical) {
        return Err("search root is inside a protected directory".into());
    }
    Ok(canonical)
}

fn clip_line(text: &str) -> String {
    text.trim_end_matches(['\r', '\n'])
        .chars()
        .take(512)
        .collect()
}

#[derive(Serialize)]
pub struct GrepHit {
    pub path: String,
    pub rel: String,
    pub line: u64,
    pub text: String,
}

#[derive(Serialize)]
pub struct GrepResponse {
    pub hits: Vec<GrepHit>,
    pub truncated: bool,
    pub files_scanned: usize,
}

fn build_globset(patterns: &[String]) -> Result<Option<GlobSet>, String> {
    if patterns.is_empty() {
        return Ok(None);
    }
    let mut b = GlobSetBuilder::new();
    for p in patterns {
        let g = Glob::new(p).map_err(|e| format!("bad glob {p:?}: {e}"))?;
        b.add(g);
    }
    let set = b.build().map_err(|e| format!("globset build: {e}"))?;
    Ok(Some(set))
}

fn escape_literal(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 8);
    for c in s.chars() {
        if "\\.+*?()|[]{}^$".contains(c) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

#[allow(clippy::too_many_arguments)]
fn search_tree(
    root_path: &Path,
    root_display: &str,
    workspace: &WorkspaceEnv,
    matcher: &RegexMatcher,
    globs: &Option<GlobSet>,
    cap: usize,
    exclude_secrets: bool,
    cancel: &(dyn Fn() -> bool + Sync),
) -> GrepResponse {
    let deadline = Instant::now() + SEARCH_TIMEOUT;
    let mut builder = WalkBuilder::new(root_path);
    if exclude_secrets {
        builder.filter_entry(|entry| !secret_path(entry.path()));
    }
    let walker = builder
        .hidden(true)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .ignore(true)
        .parents(true)
        .follow_links(false)
        .build_parallel();

    let hits: Arc<Mutex<Vec<GrepHit>>> = Arc::new(Mutex::new(Vec::new()));
    let scanned = Arc::new(AtomicUsize::new(0));
    let visited = AtomicUsize::new(0);
    let truncated = Arc::new(AtomicBool::new(false));

    walker.run(|| {
        let visited = &visited;
        let matcher = matcher.clone();
        let globs = globs.clone();
        let hits = hits.clone();
        let scanned = scanned.clone();
        let truncated = truncated.clone();
        let root_path = root_path.to_path_buf();
        let root_display = root_display.to_string();
        let workspace = workspace.clone();

        Box::new(move |dent_res| {
            if cancel() || Instant::now() >= deadline {
                truncated.store(true, Ordering::Relaxed);
            }
            if truncated.load(Ordering::Relaxed) {
                return WalkState::Quit;
            }
            let dent = match dent_res {
                Ok(d) => d,
                Err(_) => return WalkState::Continue,
            };
            if !dent.file_type().map(|t| t.is_file()).unwrap_or(false) {
                return WalkState::Continue;
            }
            if visited.fetch_add(1, Ordering::Relaxed) >= SCAN_CAP {
                truncated.store(true, Ordering::Relaxed);
                return WalkState::Quit;
            }
            let path = dent.path();
            let rel = match path.strip_prefix(&root_path) {
                Ok(r) => to_canon(r),
                Err(_) => return WalkState::Continue,
            };
            if globs.as_ref().is_some_and(|set| !set.is_match(&rel)) {
                return WalkState::Continue;
            }
            let mut options = std::fs::OpenOptions::new();
            options.read(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
            }
            let Ok(file) = options.open(path) else {
                return WalkState::Continue;
            };
            if !file
                .metadata()
                .is_ok_and(|meta| meta.is_file() && meta.len() <= FILE_SIZE_CAP)
            {
                return WalkState::Continue;
            }
            scanned.fetch_add(1, Ordering::Relaxed);

            let abs = display_path(path, &root_path, &root_display, &workspace);
            let rel_clone = rel.clone();
            let mut searcher = SearcherBuilder::new()
                .binary_detection(BinaryDetection::quit(b'\x00'))
                .line_number(true)
                .build();

            let _ = searcher.search_reader(
                &matcher,
                file.take(FILE_SIZE_CAP),
                UTF8(|line_num, text| {
                    if cancel() || Instant::now() >= deadline {
                        truncated.store(true, Ordering::Relaxed);
                        return Ok(false);
                    }
                    let line_text = clip_line(text);
                    let mut guard = hits.lock().unwrap();
                    if guard.len() >= cap {
                        truncated.store(true, Ordering::Relaxed);
                        return Ok(false);
                    }
                    guard.push(GrepHit {
                        path: abs.clone(),
                        rel: rel_clone.clone(),
                        line: line_num,
                        text: line_text,
                    });
                    Ok(true)
                }),
            );

            WalkState::Continue
        })
    });

    let final_hits = Arc::try_unwrap(hits)
        .map(|m| m.into_inner().unwrap())
        .unwrap_or_default();

    GrepResponse {
        hits: final_hits,
        truncated: truncated.load(Ordering::Relaxed),
        files_scanned: scanned.load(Ordering::Relaxed),
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn fs_grep(
    state: tauri::State<'_, ContentSearchState>,
    request_id: Option<String>,
    exclude_secrets: Option<bool>,
    pattern: String,
    root: String,
    glob: Option<Vec<String>>,
    case_insensitive: Option<bool>,
    max_results: Option<usize>,
    workspace: Option<WorkspaceEnv>,
) -> Result<GrepResponse, String> {
    let request = GrepRequest::register(&state, request_id)?;
    super::blocking(move || {
        grep_files(
            pattern,
            root,
            glob,
            case_insensitive,
            max_results,
            WorkspaceEnv::from_option(workspace),
            exclude_secrets.unwrap_or(false),
            &|| request.cancelled.load(Ordering::Relaxed),
        )
    })
    .await
}

#[allow(clippy::too_many_arguments)]
pub fn grep_files(
    pattern: String,
    root: String,
    glob: Option<Vec<String>>,
    case_insensitive: Option<bool>,
    max_results: Option<usize>,
    workspace: WorkspaceEnv,
    exclude_secrets: bool,
    cancel: &(dyn Fn() -> bool + Sync),
) -> Result<GrepResponse, String> {
    if pattern.is_empty() {
        return Err("empty pattern".into());
    }
    let root_path = guarded_root(&root, &workspace, exclude_secrets)?;
    if !root_path.is_dir() {
        return Err(format!("not a directory: {root}"));
    }
    let cap = max_results
        .unwrap_or(DEFAULT_MAX_RESULTS)
        .clamp(1, HARD_MAX_RESULTS);

    let matcher = RegexMatcherBuilder::new()
        .case_insensitive(case_insensitive.unwrap_or(false))
        .line_terminator(Some(b'\n'))
        .build(&pattern)
        .map_err(|e| format!("bad regex: {e}"))?;

    let globs = build_globset(glob.as_deref().unwrap_or(&[]))?;

    Ok(search_tree(
        &root_path,
        &root,
        &workspace,
        &matcher,
        &globs,
        cap,
        exclude_secrets,
        cancel,
    ))
}

/// Interactive content search for the command palette. Treats the query as a
/// literal (smart-case), and self-cancels when a newer query arrives.
#[tauri::command]
pub async fn fs_grep_interactive(
    app: tauri::AppHandle,
    pattern: String,
    root: String,
    max_results: Option<usize>,
    workspace: Option<WorkspaceEnv>,
) -> Result<GrepResponse, String> {
    use tauri::Manager;
    let my_gen = app
        .state::<ContentSearchState>()
        .generation
        .fetch_add(1, Ordering::SeqCst)
        + 1;
    super::blocking(move || {
        let state = app.state::<ContentSearchState>();
        if pattern.trim().is_empty() {
            return Err("empty pattern".into());
        }

        let workspace = WorkspaceEnv::from_option(workspace);
        let root_path = resolve_path(&root, &workspace);
        if !root_path.is_dir() {
            return Err(format!("not a directory: {root}"));
        }
        let cap = max_results
            .unwrap_or(DEFAULT_MAX_RESULTS)
            .clamp(1, HARD_MAX_RESULTS);

        let matcher = RegexMatcherBuilder::new()
            .case_smart(true)
            .line_terminator(Some(b'\n'))
            .build(&escape_literal(&pattern))
            .map_err(|e| format!("bad pattern: {e}"))?;

        let cancel = || state.generation.load(Ordering::SeqCst) != my_gen;
        Ok(search_tree(
            &root_path, &root, &workspace, &matcher, &None, cap, false, &cancel,
        ))
    })
    .await
}

#[derive(Serialize)]
pub struct GlobHit {
    pub path: String,
    pub rel: String,
}

#[derive(Serialize)]
pub struct GlobResponse {
    pub hits: Vec<GlobHit>,
    pub truncated: bool,
}

#[tauri::command]
pub async fn fs_glob(
    exclude_secrets: Option<bool>,
    pattern: String,
    root: String,
    max_results: Option<usize>,
    workspace: Option<WorkspaceEnv>,
) -> Result<GlobResponse, String> {
    super::blocking(move || {
        if pattern.is_empty() {
            return Err("empty pattern".into());
        }
        let workspace = WorkspaceEnv::from_option(workspace);
        let exclude_secrets = exclude_secrets.unwrap_or(false);
        let root_path = guarded_root(&root, &workspace, exclude_secrets)?;
        if !root_path.is_dir() {
            return Err(format!("not a directory: {root}"));
        }
        let cap = max_results.unwrap_or(500).clamp(1, HARD_MAX_RESULTS);

        let glob = Glob::new(&pattern).map_err(|e| format!("bad glob: {e}"))?;
        let mut gb = GlobSetBuilder::new();
        gb.add(glob);
        let set = gb.build().map_err(|e| format!("globset build: {e}"))?;

        let mut builder = WalkBuilder::new(&root_path);
        if exclude_secrets {
            builder.filter_entry(|entry| !secret_path(entry.path()));
        }
        let walker = builder
            .hidden(true)
            .git_ignore(true)
            .git_global(true)
            .git_exclude(true)
            .ignore(true)
            .parents(true)
            .follow_links(false)
            .build();

        let mut hits: Vec<GlobHit> = Vec::new();
        let mut truncated = false;
        let deadline = Instant::now() + SEARCH_TIMEOUT;
        for (index, dent) in walker.flatten().enumerate() {
            if hits.len() >= cap || index >= SCAN_CAP || Instant::now() >= deadline {
                truncated = true;
                break;
            }
            if !dent.file_type().map(|t| t.is_file()).unwrap_or(false) {
                continue;
            }
            let path = dent.path();
            let rel = match path.strip_prefix(&root_path) {
                Ok(r) => to_canon(r),
                Err(_) => continue,
            };
            if !set.is_match(&rel) {
                continue;
            }
            hits.push(GlobHit {
                path: display_path(path, &root_path, &root, &workspace),
                rel,
            });
        }

        Ok(GlobResponse { hits, truncated })
    })
    .await
}

fn display_path(
    path: &std::path::Path,
    root_path: &std::path::Path,
    root_display: &str,
    workspace: &WorkspaceEnv,
) -> String {
    if workspace.is_wsl() {
        if let Ok(rel) = path.strip_prefix(root_path) {
            let rel = to_canon(rel);
            return if rel.is_empty() {
                root_display.to_string()
            } else if root_display.ends_with('/') {
                format!("{root_display}{rel}")
            } else {
                format!("{root_display}/{rel}")
            };
        }
    }
    to_canon(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escape_literal_escapes_regex_meta() {
        assert_eq!(escape_literal("a.b(c)"), "a\\.b\\(c\\)");
        assert_eq!(escape_literal("plain text"), "plain text");
    }

    #[test]
    fn secret_file_names_keep_source_files_searchable() {
        for path in ["src/modules/secrets.rs", "src/modules/secrets.ts"] {
            assert!(!secret_path(Path::new(path)));
        }
        for path in [
            "secrets.json",
            "secret.yaml",
            "secret.yml",
            "secrets.toml",
            "secrets.env",
        ] {
            assert!(secret_path(Path::new(path)));
        }
    }

    // Keep in sync with "secret file variants" in security.test.ts.
    #[test]
    fn secret_file_names_match_the_frontend_guard() {
        for name in [
            "prod.env.local",
            "app.env.bak",
            ".env",
            ".env.local",
            ".envrc.local",
            ".envrc.bak",
            "terraform.tfvars.backup",
            "prod.auto.tfvars.json",
            "terraform.tfstate.1700000000.backup",
            "terraform.tfstate.old",
            "secret.json.bak",
            "secret.yaml.old",
            "my-secrets.json",
            "client_secret.json",
            ".git-credentials.bak",
            "server.pem.old",
            "service-account-prod.json.bak",
        ] {
            assert!(secret_path(&Path::new("/repo").join(name)), "{name}");
        }
        for path in [
            "src-tauri/src/modules/lsp/env.rs",
            "src-tauri/src/modules/secrets.rs",
            "src/modules/ai/lib/secrets.ts",
            "src/vite-env.d.ts",
            "src/config.env.ts",
            "src/environment.json",
            "docs/secrets.md",
            "src/secretary.json",
            "infra/main.tf",
        ] {
            assert!(!secret_path(&Path::new("/repo").join(path)), "{path}");
        }
        assert!(secret_path(Path::new(
            "C:\\Users\\me\\AppData\\Roaming\\GitHub CLI\\hosts.yml"
        )));
    }

    #[test]
    fn requests_survive_a_poisoned_lock() {
        let state = ContentSearchState::default();
        let requests = state.requests.clone();
        let _ = std::thread::spawn(move || {
            let _guard = requests.lock().unwrap();
            panic!("poison");
        })
        .join();
        let request = GrepRequest::register(&state, Some("id".into())).unwrap();
        drop(request);
        assert!(GrepRequest::register(&state, Some("id".into())).is_ok());
    }

    #[test]
    fn ai_search_skips_secret_files_and_clips_unicode_lines() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("public.txt"), "λ".repeat(600)).unwrap();
        std::fs::write(dir.path().join("server.env"), "λsecret").unwrap();
        std::fs::write(dir.path().join("terraform.tfstate"), "λsecret").unwrap();
        let result = grep_files(
            "λ".into(),
            to_canon(dir.path()),
            None,
            None,
            None,
            WorkspaceEnv::Local,
            true,
            &|| false,
        )
        .unwrap();
        assert_eq!(result.files_scanned, 1);
        assert_eq!(result.hits[0].rel, "public.txt");
        assert_eq!(result.hits[0].text, "λ".repeat(512));
        assert!(!secret_path(Path::new("/repo/src/modules/proc/group.rs")));
        assert!(secret_path(Path::new("/proc/self/environ")));
    }

    #[test]
    fn search_tree_respects_cancellation() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), "hello\nfind me here\n").unwrap();
        let matcher = RegexMatcherBuilder::new().build("find").unwrap();
        let ws = WorkspaceEnv::from_option(None);
        let root_display = dir.path().to_string_lossy().to_string();

        let live = search_tree(
            dir.path(),
            &root_display,
            &ws,
            &matcher,
            &None,
            100,
            false,
            &|| false,
        );
        assert_eq!(live.hits.len(), 1, "uncancelled search finds the match");

        let stopped = search_tree(
            dir.path(),
            &root_display,
            &ws,
            &matcher,
            &None,
            100,
            false,
            &|| true,
        );
        assert!(stopped.hits.is_empty(), "cancelled search yields nothing");
    }
}
