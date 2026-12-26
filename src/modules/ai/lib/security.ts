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
 *    copies and variants (`.ssh-backup`, `.aws-work`) and other cases (`.SSH`).
 *  - The caller is expected to additionally validate the *canonical* path
 *    (post symlink resolution) via `native.canonicalize` + a second
 *    `checkReadable` pass, since a symlink at an "innocent" path can point
 *    into a protected directory.
 */

import { IS_WINDOWS } from "@/lib/platform";

// Everything down to `isProfileDir` is mirrored in
// src-tauri/src/modules/fs/secret_path.rs. Add shared cases to
// secret_path_cases.json, which the tests on both sides run.

// A name only ends where no further letter follows, so `.env1`, `.env+bak` and
// `.env (1)` stay secret while `.environment` does not match.
const END = "(?![a-z])";
const START = "(?:^|[^a-z])";

const BACKUP_WORDS =
  "backups?|bak|bkp|old|orig|original|copy|saved?|prev|previous|te?mp|archive|swp|tar|t?gz|zip";
const ENVIRONMENT_WORDS =
  "production|prod|development|dev|staging|stage|local";
// Also attached without a separator, as in `.envbackup` or `id_rsakey`.
const GLUED_WORDS = `(?:${BACKUP_WORDS}|${ENVIRONMENT_WORDS}|keys?|priv|private|pub|public|secrets?|creds?|tokens?|file|final)*`;
const DATA_FORMATS =
  "json|ya?ml|toml|env|txt|ini|cfg|conf|csv|xml|properties|bak|backup|bkp|old|orig|sql|dump";
const BACKUP_SUFFIX = new RegExp(
  `^(?:[^a-z]+(?:${BACKUP_WORDS})(?![a-z]))*[^a-z]*$`,
);

// Secret under any name around them, even with a source file extension.
const SECRET_NAMES = [
  String.raw`\.(?:env|envrc|git-credentials|vault-token|npmrc|netrc|pgpass|pypirc)${GLUED_WORDS}${END}`,
  // Private keys, keystores, password databases and Terraform state.
  String.raw`\.(?:pem|key|p12|pfx|asc|gpg|keystore|jks|ppk|kdbx|tfvars|tfstate)${GLUED_WORDS}${END}`,
  // key4.db and logins.json hold Firefox passwords.
  String.raw`(?:key4\.db|logins\.json)${END}`,
  `${START}_netrc${END}`,
  // Also `myid_rsa`, but not words that end in "id", as in `valid_rsa`.
  `${START}(?!(?:valid|invalid|solid|hybrid|rapid|android|uuid|guid|grid|openid|fluid|rigid|liquid|void|paid|said|avoid|mid|kid|bid|did|lid|rid|aid)_)[a-z]*id_(?:rsa|dsa|ecdsa|ed25519)${GLUED_WORDS}${END}`,
  String.raw`^\.secrets?${END}`,
].map((pattern) => new RegExp(pattern));

const SECRET_DATA_NAME = /(?:secret|credential)s?(?![a-z])/;
const SECRET_FOLDER = /(?:^|[^a-z])secrets?(?![a-z])/;
const CONFIG_EXTENSION = /^\.(?:json|ya?ml|toml)$/;
const DATA_EXTENSION = new RegExp(String.raw`\.(?:${DATA_FORMATS})${END}`, "g");
const SERVICE_ACCOUNT = new RegExp(
  `service[^a-z]*accounts?${GLUED_WORDS}${END}`,
);
// What tools that deal with secrets are called, as in `secret-scanning.yml`.
const TOOLING_WORDS =
  /^(?:scanning|scanner|lint|linter|policy|rules?|patterns?|schema|store)$/;

// Ordinary words, which also name source files such as `credentials.ts`.
const GENERIC_NAMES = [
  `${START}(?:known_hosts|authorized_keys|htpasswd)${END}`,
  `_netrc${END}`,
  String.raw`(?:credentials|\.secrets?)${END}`,
].map((pattern) => new RegExp(pattern));

const SOURCE_FILE =
  /\.(?:[cm]?[jt]sx?|rs|py|go|java|kt|rb|php|cs|swift|cc?|cpp|hh?|hpp|vue|svelte|css|scss)$/;
// `credentials.bak.ts` is a copy of a secret, not code.
const COPY_EXTENSION = new RegExp(
  String.raw`\.(?:${BACKUP_WORDS}|${DATA_FORMATS})${GLUED_WORDS}${END}`,
);
// Files that make a directory called `credentials` a package or its docs.
const PROJECT_FILE =
  /\.(?:mdx?|rst)$|^(?:package|tsconfig)\.json$|^cargo\.toml$|^go\.mod$/;

