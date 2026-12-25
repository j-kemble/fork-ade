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
 *  - Comparison surface is case-folded *only for matching*.
 *  - Windows drive prefix (e.g. `C:`) is stripped from the comparison form so
 *    Unix-style root prefix checks behave consistently on both platforms.
 *  - Every segment is checked, not just the last one, so `.env/settings` is
 *    refused like `.env`. Protected directories match whole segments, their
 *    backup copies (`.ssh-backup`) and case-variants (`.SSH`).
 *  - The caller is expected to additionally validate the *canonical* path
 *    (post symlink resolution) via `native.canonicalize` + a second
 *    `checkReadable` pass, since a symlink at an "innocent" path can point
 *    into a protected directory.
 */

// Everything down to `isProfileDir` is mirrored in
// src-tauri/src/modules/fs/secret_path.rs. Add shared cases to
// secret_path_cases.json, which the tests on both sides run.

// A name only ends where no further letter follows, so `.env1`, `.env+bak` and
// `.env (1)` stay secret while `.environment` does not match.
const END = "(?![a-z])";
const START = "(?:^|[^a-z])";

// Secret under any name around them, even with a source file extension.
const SECRET_NAMES = [
  String.raw`\.(?:env|envrc|git-credentials|vault-token|npmrc|netrc|pgpass|pypirc)${END}`,
  // Private keys, keystores and Terraform state.
  String.raw`\.(?:pem|key|p12|pfx|asc|gpg|keystore|jks|tfvars|tfstate)${END}`,
  // key4.db and logins.json hold Firefox passwords.
  String.raw`${START}(?:_netrc|key4\.db|logins\.json|id_(?:rsa|dsa|ecdsa|ed25519))${END}`,
].map((pattern) => new RegExp(pattern));

const BACKUP_WORDS =
  "backups?|bak|bkp|old|orig|original|copy|saved?|prev|previous|te?mp|archive|swp|tar|t?gz|zip";
const ENVIRONMENT_WORDS =
  "production|prod|development|dev|staging|stage|local";
const BACKUP_SUFFIX = new RegExp(
  `^(?:[^a-z]+(?:${BACKUP_WORDS})(?![a-z]))*[^a-z]*$`,
);

// Ordinary words, which also name source files such as `credentials.ts`.
const GENERIC_NAMES = [
  `${START}(?:known_hosts|authorized_keys|htpasswd)${END}`,
  String.raw`(?:credentials|\.secrets?)${END}`,
  String.raw`(?:secret|credential)s?(?:[^a-z]+(?:${BACKUP_WORDS}|${ENVIRONMENT_WORDS})(?![a-z]))*[^a-z]*\.(?:json|ya?ml|toml|env|txt|ini|cfg|conf|csv|xml|properties)${END}`,
].map((pattern) => new RegExp(pattern));

const SOURCE_FILE =
  /\.(?:[cm]?[jt]sx?|rs|py|go|java|kt|rb|php|cs|swift|cc?|cpp|hh?|hpp|vue|svelte|css|scss)$/;
// Files that make a directory called `credentials` a package or its docs.
const PROJECT_FILE =
  /\.(?:mdx?|rst)$|^(?:package|tsconfig)\.json$|^cargo\.toml$|^go\.mod$/;

function isSecretName(name: string): boolean {
  if (SECRET_NAMES.some((pattern) => pattern.test(name))) return true;
  // GCP service account keys.
  const account = /service[-_]?account/.exec(name);
  return (
    account !== null && /\.json(?![a-z])/.test(name.slice(account.index))
  );
}

/** The first segment that names a secret, as in `.env/settings`. */
function findSecretSegment(segments: string[]): string | undefined {
  const leaf = segments[segments.length - 1] ?? "";
  const inProject = SOURCE_FILE.test(leaf) || PROJECT_FILE.test(leaf);
  return segments.find(
    (name, index) =>
      isSecretName(name) ||
      (GENERIC_NAMES.some((pattern) => pattern.test(name)) &&
        !SOURCE_FILE.test(name) &&
        !(inProject && index < segments.length - 1)),
  );
}

