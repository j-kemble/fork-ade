// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
/**
 * Path-safety guards for AI tool calls.
 *
 * Goals:
 *  - Block reads of files that almost always contain secrets (.env*, *.pem,
 *    id_rsa*, .aws/credentials, .ssh/, .git/, kube/azure config, etc.).
 *  - Block writes/exec into the same set, plus directories where automated
 *    mutation is dangerous (system dirs, Windows system dirs).
 *
 * This is a *defense layer*, not a sandbox. The model may still be coaxed
 * into doing something silly within allowed paths - the user-confirmation
 * UI for write/exec is the real safety net. These checks ensure that
 * read tools (which auto-approve) can never silently exfiltrate obvious
 * secrets, and that a single bad approval can't blow up the system.
 *
 * Defense-in-depth notes:
 *  - Comparison surface is lowercased *only for matching*. Original path is
 *    preserved for basename pattern checks and error messages.
 *  - Windows drive prefix (e.g. `C:`) is stripped from the comparison form so
 *    Unix-style root prefix checks behave consistently on both platforms.
 *  - Protected directories match exact-equal-or-descendant, not raw
 *    substring-with-trailing-slash. Bare names (`/Users/me/.ssh`) and
 *    case-variants (`/Users/me/.SSH/config` on macOS/Windows case-insensitive
 *    filesystems) are caught.
 *  - The caller is expected to additionally validate the *canonical* path
 *    (post symlink resolution) via `native.canonicalize` + a second
 *    `checkReadable` pass, since a symlink at an "innocent" path can point
 *    into a protected directory.
 */

// Tail of every pattern below. A backup or copy suffix (`.bak`, `-old`, `~`)
// keeps the file just as sensitive. Windows also strips trailing dots and
// spaces at open time, and NTFS exposes streams via `name:stream`.
const END = String.raw`(?:[._\-~\s:#$]|$)`;
// `prod.env.local` holds secrets, `config.env.ts` is source code.
const NOT_SOURCE = String.raw`(?!.*\.(?:[cm]?[jt]sx?|rs|py|go|java|kt|rb|php|cs|swift|cc?|cpp|hh?|hpp|vue|svelte)$)`;

// Mirrored in src-tauri/src/modules/fs/secret_path.rs. Add shared cases to
// secret_path_cases.json, which the tests on both sides run.
const SECRET_BASENAME_PATTERNS: RegExp[] = [
  String.raw`\.(?:env|envrc|git-credentials|vault-token)${END}`,
  String.raw`(?:\.npmrc|[._]netrc|\.pgpass|\.pypirc)${END}`,
  String.raw`(?:authorized_keys|known_hosts|\.?htpasswd)${END}`,
  String.raw`(?:key4\.db|logins\.json)${END}`, // Firefox passwords
  `id_(?:rsa|dsa|ecdsa|ed25519)${END}`,
  // Private keys, keystores and Terraform state.
  String.raw`.*\.(?:pem|key|p12|pfx|asc|gpg|keystore|jks|tfvars|tfstate)${END}`,
  String.raw`${NOT_SOURCE}.*\.env${END}`,
  `${NOT_SOURCE}credentials${END}`, // .aws/credentials, gcloud, etc.
  String.raw`(?:.*[-_.])?(?:secrets?|credentials?)\.(?:json|ya?ml|toml|env)${END}`,
  // GCP service account keys
  String.raw`(?:.*[-_.])?service[-_]?account.*\.json${END}`,
].map((pattern) => new RegExp(`^${pattern}`, "i"));