/** What follows the first match, or nothing if there is none. */
function textAfter(name: string, pattern: RegExp): string | undefined {
  const match = pattern.exec(name);
  return match ? name.slice(match.index + match[0].length) : undefined;
}

function namesTooling(text: string): boolean {
  const words = text.split(/[^a-z]+/).filter(Boolean);
  return words.length > 0 && words.every((word) => TOOLING_WORDS.test(word));
}

function isSecretName(name: string): boolean {
  if (SECRET_NAMES.some((pattern) => pattern.test(name))) return true;
  // GCP service account keys, such as `serviceAccountKey.json`.
  const account = textAfter(name, SERVICE_ACCOUNT);
  if (account !== undefined && account.search(DATA_EXTENSION) >= 0) return true;
  const rest = textAfter(name, SECRET_DATA_NAME) ?? "";
  return Array.from(rest.matchAll(DATA_EXTENSION)).some(
    ({ 0: extension, index }) =>
      !CONFIG_EXTENSION.test(extension) || !namesTooling(rest.slice(0, index)),
  );
}

/** Also a folder such as `prod-secrets`. */
function isGenericName(name: string, isFolder: boolean): boolean {
  return (
    GENERIC_NAMES.some((pattern) => pattern.test(name)) ||
    (isFolder && SECRET_FOLDER.test(name))
  );
}

/** The first segment that names a secret, as in `.env/settings`. */
function findSecretSegment(segments: string[]): string | undefined {
  const leaf = segments[segments.length - 1] ?? "";
  const isCode = SOURCE_FILE.test(leaf) && !COPY_EXTENSION.test(leaf);
  const inProject = isCode || PROJECT_FILE.test(leaf);
  return segments.find((name, index) => {
    const isFolder = index < segments.length - 1;
    return (
      isSecretName(name) ||
      (!(isFolder ? inProject : isCode) && isGenericName(name, isFolder))
    );
  });
}

// Protected wherever they appear, together with variants such as `.ssh-work`.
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
const PROFILE_ROOTS = [
  "users",
  "documents and settings",
  "profile",
  "profiles",
  "roaming",
].flatMap((name) => [name, `${name}$`]);
PROFILE_ROOTS.push("home$");
const MACHINE_ROOTS = ["windows", "programdata"];
const APP_DATA = ["appdata", "application data"];

type IsCopy = (suffix: string, segment: string, isParent: boolean) => boolean;

const isBackup: IsCopy = (suffix) =>
  !/^[a-z]/.test(suffix) && BACKUP_SUFFIX.test(suffix);

// Folders of other tools, whose names start like a protected directory.
const OTHER_TOOLS =
  /^(?:\.git-blame-ignore-revs|\.git-hooks|\.azure-pipelines|\.aws-sam|\.docker-compose(?![a-z])[\s\S]*|gh-dash|git-cola)$/;

// Parents such as `library` are ordinary words, unlike `.ssh`.
const isVariant: IsCopy = (suffix, segment, isParent) =>
  isParent && !segment.startsWith(".")
    ? isBackup(suffix, segment, isParent)
    : !/^[a-z]/.test(suffix) && !OTHER_TOOLS.test(segment);

function matchesAt(
  segments: string[],
  start: number,
  dir: string,
  isCopy?: IsCopy,
): boolean {
  return dir.split("/").every((name, offset, names) => {
    const segment = segments[start + offset];
    if (!segment?.startsWith(name)) return false;
    const suffix = segment.slice(name.length);
    const isParent = offset < names.length - 1;
    return !suffix || isCopy?.(suffix, segment, isParent) === true;
  });
}

function containsDir(
  segments: string[],
  dir: string,
  isCopy?: IsCopy,
): boolean {
  return segments.some((_, index) => matchesAt(segments, index, dir, isCopy));
}

/**
 * Whether a segment is one of the names, or with `copies` also a backup such as
 * `Windows.old`. `Windows11` is another name, so a separator has to follow.
 */
function isAnchor(segment: string, names: string[], copies: boolean): boolean {
  return names.some((name) => {
    if (!segment.startsWith(name)) return false;
    const suffix = segment.slice(name.length);
    return (
      !suffix ||
      (copies && !/^[a-z\d]/.test(suffix) && BACKUP_SUFFIX.test(suffix))
    );
  });
}