// Protected wherever they appear, together with copies such as `.ssh-backup`.
const PROTECTED_DIRS = [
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
  ".config/op", // 1Password CLI
  ".git", // git internals - refusing avoids tools mutating refs/objects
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
const PROFILE_DIRS = [
  "microsoft/credentials",
  "microsoft/protect",
  "microsoft/vault",
  "github cli",
  "mozilla/firefox/profiles",
];

// Parents of per-user directories. Roaming profiles are often redirected to
// another drive or share, such as `D:\Profiles\me`.
const PROFILE_ROOTS =
  /^(?:users|documents and settings|profiles?|roaming)\$?$|^home\$$/;

function matchesAt(
  segments: string[],
  start: number,
  dir: string,
  copies = false,
): boolean {
  return dir.split("/").every((name, offset) => {
    const segment = segments[start + offset];
    if (!segment?.startsWith(name)) return false;
    const suffix = segment.slice(name.length);
    return (
      !suffix ||
      (copies && !/^[a-z]/.test(suffix) && BACKUP_SUFFIX.test(suffix))
    );
  });
}

function containsDir(segments: string[], dir: string, copies = false): boolean {
  return segments.some((_, index) => matchesAt(segments, index, dir, copies));
}

/** Where application data can start in a path below a Windows profile. */
function profileDataStarts(path: string[]): number[] {
  // WSL mounts drives as `/mnt/c`.
  const offset = path[0] === "mnt" && path[1]?.length === 1 ? 2 : 0;
  const root = path[offset] ?? "";
  const starts: number[] = [];
  path.forEach((segment, index) => {
    if (segment === "appdata" || segment === "application data")
      starts.push(index + 1, index + 2, index + 3);
    if (index > offset && (root === "windows" || root === "programdata"))
      starts.push(index);
  });
  if (PROFILE_ROOTS.test(root)) {
    starts.push(offset + 2);
    if (/^(?:roaming|local)$/.test(path[offset + 2] ?? ""))
      starts.push(offset + 3);
  }
  return starts;
}

function isProfileDir(paths: string[][], dir: string, copies = false): boolean {
  return paths.some((path) =>
    profileDataStarts(path).some((start) =>
      matchesAt(path, start, dir, copies),
    ),
  );
}

// Anything dropped into these per-user directories runs at the next login.
const AUTOSTART_DIRS = [
  "library/launchagents",
  ".config/autostart",
  ".config/systemd/user",
  ".local/share/systemd/user",
];
const PROFILE_AUTOSTART_DIRS = [
  "start menu/programs/startup",
  "microsoft/windows/start menu/programs/startup",
];

const SYSTEM_DIRS = [
  "etc",
  "private/etc",
  "proc",
  "sys",
  "var/db",
  "var/root",
  "private/var/db",
  "private/var/root",
  "dev",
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

// Case-insensitive filesystems also fold letters such as the long s, which
// `toLowerCase` alone keeps.
function foldCase(text: string): string {
  return text.toUpperCase().toLowerCase();
}

type PathReadings = {
  /** Readings that all have to pass, starting at the root. */
  roots: string[][];
  /** Readings that may start with a profile, such as `//server/profiles$`. */
  profiles: string[][];
  /** The segments as written, without the Windows rules for names. */
  literal: string[];
};

/**
 * `//a/b/c` names a network share on Windows but `/a/b/c` on Unix. A relative
 * path may climb to the root, so `../../etc` is read as `/etc` too.
 */
function readPath(path: string): PathReadings {
  const slashed = foldCase(path)
    .replace(/\\/g, "/")
    .replace(/^\/\/[?.]\/(?:unc\/)?/, "//")
    .replace(/^\/\/([a-z]:\/)/, "$1")
    .replace(/^[a-z]:/, "");
  const full = toSegments(slashed, true);
  const share = /^\/\/[^/]+(\/[^/]+)(\/[\s\S]*)?$/.exec(slashed);
  const roots = share ? [full, toSegments(share[2] ?? "", true)] : [full];
  return {
    roots,
    profiles: share
      ? [...roots, toSegments(share[1] + (share[2] ?? ""), true)]
      : roots,
    literal: toSegments(slashed, false),
  };
}

function toSegments(path: string, windowsNames: boolean): string[] {
  const segments: string[] = [];
  for (const raw of path.split("/")) {
    // Windows ignores stream names, trailing dots and trailing spaces.
    const segment = windowsNames ? raw.split(":")[0].trimEnd() : raw;
    if (segment === "..") {
      segments.pop();
      continue;
    }
    const name = windowsNames
      ? segment.replace(/[. ]+$/, "")
      : segment === "."
        ? ""
        : segment;
    if (name) segments.push(name);
  }
  return segments;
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

  const { roots, profiles, literal } = readPath(path);
  for (const segments of [literal, ...roots]) {
    const secret = findSecretSegment(segments);
    if (secret !== undefined) {
      return {
        ok: false,
        reason: `Refused: "${secret}" matches a sensitive-file pattern.`,
      };
    }
  }

  const dir =
    SYSTEM_DIRS.find((dir) =>
      roots.some((segments) => matchesAt(segments, 0, dir)),
    ) ??
    PROTECTED_DIRS.find((dir) =>
      roots.some((segments) => containsDir(segments, dir, true)),
    ) ??
    PROFILE_DIRS.find((dir) => isProfileDir(profiles, dir, true));
  return dir === undefined
    ? { ok: true }
    : {
        ok: false,
        reason: `Refused: path is inside a protected directory (${dir}).`,
      };
}

export function checkWritable(path: string): SafetyResult {
  // Writes inherit all read restrictions, plus system-directory blocks.
  const r = checkReadable(path);
  if (!r.ok) return r;

  const { roots, profiles } = readPath(path);
  const denied =
    WRITE_DENY_PREFIXES.find((prefix) =>
      roots.some((segments) => `/${segments.join("/")}/`.startsWith(prefix)),
    )?.replace(/\/$/, "") ??
    AUTOSTART_DIRS.find((dir) =>
      roots.some((segments) => containsDir(segments, dir)),
    ) ??
    PROFILE_AUTOSTART_DIRS.find((dir) => isProfileDir(profiles, dir));
  return denied === undefined
    ? { ok: true }
    : {
        ok: false,
        reason: `Refused: writes under "${denied}" are not allowed.`,
      };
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
 * Removes `.` and `..` from a composed path. A backslash only separates names
 * below a drive or share, on Unix it belongs to the name.
 */
function collapseDots(path: string): string {
  const root = /^(?:[a-z]:|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.exec(path)?.[0] ?? "";
  const segments: string[] = [];
  let changed = false;
  for (const segment of path.slice(root.length).split(root ? /[\\/]/ : "/")) {
    if (segment === "..") segments.pop();
    else if (segment && segment !== ".") segments.push(segment);
    changed ||= segment === "." || segment === "..";
  }
  return changed ? `${root}/${segments.join("/")}` : path;
}

/**
 * Resolves until no `..` is left. Dropping one can put a link that was never
 * resolved back on the path, as in `missing/../link/file`.
 */
async function resolveCanonical(
  path: string,
  canonicalize: (p: string) => Promise<string>,
): Promise<CanonicalResult> {
  let next = path;
  for (let attempt = 0; attempt < 4; attempt++) {
    const resolved = await resolveThroughAncestor(next, canonicalize);
    if (!resolved.ok) return resolved;
    next = collapseDots(resolved.canonical);
    if (next !== resolved.canonical) continue;
    if (next.split(/[\\/]/).includes("..")) break;
    return resolved;
  }
  return unresolvedPath("parent segments remain");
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
  const resolved = await resolveCanonical(path, canonicalize);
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
  const resolved = await resolveCanonical(path, canonicalize);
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

/**
 * Length of a leading `~`, `~user`, `$HOME`, `${HOME}` or an expansion such as
 * `${HOME:-${HOME}}`, whose braces may nest. 0 for any other target.
 */
function homePrefixLength(target: string): number {
  const plain = /^(?:~[\w.-]*(?=\/|$)|\$HOME(?=[/*]|$))/.exec(target);
  if (plain) return plain[0].length;
  if (!/^\$\{HOME\b/.test(target)) return 0;
  let depth = 0;
  for (let at = 1; at < target.length; at++) {
    if (target[at] === "{") depth++;
    else if (target[at] === "}" && --depth === 0) return at + 1;
  }
  return target.length;
}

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
  // `$IFS` expands to blanks, and `$9` after it ends the name with nothing.
  const command = raw
    .replace(/['"\\]/g, "")
    .replace(/(?:\$\{IFS\b[^}]*\}|\$IFS(?!\w))(?:\$\d)?/g, " ");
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
      const home = homePrefixLength(target);
      if (!home) continue;
      const rest = normalizeTarget(target.slice(home));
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