function isSecretBasename(base: string): boolean {
  // Editor lock and autosave names: `.#name`, `#name#` and `~$name`.
  const name = base.replace(/^(?:\.?#|~\$)/, "");
  return SECRET_BASENAME_PATTERNS.some((pattern) => pattern.test(name));
}

/**
 * Protected directories. Matched as **exact path** OR **prefix where the next
 * char is a separator** - never raw substring. Listed without trailing slash;
 * the comparator handles separators.
 */
const PROTECTED_DIRS = [
  "/.ssh",
  "/.gnupg",
  "/.aws",
  "/.azure",
  "/.kube",
  "/.docker",
  "/.codex",
  "/.config/gh",
  "/.config/git",
  "/.config/gcloud",
  "/.config/op", // 1Password CLI
  "/.git", // git internals - refusing avoids tools mutating refs/objects
  "/.terraform.d",
  "/.mozilla/firefox",
  "/.config/mozilla/firefox",
  "/library/keychains",
  "/library/cookies",
  "/library/application support/firefox/profiles",
  // Windows user profile equivalents (post drive-strip + lowercase). Roaming
  // profiles can live outside AppData, so the Microsoft ones match anywhere.
  "/microsoft/credentials",
  "/microsoft/protect",
  "/appdata/roaming/gcloud",
  "/appdata/roaming/github cli",
  "/appdata/roaming/mozilla/firefox/profiles",
];

// Anything dropped into these per-user directories runs at the next login.
const AUTOSTART_DIRS = [
  "/library/launchagents",
  "/.config/autostart",
  "/.config/systemd/user",
  "/.local/share/systemd/user",
  "/start menu/programs/startup",
];

const SYSTEM_DIRS = [
  "/etc",
  "/private/etc",
  "/proc",
  "/sys",
  "/var/db",
  "/var/root",
  "/private/var/db",
  "/private/var/root",
  "/dev",
];

const WRITE_DENY_PREFIXES = [
  "/etc/",
  "/var/db/",
  "/var/root/",
  "/system/", // case-folded from /System/
  "/library/keychains/",
  "/library/launchagents/",
  "/library/launchdaemons/",
  "/private/etc/",
  "/private/var/db/",
  "/usr/bin/",
  "/usr/sbin/",
  "/usr/local/bin/",
  "/bin/",
  "/sbin/",
  "/boot/",
  // Windows (post drive-strip + lowercase). Note: these block writes to the
  // system drive's Windows / Program Files. Drives are stripped, so any
  // /windows/... etc. matches regardless of drive letter.
  "/windows/",
  "/program files/",
  "/program files (x86)/",
  "/programdata/",
];

export type SafetyResult = { ok: true } | { ok: false; reason: string };

function basename(p: string): string {
  const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return i >= 0 ? p.slice(i + 1) : p;
}

/**
 * Normalized readings of a path, all of which have to pass. `//a/b/c` names a
 * network share on Windows but `/a/b/c` on Unix, and a relative path may climb
 * to the root, so `../../etc` is read as `/etc` too.
 */
function comparisonForms(path: string): string[] {
  const slashed = path
    .replace(/\\/g, "/")
    .replace(/^\/\/[?.]\/(?:unc\/)?/i, "//")
    .replace(/^\/\/([a-z]:\/)/i, "$1")
    .replace(/^[a-z]:/i, "");
  const withoutShare = slashed.replace(/^\/\/[^/]+\/[^/]+(?=\/|$)/, "");
  const forms = new Set<string>();
  for (const reading of [slashed, withoutShare]) {
    const form = normalizeSegments(reading);
    forms.add(form);
    forms.add(form.replace(/^(?:\/\.\.)+(?=\/|$)/, "") || "/");
  }
  return [...forms];
}

function normalizeSegments(path: string): string {
  const segments: string[] = [];
  for (const raw of path.split("/")) {
    const segment = raw.split(":")[0].trimEnd();
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (segments.length && segments[segments.length - 1] !== "..")
        segments.pop();
      else if (!path.startsWith("/")) segments.push(segment);
    } else {
      const clean = segment.replace(/[. ]+$/, "");
      if (clean) segments.push(clean.toLowerCase());
    }
  }
  return `/${segments.join("/")}`;
}

function isUnderProtected(cmp: string, dir: string): boolean {
  // Protected dirs (`/.ssh`, `/.config/gh`, …) live under the user's home or
  // somewhere else in the tree - they are NOT root-anchored. Match the dir as
  // a path-segment substring: append `/` to both sides so we don't match
  // false positives like `/.sshx` against `/.ssh`.
  //
  //   "/users/me/.ssh/config" + "/" → contains "/.ssh/" ✓
  //   "/users/me/.ssh"        + "/" → contains "/.ssh/" ✓
  //   "/users/me/.sshx/file"  + "/" → does not contain "/.ssh/" ✓
  return `${cmp}/`.includes(`${dir}/`);
}

function describeProtected(dir: string): string {
  // "/.ssh" -> ".ssh", "/.config/gh" -> ".config/gh"
  return dir.replace(/^\//, "");
}

export function checkReadable(path: string): SafetyResult {
  if (typeof path !== "string" || path.length === 0) {
    return { ok: false, reason: "Refused: empty path." };
  }
  // Reject NUL and control bytes in paths - these are never legitimate and
  // are a classic truncation/injection vector.
  if (/[\x00-\x1f]/.test(path)) {
    return { ok: false, reason: "Refused: path contains control bytes." };
  }

  const forms = comparisonForms(path);
  for (const base of [path, ...forms].map(basename)) {
    if (isSecretBasename(base)) {
      return {
        ok: false,
        reason: `Refused: "${base}" matches a sensitive-file pattern.`,
      };
    }
  }

  for (const dir of SYSTEM_DIRS) {
    if (forms.some((cmp) => `${cmp}/`.startsWith(`${dir}/`))) {
      return {
        ok: false,
        reason: `Refused: path is inside a protected directory (${describeProtected(dir)}).`,
      };
    }
  }
  for (const dir of PROTECTED_DIRS) {
    if (forms.some((cmp) => isUnderProtected(cmp, dir))) {
      return {
        ok: false,
        reason: `Refused: path is inside a protected directory (${describeProtected(dir)}).`,
      };
    }
  }

  return { ok: true };
}

export function checkWritable(path: string): SafetyResult {
  // Writes inherit all read restrictions, plus system-directory blocks.
  const r = checkReadable(path);
  if (!r.ok) return r;

  const forms = comparisonForms(path);
  for (const prefix of WRITE_DENY_PREFIXES) {
    if (forms.some((cmp) => `${cmp}/`.startsWith(prefix))) {
      return {
        ok: false,
        reason: `Refused: writes under "${prefix.replace(/\/$/, "")}" are not allowed.`,
      };
    }
  }
  for (const dir of AUTOSTART_DIRS) {
    if (forms.some((cmp) => isUnderProtected(cmp, dir))) {
      return {
        ok: false,
        reason: `Refused: writes under "${describeProtected(dir)}" are not allowed.`,
      };
    }
  }
  return { ok: true };
}

// Rust reports `io::Error` text, whose message is localized on Windows but
// whose code is not: 2 and 3 are missing paths, 20 is ENOTDIR on Unix.
function isMissingPathError(error: unknown): boolean {
  return /\bENOENT\b|\bENOTDIR\b|no such file or directory|\(os error (?:2|3|20)\)/i.test(
    String(error),
  );
}

function unresolvedPath(error: unknown): { ok: false; reason: string } {
  return {
    ok: false,
    reason: `Refused: path could not be resolved safely (${String(error)}).`,
  };
}

type CanonicalResult =
  | { ok: true; canonical: string }
  | { ok: false; reason: string };

/**
 * Resolves the deepest part of a path that exists and appends the rest, so a
 * missing file below a symlink is still judged by where it would really be.
 */
async function resolveThroughAncestor(
  path: string,
  canonicalize: (p: string) => Promise<string>,
): Promise<CanonicalResult> {
  let ancestor = path;
  let suffix = "";
  while (ancestor) {
    try {
      const resolved = await canonicalize(ancestor);
      return {
        ok: true,
        canonical: suffix
          ? resolved.replace(/[\\/]$/, "") + suffix
          : resolved,
      };
    } catch (error) {
      if (!isMissingPathError(error)) return unresolvedPath(error);
      if (
        /^(?:[a-z]:)?[\\/]$/i.test(ancestor) ||
        /^[/\\]{2}[^/\\]+[/\\][^/\\]+[/\\]?$/i.test(ancestor)
      )
        break;
      ancestor = ancestor.replace(/[\\/]+$/, "");
      const separator = Math.max(
        ancestor.lastIndexOf("/"),
        ancestor.lastIndexOf("\\"),
      );
      if (separator < 0) {
        // `C:name` is relative to another drive's directory, not to this one.
        if (ancestor === "." || /^[a-z]:/i.test(ancestor)) break;
        suffix = `/${ancestor}${suffix}`;
        ancestor = ".";
        continue;
      }
      suffix = ancestor.slice(separator) + suffix;
      const parent = ancestor.slice(0, separator);
      ancestor =
        !parent || /^[a-z]:$/i.test(parent)
          ? ancestor.slice(0, separator + 1)
          : parent;
    }
  }
  return unresolvedPath("no existing parent directory");
}

/**
 * Two-phase safety check that also defends against symlink traversal: first
 * checks the literal path, then resolves it via the native FS and re-checks
 * the result. A symlink at `./innocent.txt` pointing into `~/.ssh/id_rsa` is
 * caught on the second pass. For a missing path, the deepest existing parent
 * is resolved instead, and the read itself then reports the missing file.
 *
 * The returned path can still be swapped before it is used. Reads close that
 * gap natively: `excludeSecrets` makes Rust check the file it really opened.
 */
export async function checkReadableCanonical(
  path: string,
  canonicalize: (p: string) => Promise<string>,
): Promise<CanonicalResult> {
  const initial = checkReadable(path);
  if (!initial.ok) return initial;
  const resolved = await resolveThroughAncestor(path, canonicalize);
  if (!resolved.ok) return resolved;
  // Always recheck - even when canonicalize returns the same string, the
  // checks themselves can have OS-specific gaps (NTFS streams, trailing
  // dot/space) that warrant a second pass against the comparison form.
  const recheck = checkReadable(resolved.canonical);
  return recheck.ok ? resolved : recheck;
}

export async function checkWritableCanonical(
  path: string,
  canonicalize: (p: string) => Promise<string>,
): Promise<CanonicalResult> {
  const initial = checkWritable(path);
  if (!initial.ok) return initial;
  const resolved = await resolveThroughAncestor(path, canonicalize);
  if (!resolved.ok) return resolved;
  const recheck = checkWritable(resolved.canonical);
  return recheck.ok ? resolved : recheck;
}

export function stripTerminalControls(text: string): string {
  return text.replace(
    /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/g,
    "",
  );
}

export function sanitizeManagedPrompt(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\x1b\[(?:200|201)~/g, "")
    .replace(
      /[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/gi,
      "",
    );
}

// Shells delete an unescaped backslash-newline pair and run the joined line.
function joinContinuedLines(command: string): string[] {
  const joined: string[] = [];
  let pending = "";
  for (const line of command.split("\n")) {
    const backslashes = line.length - line.replace(/\\+$/, "").length;
    if (backslashes % 2) {
      pending += line.slice(0, -1);
    } else {
      joined.push(pending + line);
      pending = "";
    }
  }
  if (pending) joined.push(pending);
  return joined;
}

export function checkTerminalPaste(command: string): SafetyResult {
  if (command.includes("\r")) {
    return {
      ok: false,
      reason: "Refused: command contains a carriage return.",
    };
  }
  const lines = command.split("\n");
  if (command.includes("\\\n")) lines.push(...joinContinuedLines(command));
  for (const line of lines) {
    const safe = line.replace(/\t/g, " ");
    if (stripTerminalControls(safe) !== safe)
      return {
        ok: false,
        reason: "Refused: command contains control characters.",
      };
    if (!safe.trim()) continue;
    const result = checkShellCommand(safe);
    if (!result.ok) return result;
  }
  return command.trim()
    ? { ok: true }
    : { ok: false, reason: "Refused: empty command." };
}

// `~`, `~user`, `$HOME`, `${HOME}` and expansions such as `${HOME:-/}`.
const HOME_TARGET =
  /^(?:~[\w.-]*(?=\/|$)|\$HOME(?=[/*]|$)|\$\{HOME\b[^}]*(?:\}|$))/;

/** Drops `.` and resolves `..`, which cannot climb above the start. */
function normalizeTarget(path: string): string[] {
  const segments: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "..") segments.pop();
    else if (segment && segment !== ".") segments.push(segment);
  }
  return segments;
}

const matchesEverything = (segments: string[]) =>
  segments.every((segment) => /^[*?.]+$/.test(segment));

/**
 * Lightweight heuristic for blocking obviously destructive shell commands
 * even after the user has approved them. The approval UI shows the command
 * verbatim, so the user is the primary gate; this just catches a couple of
 * patterns that almost certainly indicate the model went off the rails.
 */
function destructiveRmTarget(raw: string): "root" | "home" | null {
  // The shell removes quotes and escapes, also inside the command name.
  const command = raw.replace(/['"\\]/g, "");
  // `--rm` flags of other tools are not an rm invocation.
  for (const { 0: match, index } of command.matchAll(/(?:^|[^\w-])rm\s/g)) {
    const args = command.slice(index + match.length).split(/[;&|()`<>]/, 1)[0];
    let recursive = false;
    let force = false;
    let flagsEnded = false;
    const targets: string[] = [];
    for (const token of args.split(/\s+/)) {
      if (!token) continue;
      if (flagsEnded || !token.startsWith("-") || token === "-") {
        targets.push(token);
      } else if (token === "--") {
        flagsEnded = true;
      } else if (token.startsWith("--")) {
        // GNU rm accepts unambiguous abbreviations such as `--rec`.
        recursive ||= "--recursive".startsWith(token);
        force ||= "--force".startsWith(token);
      } else {
        recursive ||= /r/i.test(token);
        force ||= token.includes("f");
      }
    }
    if (!recursive) continue;
    for (const target of targets) {
      if (target.startsWith("/")) {
        if (matchesEverything(normalizeTarget(target))) return "root";
        continue;
      }
      const home = HOME_TARGET.exec(target);
      if (!home) continue;
      const rest = normalizeTarget(target.slice(home[0].length));
      if (force || matchesEverything(rest)) return "home";
    }
  }
  return null;
}

export function checkShellCommand(cmd: string): SafetyResult {
  const c = cmd.trim();
  if (c.length === 0) {
    return { ok: false, reason: "Refused: empty command." };
  }
  // Block C0 controls. CR/LF would let a second statement smuggle past the
  // approval UI, which shows the command as one logical line.
  if (/[\x00-\x1f\x7f]/.test(cmd)) {
    return {
      ok: false,
      reason:
        "Refused: command contains control characters (including CR/LF). Commands must be single-line.",
    };
  }
  // Block Unicode bidi-override and invisible directional marks. These let an
  // attacker craft a command whose visual order (in the approval UI's <pre>
  // block) differs from its logical execution order - a Trojan Source attack.
  // Legitimate shell commands do not need RTL overrides.
  if (/[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/.test(c)) {
    return {
      ok: false,
      reason:
        "Refused: command contains Unicode bidirectional override characters.",
    };
  }
  const wiped = destructiveRmTarget(c);
  if (wiped) {
    return {
      ok: false,
      reason:
        wiped === "root"
          ? "Refused: command attempts to recursively delete the filesystem root."
          : "Refused: command attempts to recursively delete the home directory.",
    };
  }
  if (/--no-preserve-root/.test(c)) {
    return { ok: false, reason: "Refused: --no-preserve-root is not allowed." };
  }
  // dd to a raw disk device
  if (/\bdd\b[^|]*\bof=\/dev\/(disk|sd|nvme|hd)/i.test(c)) {
    return {
      ok: false,
      reason: "Refused: dd to a block device is not allowed.",
    };
  }
  // mkfs / fdisk / diskutil eraseDisk / parted
  if (
    /\b(mkfs(\.[a-z0-9]+)?|fdisk|parted)\b/.test(c) ||
    /\bdiskutil\s+erase/i.test(c)
  ) {
    return {
      ok: false,
      reason: "Refused: disk-formatting commands are not allowed.",
    };
  }
  // Fork bomb
  if (/:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;/.test(c)) {
    return { ok: false, reason: "Refused: fork-bomb pattern detected." };
  }
  // Pipe-to-shell from network. The user already approves the command, but
  // this combo is overwhelmingly malicious-payload-shaped and worth flagging.
  if (/\b(curl|wget)\b[^|;&]*\|\s*(ba|z|k|d|fi|c)?sh\b/.test(c)) {
    return {
      ok: false,
      reason:
        "Refused: piping a network download directly into a shell is blocked. Download first, inspect, then run.",
    };
  }
  return { ok: true };
}