/** Where application data can start in a path below a Windows profile. */
function profileDataStarts(path: string[], copies: boolean): number[] {
  const root = path[0] ?? "";
  const machine = isAnchor(root, MACHINE_ROOTS, copies);
  const starts: number[] = [];
  path.forEach((segment, index) => {
    if (isAnchor(segment, APP_DATA, copies))
      starts.push(index + 1, index + 2, index + 3);
    if (index > 0 && machine) starts.push(index);
  });
  if (isAnchor(root, PROFILE_ROOTS, copies)) {
    starts.push(2);
    if (path[2] === "roaming" || path[2] === "local") starts.push(3);
  }
  return starts;
}

function isProfileDir(paths: string[][], dir: string, copies = false): boolean {
  return paths.some((path) =>
    profileDataStarts(path, copies).some((start) =>
      matchesAt(path, start, dir, copies ? isBackup : undefined),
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
};

/**
 * On Unix a backslash belongs to the name, unless the path is spelled like a
 * Windows one.
 */
function usesBackslashes(path: string): boolean {
  return IS_WINDOWS || /^(?:[a-z]:[\\/]|\\\\|\.\.?\\)/i.test(path);
}

/**
 * `//a/b/c` names a network share on Windows but `/a/b/c` on Unix. A relative
 * path may climb to the root, so `../../etc` is read as `/etc` too.
 */
function readPath(path: string): PathReadings {
  const folded = foldCase(path);
  const slashed = (
    usesBackslashes(folded) ? folded.replace(/\\/g, "/") : folded
  )
    .replace(/^\/\/[?.]\/(?:unc\/)?/, "//")
    .replace(/^\/\/([a-z]:\/)/, "$1")
    .replace(/^[a-z]:/, "");
  const share = /^\/\/[^/]+(\/[^/]+)(\/[\s\S]*)?$/.exec(slashed);
  const readings: PathReadings = { roots: [], profiles: [] };
  for (const windowsNames of [false, true]) {
    // Both readings are the same without such names.
    if (windowsNames && !/:|[. ](?:\/|$)/.test(slashed)) break;
    const roots = readSegments(slashed, windowsNames);
    if (share) {
      const inner = share[2] ?? "";
      roots.push(...readSegments(inner, windowsNames));
      readings.profiles.push(...readSegments(share[1] + inner, windowsNames));
    }
    readings.roots.push(...roots);
    readings.profiles.push(...roots);
  }
  return readings;
}

/**
 * Whether a segment leads to the parent directory. Windows ignores stream
 * names, and dots and spaces after `.. `. `...` is no parent anywhere.
 */
function isParentSegment(segment: string, windowsNames: boolean): boolean {
  if (!windowsNames) return segment === "..";
  return /^\.\.(?: [ .]*)?$/.test(segment.split(":", 1)[0]);
}

/** Drops the stream name, trailing dots and trailing spaces like Windows. */
function windowsName(segment: string): string {
  const name = segment.split(":", 1)[0];
  let end = name.length;
  while (end > 0 && (name[end - 1] === "." || name[end - 1] === " ")) end--;
  return name.slice(0, end);
}

/** WSL mounts drives as `/mnt/c`. */
function isDriveMount(segments: string[]): boolean {
  return segments[0] === "mnt" && /^[a-z]$/.test(segments[1] ?? "");
}

/**
 * The segments of a path from the root, and those below a WSL drive mount. A
 * `..` cannot climb out of a drive on Windows, but it can on Linux.
 */
function readSegments(path: string, windowsNames: boolean): string[][] {
  const segments: string[] = [];
  let drive: string[] | undefined;
  for (const raw of path.split("/")) {
    if (isParentSegment(raw, windowsNames)) {
      segments.pop();
      drive?.pop();
      continue;
    }
    const name = windowsNames ? windowsName(raw) : raw === "." ? "" : raw;
    if (!name) continue;
    segments.push(name);
    if (drive) drive.push(name);
    else if (segments.length === 2 && isDriveMount(segments)) drive = [];
  }
  const readings = [segments];
  if (drive) {
    readings.push(drive);
    // Having climbed out of the mount, the path can end up in another one.
    if (segments.length - 2 !== drive.length && isDriveMount(segments))
      readings.push(segments.slice(2));
  }
  return readings;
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

  const { roots, profiles } = readPath(path);
  for (const segments of roots) {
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
      roots.some((segments) => containsDir(segments, dir, isVariant)),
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
  const backslashes = usesBackslashes(path);
  const trailing = backslashes ? /[\\/]$/ : /\/$/;
  let ancestor = path;
  let suffix = "";
  while (ancestor) {
    try {
      const resolved = await canonicalize(ancestor);
      return {
        ok: true,
        canonical: suffix ? resolved.replace(trailing, "") + suffix : resolved,
      };
    } catch (error) {
      if (!isMissingPathError(error)) return unresolvedPath(error);
      if (
        /^(?:[a-z]:)?[\\/]$/i.test(ancestor) ||
        /^[/\\]{2}[^/\\]+[/\\][^/\\]+[/\\]?$/i.test(ancestor)
      )
        break;
      while (trailing.test(ancestor)) ancestor = ancestor.slice(0, -1);
      const separator = Math.max(
        ancestor.lastIndexOf("/"),
        backslashes ? ancestor.lastIndexOf("\\") : -1,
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

const DRIVE_MOUNT = /^\/mnt\/[a-zA-Z](?=\/|$)/;
const WINDOWS_ROOT = /^(?:[a-z]:|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i;

/**
 * Removes `.` and parent segments from a composed path, without climbing above
 * a drive or share. Other names stay as they are spelled.
 */
function collapseDots(path: string, windowsNames: boolean): string {
  const root =
    WINDOWS_ROOT.exec(path)?.[0] ??
    (windowsNames ? DRIVE_MOUNT.exec(path)?.[0] : undefined) ??
    "";
  const separator = usesBackslashes(path) ? /[\\/]/ : "/";
  const segments: string[] = [];
  let changed = false;
  for (const segment of path.slice(root.length).split(separator)) {
    const parent = isParentSegment(segment, windowsNames);
    if (parent) segments.pop();
    else if (segment && segment !== ".") segments.push(segment);
    changed ||= parent || segment === ".";
  }
  return changed ? `${root}/${segments.join("/")}` : path;
}

/** On Unix, `a\..\b` is one name, but it is too ambiguous to pass on. */
function hidesParentSegment(path: string): boolean {
  if (usesBackslashes(path)) return false;
  return path.split("/").some((name) => {
    const parts = name.split("\\");
    return parts.length > 1 && parts.some((part) => isParentSegment(part, true));
  });
}

/**
 * Resolves until no parent segment is left. Dropping one can put a link that
 * was never resolved back on the path, as in `missing/../link/file`.
 */
async function settlePath(
  path: string,
  windowsNames: boolean,
  canonicalize: (p: string) => Promise<string>,
): Promise<CanonicalResult> {
  let current = path;
  for (let attempt = 0; attempt < 4; attempt++) {
    const next = collapseDots(current, windowsNames);
    if (next === current) {
      if (hidesParentSegment(current)) break;
      return { ok: true, canonical: current };
    }
    const resolved = await resolveThroughAncestor(next, canonicalize);
    if (!resolved.ok) return resolved;
    current = resolved.canonical;
  }
  return unresolvedPath("parent segments remain");
}

/**
 * Checks where a path leads by the rules for names on Unix and on Windows, and
 * returns the spelling that belongs to the file system it is on.
 */
async function resolveChecked(
  path: string,
  canonicalize: (p: string) => Promise<string>,
  check: (path: string) => SafetyResult,
): Promise<CanonicalResult> {
  const initial = check(path);
  if (!initial.ok) return initial;
  // Parent segments are only dropped after the links before them are resolved.
  const resolved = await resolveThroughAncestor(path, canonicalize);
  if (!resolved.ok) return resolved;
  const start = resolved.canonical;
  const literal = await settlePath(start, false, canonicalize);
  if (!literal.ok) return literal;
  const windows = await settlePath(start, true, canonicalize);
  if (!windows.ok) return windows;
  // Always recheck - even when canonicalize returns the same string, the
  // checks themselves can have OS-specific gaps (NTFS streams, trailing
  // dot/space) that warrant a second pass against the comparison form.
  for (const { canonical } of [literal, windows]) {
    const recheck = check(canonical);
    if (!recheck.ok) return recheck;
  }
  return IS_WINDOWS || WINDOWS_ROOT.test(start) || DRIVE_MOUNT.test(start)
    ? windows
    : literal;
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
export function checkReadableCanonical(
  path: string,
  canonicalize: (p: string) => Promise<string>,
): Promise<CanonicalResult> {
  return resolveChecked(path, canonicalize, checkReadable);
}

export function checkWritableCanonical(
  path: string,
  canonicalize: (p: string) => Promise<string>,
): Promise<CanonicalResult> {
  return resolveChecked(path, canonicalize, checkWritable);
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
