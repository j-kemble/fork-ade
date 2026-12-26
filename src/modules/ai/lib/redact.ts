// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
// The quotes may be escaped, as in JSON inside a JSON string.
const JSON_KEY = /(\\{0,15}["'])([\w.:/-]{1,256})\1\s*(?::|=>)\s*/g;
const JSON_NUMBER = /-?\d[\w.+-]*/y;
const JSON_LITERAL_START = /(?:-?\d|(?:true|false|null)(?=[\s,}\]]|$))/iy;
const SECRET_HEADER = /\b(x-api-key|x-goog-api-key)\s*:\s*[^\s,;]+/gi;
const AUTH_HEADER =
  /\b(Authorization[ \t]*:[ \t]*(?:Basic|Bearer)[ \t]+)[A-Za-z0-9._~+/-]+=*/gi;
const URL_USERINFO = /([a-z][a-z\d+.-]{0,31}):\/\/([^\s/?#"'<>`\\]+)@/gi;
const ENV_NAME = /\w+(?:[-.]\w+)*/g;
const BEFORE_ASSIGN = /[^\S\r\n]*[:=]/y;
// `https://api.key:443/x` or `connect api.key:443` is a host and port, not
// a secret assignment.
const HOST_PORT = /:\d{1,5}(?=$|[/?#\s,;)\\\]}"'])/y;

// Names are matched as `_word_word_`, see `nameForms`. Pagination and model
// tokens are harmless, but only if nothing else is in the name.
const PAGINATION_NAME =
  /^_(?:(?:next|prev|previous|page|pagination|cursor|continuation|bos|eos|pad|unk|stop)_?)+token_$/;
const CREDENTIAL_SCOPE = /access|auth|refresh|session/i;
// These parts look like credentials too: counters and references.
const BENIGN_NAME = new RegExp(
  [
    "token_?(?:counts?|counter|limits?|usage|budget|types?|length|size|index|ttl|expiry|expiration|expires(?:_?(?:in|at))?)_$",
    "^_(?:(?!access|auth|refresh|session)[a-z\\d]+_)*token_?(?:url|uri|endpoint|name)_$",
    "secret_?(?:key_?)?ref_$",
    "secretar(?:y|ies|ial|iat)_",
    "password_?less_",
  ].join("|"),
);
const LIKELY_NAME = /key|token|secret|pass|pwd|cookie|session/i;
const STRONG_WORDS =
  "api_?key|access_?key|private_?key|secret_?key|passw(?:or)?d|secret";
const SECRET_ENV_NAME = new RegExp(`${STRONG_WORDS}|token_|_pass_$`);
// JSON has many more keys that only mention a credential, so the word has to
// come last there.
const NAME_ENDING = "_(?:(?:value|old|new|prod|dev|backup|bak|\\d+)_)*$";
const SECRET_JSON_NAME = new RegExp(
  `(?:${STRONG_WORDS}|passw(?:or)?d\\d+|token|_pass)${NAME_ENDING}`,
);
// `SIGNING_KEY_ID` and public or verification keys are no secrets.
const SECRET_KEY_NAME = new RegExp(
  `_(?:encryption|signing|master)_?key${NAME_ENDING}`,
);
const PUBLIC_KEY_NAME = /_(?:pub|public|verif(?:y|ying|ier|ication))_/;
// Often a flag or a counter, so small numbers and booleans do not count.
const WEAK_ENV_NAME = /^_pass_$/;
const WEAK_JSON_NAME = /_(?:pass|cookie|session)_$|^_session_id_$/;
// In lowercase these are ordinary words and fields.
const WEAK_ENV_NAMES = new Set(["SESSION_ID", "COOKIE"]);

// The rules above always apply. The ones below cover more names, so their
// exemptions can never expose what the first ones redact.
const BENIGN_WORDS = new RegExp(
  [
    "secret(?:e[ds]?|ing|ions?|ory|ive(?:ly)?)",
    "token(?:iz(?:e[drs]?|ing|ation)|ism|istic)",
    "(?:by|com|encom|over|under|sur|tres|out|re|low|high|band|all|multi|sub|pre|post)pass",
    "(?:ob|pos|dispos|prepos|repos)session",
    "old_?pwd",
  ]
    .map((word) => `_${word}(?=_)`)
    .join("|"),
  "g",
);
const BROAD_SECRET_NAME = new RegExp(
  [
    "secret",
    "passw(?:or)?d",
    "token(?!s_)",
    "pwd(?:_|\\d+[a-z\\d]*_)",
    "[a-z\\d]pass(?:_|\\d+[a-z\\d]*_)",
    "[a-z\\d]_pass_|_pass_[a-z\\d]",
    "_pass\\d+[a-z\\d]*_",
    "pass(?:phrase|code|key|value|val|hash)\\d*_",
  ].join("|"),
);
const STRONG_KEY_NAME =
  /_(?:api|access|private|secret|encryption|signing|master)_?key\d*_/;
const KEY_BENIGN_SUFFIX =
  /key_?(?:ids?|refs?|path|file|dir|name|types?|alg|algo|algorithm|size|length|bits|format|fingerprint|version|usage|status|state|counts?|url|uri|endpoint|arn|alias|label|prefix|ttl|expiry|expiration|expires(?:_?(?:in|at))?)_$/;
const COMPOUND_SECRET_KEY =
  /_(?:api|access|private|secret|encryption|decryption|signing|master|deploy|ssh|auth|session|cookie|client|service|app|webhook|hmac|jwt|aes|rsa|tls|ssl|gpg|pgp|pass|stripe|openai|anthropic|google|aws|gcp|azure|github|gitlab)key\d*_/;
const HARMLESS_KEY_PREFIX =
  /_(?:primary|foreign|unique|composite|surrogate|natural|candidate|sort|partition|shard|routing|lookup|index|range|row|col|column|join|group|grouping|cache|react|item|entry|record|field|query|search|order|cursor|i18n|locale|translation|storage|hot|shortcut|modifier|arrow|function|enter|escape|return|space|shift|ctrl|control|meta|tab|pressed|dead)_key\d*(?=_)/g;
const SEPARATED_KEY = /[a-z\d]_key\d*_/;
const SESSION_COOKIE_HINT = /cookie|session(?!s_)/;
const SESSION_COOKIE_BENIGN =
  /(?:session_?(?:counts?|limits?|timeout|ttl|duration|expiry|expiration|expires(?:_?(?:in|at))?|path|file|dir|name|title|types?|mode|status|state|driver|store|url|uri|endpoint)|cookie_?(?:counts?|limits?|max_?age|ttl|expiry|expiration|expires(?:_?(?:in|at))?|path|domain|same_?site|secure|http_?only|name|types?|policy|consent|banner))_$/;
const UPPER_ENV_NAME = /^[^a-z]*[A-Z][^a-z]*$/;
const DOTTED_PATH = /\.path$/i;
const BROAD_PUBLIC_KEY_NAME = /_pub_?key\d*_/;
// Holds either several tokens or how many there are.
const PLURAL_NAME = /(?:access|auth|refresh|session)_?tokens_$/;
const PWD_PATH =
  /^(?:\/|~(?:$|[/\\])|[A-Za-z]:[/\\]|\\\\[^\\\s]+\\|\.\.?(?:$|[/\\]))/;
const CREDENTIAL_PIECE = /[^\s,;]+/g;
const PIECE_PREFIX = /^[A-Za-z_][\w.:-]{0,31}=(?=[^=\s])/;
const RELATIVE_PATH = /^[a-z\d._-]+(?:\/[a-z\d._-]+)+$/;
const PLAIN_URL = /^[a-z][a-z\d+.-]{0,15}:\/\/[^\s@]+$/i;
const TIMESTAMP =
  /^\d{4}-?\d{2}-?\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?$/i;
const COUNT = String.raw`\d{1,5}(?:[.,/:]\d{1,5})?(?:%|ms|s)?`;
const WEAK_VALUE = new RegExp(
  String.raw`^(?:[+-]?${COUNT}|true|false|yes|no|null|none)?[,;.)\]}]*$`,
  "i",
);
// The rest of a test summary, as in `pass: 5 fail: 2` or `5/10, 98% done`.
const SUMMARY_WORD =
  "(?:pass(?:ed)?|fail(?:ed|ures?)?|errors?|warnings?|skip(?:ped)?|todo|pending|cancelled|total|done)";
const SUMMARY_VALUE = new RegExp(
  String.raw`^${COUNT}(?:[,;]?[ \t]+(?:${SUMMARY_WORD}:[ \t]*${COUNT}|${COUNT}[ \t]+${SUMMARY_WORD}))+[,;.)\]}]*$`,
  "i",
);
const FLAG_VALUE = /^(?:true|false|null|undefined)[,;)\]}]*$/i;

// `::` is a path separator, `=>` only assigns when a quoted value follows.
const ASSIGN =
  /[^\S\r\n]*(?::=|={1,3}(?!>)|:(?!:)|=>(?=[^\S\r\n]*\\*["']))[^\S\r\n]*/y;
// An apostrophe followed by more text is part of the value, a closing one is
// not.
const INLINE_VALUE =
  /[;&|]*[^\s"';|&](?:[^\s"';|&]|'(?=[^\s"';|&,)\]}]))*/y;
const QUERY_PARAMETER = /&[\w.%[\]-]+=[^\s&]/y;

const KEY_LABEL = String.raw`\s+(?:[A-Z\d]{1,16}\s+){0,4}PRIVATE\s+KEY(?:\s+BLOCK)?-----`;
const KEY_BEGIN = new RegExp(`-----BEGIN${KEY_LABEL}`, "gi");
const KEY_END = new RegExp(`-----END${KEY_LABEL}`, "gi");
// Keys also show up inside JSON strings, where line breaks and slashes are
// escaped, and in quoted or indented text.
const KEY_BREAK = /(?:\s|\\+[nr]|[>|])*/y;
const KEY_HEADER =
  /(?:Proc-Type|DEK-Info|Version|Comment|Hash|Charset|MessageID):[^\r\n\\"]*/iy;
// Includes base64url, but stops before the dashes of the next marker.
const KEY_DATA = /=?(?:[A-Za-z\d+/_]|-(?!----)|\\\/)+={0,2}/y;
const KEY_LINE_END = /[ \t]*(?:$|[\r\n"'`]|\\+[nr]|\.\.\.|\u2026)/y;

const PATTERNS: Array<{ kind: string; re: RegExp; replacement?: string }> = [
  {
    kind: "provider-key",
    re: /\b(?:npm_[A-Za-z0-9]{36}|hf_[A-Za-z0-9]{34}|(?:xai-|gsk_|csk-|glpat-)[A-Za-z0-9_-]{20,})(?![A-Za-z0-9_-])/g,
  },
  { kind: "openai-key", re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g },
  { kind: "anthropic-key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { kind: "aws-access-key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: "github-token", re: /\bgh[opsur]_[A-Za-z0-9]{36,}\b/g },
  { kind: "github-pat", re: /\bgithub_pat_[A-Za-z0-9_]{40,}\b/g },
  { kind: "google-api-key", re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: "slack-token", re: /\bxox[bpsare]-[A-Za-z0-9-]{10,}\b/g },
  {
    kind: "stripe-key",
    re: /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{24,}\b/g,
  },
  {
    kind: "jwt",
    re: /(^|[^\w-])(?=[\w-]+\.[\w-]{8,}\.[\w-]{8,}\b)([\w-]*?)\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}\b/g,
    replacement: "$1$2<REDACTED:jwt>",
  },
  { kind: "bearer", re: /\bBearer[ \t]+[A-Za-z0-9._~+/-]{20,}=*/gi },
];

function matchEnd(re: RegExp, text: string, from: number): number {
  re.lastIndex = from;
  return re.test(text) ? re.lastIndex : -1;
}

// Tells base64 from prose. `line` is where the chunk starts and `start` where
// the text after the BEGIN marker does.
function looksLikeArmor(
  text: string,
  start: number,
  line: number,
  end: number,
): boolean {
  const length = end - line;
  const chunk = text.slice(line, end);
  // A separator such as `---`, or the name in `SOME_NAME=value`.
  if (!/[A-Za-z\d]/.test(chunk) || /[:=([]/.test(text[end] ?? "")) return false;
  if (chunk.endsWith("=") && /\S/.test(text[end] ?? "") && line !== start)
    return matchEnd(KEY_LINE_END, text, end) >= 0;
  // How PKCS and OpenSSH keys begin.
  if (/^(?:MII|b3BlbnNz)/.test(chunk)) return true;
  if (length < 40 && /[-_]/.test(chunk) && line !== start) {
    // Short names such as `ERR_NOT_FOUND` or `exit-code` use the same letters.
    return (
      matchEnd(KEY_LINE_END, text, end) >= 0 ||
      (length >= 16 && /[a-z]/.test(chunk) && /[A-Z]/.test(chunk) && /\d/.test(chunk))
    );
  }
  if (length >= 40 || line === start) return true;
  if (matchEnd(KEY_LINE_END, text, end) >= 0) return true;
  // Text on the marker's own line is more likely to be the key.
  const sameLine = !/[\r\n\\]/.test(text.slice(start, Math.min(line, start + 8)));
  return length >= (sameLine ? 8 : 16) && /[A-Z\d+/]/.test(chunk);
}

// Without an end marker, only lines that look like armor belong to the key.
function truncatedKeyEnd(text: string, start: number): number {
  let end = start;
  for (;;) {
    const line = matchEnd(KEY_BREAK, text, end);
    let next = matchEnd(KEY_HEADER, text, line);
    if (next < 0) {
      next = matchEnd(KEY_DATA, text, line);
      if (next < 0 || !looksLikeArmor(text, start, line, next)) return end;
    }
    end = next;
  }
}

// A lazy regex rescans to the end of the text for every unterminated header.
// Every scan here only moves forward, so the total work stays linear.
function redactPrivateKeys(text: string): string {
  const begins = Array.from(text.matchAll(KEY_BEGIN));
  if (!begins.length) return text;
  const ends = Array.from(text.matchAll(KEY_END));
  const chunks: string[] = [];
  let cursor = 0;
  let endIndex = 0;
  for (const [index, begin] of begins.entries()) {
    // A marker inside a header line was already removed with that line.
    if (begin.index < cursor) continue;
    const body = begin.index + begin[0].length;
    const nextBegin = begins[index + 1]?.index ?? text.length;
    while (endIndex < ends.length && ends[endIndex].index < body) endIndex++;
    const end = ends[endIndex];
    chunks.push(text.slice(cursor, begin.index), "<REDACTED:private-key>");
    cursor =
      end && end.index < nextBegin
        ? end.index + end[0].length
        : truncatedKeyEnd(text, body);
  }
  return chunks.join("") + text.slice(cursor);
}

/** Whether only indentation and `export` come before the position. */
function startsLine(text: string, index: number): boolean {
  const skipBlanks = (from: number) => {
    let at = from;
    while (at > 0 && (text[at - 1] === " " || text[at - 1] === "\t")) at--;
    return at;
  };
  let at = skipBlanks(index);
  if (at < index && text.startsWith("export", at - 6)) at = skipBlanks(at - 6);
  return at === 0 || text[at - 1] === "\n" || text[at - 1] === "\r";
}

/** `dbPassword` as `_db_password_`, and without the split as `_dbpassword_`. */
function nameForms(name: string): [string, string] {
  const split = name
    .replace(/[a-z\d](?=[A-Z])/g, "$&_")
    .replace(/[A-Z](?=[A-Z][a-z])/g, "$&_");
  const form = (text: string) =>
    `_${text.toLowerCase()}_`.replace(/[^a-z\d]+/g, "_");
  return [form(split), form(name)];
}

/** A hint only suggests a credential, so the value has to look like one. */
type Strength = "strong" | "weak" | "plural" | "hint";

/** Also `page.next_token`, but not `auth.next_token`. */
function isPagination(name: string, words: string): boolean {
  if (PAGINATION_NAME.test(words)) return true;
  const leaf = /[.:/]([^.:/]+)$/.exec(name);
  return (
    leaf !== null &&
    PAGINATION_NAME.test(nameForms(leaf[1])[0]) &&
    !CREDENTIAL_SCOPE.test(name.slice(0, leaf.index))
  );
}

function classifyCore(
  name: string,
  strong: RegExp,
  weak: RegExp,
): Strength | null {
  if (!LIKELY_NAME.test(name)) return null;
  const [words, compact] = nameForms(name);
  if (isPagination(name, words)) return null;
  const rest = words.replace(BENIGN_NAME, "_");
  if (weak.test(rest)) return "weak";
  if (PLURAL_NAME.test(rest)) return "plural";
  // `pAssWord` only reads as a word without the splits.
  return strong.test(rest) ||
    (rest === words && strong.test(compact)) ||
    (SECRET_KEY_NAME.test(rest) && !PUBLIC_KEY_NAME.test(rest))
    ? "strong"
    : null;
}

function classifyCoreAssignment(name: string): Strength | null {
  if (WEAK_ENV_NAMES.has(name)) return "weak";
  // `app.secret.path` is as harmless as in JSON, `app.SECRET_PATH` is not.
  const leaf = name.slice(name.lastIndexOf(".") + 1);
  const strength = classifyCore(leaf, SECRET_ENV_NAME, WEAK_ENV_NAME);
  return strength || leaf === name
    ? strength
    : classifyCore(name, SECRET_JSON_NAME, WEAK_ENV_NAME);
}

function classifyKey(
  name: string,
  words: string,
  compact: string,
  isJson: boolean,
): Strength | null {
  if (
    PUBLIC_KEY_NAME.test(words) ||
    BROAD_PUBLIC_KEY_NAME.test(words) ||
    KEY_BENIGN_SUFFIX.test(words)
  )
    return null;
  if (
    STRONG_KEY_NAME.test(words) ||
    STRONG_KEY_NAME.test(compact)
  )
    return "strong";
  const hasCompound =
    COMPOUND_SECRET_KEY.test(words) || COMPOUND_SECRET_KEY.test(compact);
  const hasSeparated =
    !hasCompound && SEPARATED_KEY.test(words.replace(HARMLESS_KEY_PREFIX, ""));
  if (!hasCompound && !hasSeparated) return null;
  if (!isJson && UPPER_ENV_NAME.test(name)) return "strong";
  return "hint";
}

function classifyBroad(name: string, isJson: boolean): Strength | null {
  if (!LIKELY_NAME.test(name) || DOTTED_PATH.test(name)) return null;
  const [words, compact] = nameForms(name);
  if (isPagination(name, words)) return null;
  const strip = (form: string) =>
    form.replace(BENIGN_NAME, "_").replace(BENIGN_WORDS, "");
  const rest = strip(words);
  const compactRest = rest === words ? strip(compact) : "";
  if (isJson && /token_?ids?_$/.test(rest)) return "hint";
  if (BROAD_SECRET_NAME.test(rest) || BROAD_SECRET_NAME.test(compactRest))
    return "strong";
  const key = classifyKey(name, rest, compactRest, isJson);
  if (key) return key;
  return (SESSION_COOKIE_HINT.test(rest) ||
    SESSION_COOKIE_HINT.test(compactRest)) &&
    !SESSION_COOKIE_BENIGN.test(rest)
    ? "hint"
    : null;
}

function classifyName(name: string, isJson: boolean): Strength | null {
  const core = isJson
    ? classifyCore(name, SECRET_JSON_NAME, WEAK_JSON_NAME)
    : classifyCoreAssignment(name);
  return core ?? classifyBroad(name, isJson);
}

type ClassifyKey = (key: string) => Strength | null;

/** The same keys tend to repeat in JSON. */
function cachedKeyClassifier(): ClassifyKey {
  const known = new Map<string, Strength | null>();
  return (key) => {
    let strength = known.get(key);
    if (strength === undefined) {
      strength = classifyName(key, true);
      if (known.size < 4096) known.set(key, strength);
    }
    return strength;
  };
}

/** `PWD` usually holds the current directory. */
function isPwdPath(name: string, value: string): boolean {
  const leaf = name.slice(
    Math.max(
      name.lastIndexOf("."),
      name.lastIndexOf("/"),
      name.lastIndexOf(":"),
    ) + 1,
  );
  return /^pwd$/i.test(leaf) && PWD_PATH.test(value);
}

function isPathLike(piece: string): boolean {
  if (PWD_PATH.test(piece) || RELATIVE_PATH.test(piece)) return true;
  return (
    /[/\\]/.test(piece) &&
    /\.[a-z]{1,6}$/i.test(piece) &&
    !/[+=?&#]/.test(piece)
  );
}

function looksLikeCredential(value: string): boolean {
  let pieceCount = 0;
  let longPiece = false;
  for (const { 0: raw } of value.matchAll(CREDENTIAL_PIECE)) {
    pieceCount++;
    const piece = raw.replace(PIECE_PREFIX, "");
    if (
      /[()]/.test(piece) ||
      isPathLike(piece) ||
      PLAIN_URL.test(piece) ||
      TIMESTAMP.test(piece)
    )
      continue;
    if (
      /^\d{8,}$/.test(piece) ||
      (piece.length >= 8 && /[A-Za-z]/.test(piece) && /\d/.test(piece))
    )
      return true;
    if (piece.length >= 20) longPiece = true;
  }
  return pieceCount === 1 && longPiece;
}

// Left by `redactJson` where the value held a credential.
const REDACTED_LEAF = /["'[,:{]<REDACTED>|\ufdd0\d+\ufdd1/;

const LINE_TEXT = /[^\r\n]*/y;
const HORIZONTAL_SPACE = /[ \t]*/y;
const SHELL_COMMAND =
  /(?:npm|pnpm|yarn|bun|npx|node|python[23]?|bash|sh|zsh|fish|make|cargo|git|docker|kubectl|echo|printf|ls|cat|\.\.?\/[^\s;&|]+)(?=[\s;&|]|$)/y;
const ASSIGNMENT_LINE =
  /(?:-[ \t]+)*(?:export[ \t]+)?(?:[\w.-]+[ \t]*(?:=|:(?=[ \t\r\n]|$))|\\{0,15}["'][\w.:/-]{1,256}\\{0,15}["'][ \t]*:)/y;
const TERMINAL_LINE =
  /(?:(?:[$%>#]|[^\s]+[$%#])[ \t]+|\d{2}:\d{2}\b|\d{4}-\d{2}-\d{2}[ T]|\[?(?:TRACE|DEBUG|INFO|WARN(?:ING)?|ERROR|FATAL|EXIT)(?=[\] :\t]))/iy;
const PROSE_LINE = /[^\s]+[ \t]+\S/y;

function nextLine(text: string, end: number): number {
  return end + (text.startsWith("\r\n", end) ? 2 : 1);
}

// Callers visit values in order. Cache lookahead that can extend past a value.
class Scanner {
  private readonly quotes = new Map<string, { end: number; closed: boolean }>();
  private line = { from: -1, end: -1 };
  private boundary = -1;

  constructor(readonly text: string) {}

  quote(quote: string, from: number): { end: number; closed: boolean } {
    const { text } = this;
    const cached = this.quotes.get(quote);
    if (cached && (cached.closed ? cached.end > from : cached.end >= from))
      return cached;
    const char = quote[quote.length - 1];
    let result = { end: text.length, closed: false };
    for (
      let at = text.indexOf(char, from);
      at >= 0;
      at = text.indexOf(char, at + 1)
    ) {
      const slashes = slashesBefore(text, at, from);
      const units = (slashes + 1) / quote.length;
      if (Number.isInteger(units) && units % 2) {
        result = { end: at + 1, closed: true };
        break;
      }
      const width = 2 ** quoteDepth(slashes);
      // Only punctuation or a line end shows that the string around it ended.
      if (
        char === '"' &&
        width < quote.length &&
        /^(?:[,}\]\r\n]|$)/.test(text.slice(at + 1, at + 2))
      ) {
        result = { end: at - width + 1, closed: false };
        break;
      }
    }
    this.quotes.set(quote, result);
    return result;
  }

  lineEnd(from: number): number {
    if (from < this.line.from || from > this.line.end)
      this.line = { from, end: matchEnd(LINE_TEXT, this.text, from) };
    return this.line.end;
  }

  outputBoundary(from: number): number {
    if (this.boundary >= from) return this.boundary;
    const { text } = this;
    let end = from;
    while (end < text.length) {
      const line = nextLine(text, end);
      const start = matchEnd(HORIZONTAL_SPACE, text, line);
      const command = matchEnd(SHELL_COMMAND, text, start);
      if (
        matchEnd(ASSIGNMENT_LINE, text, start) >= 0 ||
        matchEnd(TERMINAL_LINE, text, start) >= 0 ||
        (command >= 0 && /[ \t]/.test(text[command] ?? ""))
      )
        break;
      end = matchEnd(LINE_TEXT, text, start);
    }
    this.boundary = end;
    return end;
  }
}

/** The end of a value, and the quote to put around its replacement. */
type Value = { end: number; quote: string };

function truncatedValueEnd(
  scanner: Scanner,
  eol: number,
  limit: number,
  omitLastLine: boolean,
): number {
  const { text } = scanner;
  let end = Math.min(eol, limit);
  while (end < limit) {
    const line = nextLine(text, end);
    const lineEnd = scanner.lineEnd(line);
    const next = Math.min(lineEnd, limit);
    if (
      (omitLastLine && lineEnd >= limit) ||
      matchEnd(HORIZONTAL_SPACE, text, line) >= next ||
      (end > eol && matchEnd(PROSE_LINE, text, line) >= 0)
    )
      break;
    end = next;
  }
  return end;
}

function quotedValue(
  scanner: Scanner,
  start: number,
  quote: string,
): Value | null {
  const { text } = scanner;
  const body = start + quote.length;
  const { end, closed } = scanner.quote(quote, body);
  if (closed && end === body + quote.length) return null;
  const eol = scanner.lineEnd(body);
  if (closed && end <= eol) return { end, quote };

  const limit = end <= eol ? end : Math.min(end, scanner.outputBoundary(eol));
  const before = text[end - quote.length - 1] ?? "";
  const after = text[end] ?? "";
  const opensProseQuote = /[ \t]/.test(before) && /[\w"']/.test(after);
  // A clear closer can enclose lines that look like separate assignments.
  const clearCloser =
    /^(?:[\s;,)}\]&|#<]|$)/.test(after) ||
    (!/[\s=:([,{]/.test(before) && !/[\w"']/.test(after));
  if (closed && !opensProseQuote && (end === limit || clearCloser))
    return { end, quote };
  const truncated = truncatedValueEnd(scanner, eol, limit, closed && end === limit);
  return truncated > body ? { end: truncated, quote: "" } : null;
}

function openingQuote(text: string, start: number): string | undefined {
  return /^\\{0,15}["']/.exec(text.slice(start, start + 16))?.[0];
}

// A quote inside of n nested JSON strings has 2^n - 1 backslashes before it.
const MAX_QUOTE_DEPTH = 4;

/** Any further backslashes are content, as in `"C:\\\\"`. */
function quoteDepth(slashes: number): number {
  const units = slashes + 1;
  return Math.min(MAX_QUOTE_DEPTH, 31 - Math.clz32(units & -units));
}

function slashesBefore(text: string, index: number, from: number): number {
  let at = index;
  while (at > from && text[at - 1] === "\\") at--;
  return index - at;
}

/**
 * Finds the end of a string that was opened with the quote at the depth. It is
 * not closed if the text or an outer string ends first.
 */
function nestedStringEnd(
  text: string,
  from: number,
  quote: string,
  depth: number,
): { end: number; closed: boolean } {
  for (
    let at = text.indexOf(quote, from);
    at >= 0;
    at = text.indexOf(quote, at + 1)
  ) {
    const slashes = slashesBefore(text, at, from);
    const units = (slashes + 1) / 2 ** depth;
    if (!Number.isInteger(units))
      return { end: at - 2 ** quoteDepth(slashes) + 1, closed: false };
    if (units % 2) return { end: at + 1, closed: true };
  }
  return { end: text.length, closed: false };
}

/** Where the string around nested JSON ends, or else the text. */
function outerStringEnd(text: string, from: number, depth: number): number {
  if (!depth) return text.length;
  for (let at = text.indexOf('"', from); at >= 0; at = text.indexOf('"', at + 1)) {
    const slashes = slashesBefore(text, at, from);
    const level = quoteDepth(slashes);
    if (level < depth) return at - 2 ** level + 1;
  }
  return text.length;
}

/** Skips blanks, which are escaped line breaks and tabs in nested JSON. */
function skipBlanks(text: string, from: number, depth: number): number {
  let at = from;
  for (;;) {
    while (at < text.length && " \t\r\n".includes(text[at])) at++;
    if (!depth || text[at] !== "\\") return at;
    let next = at;
    while (text[next] === "\\") next++;
    if (next >= text.length || !"nrt".includes(text[next])) return at;
    at = next + 1;
  }
}

const BARE_KEY = /[\w$.-]{1,128}/y;
const BARE_VALUE = /\\*[^\r\n,"'[\]{}\\]*/y;

/**
 * Redacts every value in the array or object at `start`, and keeps its keys and
 * layout. The position only moves forward and open brackets are kept in a list,
 * so neither size nor nesting matters. What cannot be read is redacted up to
 * the end of the text or of the string around it.
 */
function redactStructure(
  text: string,
  start: number,
  keyQuote: string,
): { redacted: string; end: number } {
  const depth = quoteDepth(keyQuote.length - 1);
  const markerWith = (quote: string) => `${quote}<REDACTED>${quote}`;
  const bareMarker = markerWith(keyQuote.slice(-(2 ** depth)));
  const chunks: string[] = [];
  const closers: string[] = [];
  let copied = start;
  let at = start;
  // Objects start with a key, and every comma leads to the next one.
  let inValue = true;

  const replace = (from: number, to: number, replacement: string) => {
    chunks.push(text.slice(copied, from), replacement);
    copied = to;
  };
  const keepKey = (from: number, to: number) => {
    const key = text.slice(from, to);
    // The key can be text with secrets of its own, as in `{"TOKEN=a": 1}`.
    let redacted = redactShapes(key);
    if (/[:=]/.test(key))
      redacted = key.search(JSON_KEY) < 0 ? redactPlain(key) : bareMarker;
    if (redacted !== key) replace(from, to, redacted);
  };
  const giveUp = (end: number) => {
    if (end > at) replace(at, end, "<REDACTED>");
    return { redacted: chunks.join("") + text.slice(copied, end), end };
  };

  for (;;) {
    at = skipBlanks(text, at, depth);
    if (at >= text.length) return giveUp(at);
    const char = text[at];
    const inObject = closers[closers.length - 1] === "}";
    if (char === "{" || char === "[") {
      closers.push(char === "{" ? "}" : "]");
      inValue = char === "[";
      at++;
      continue;
    }
    if (char === "}" || char === "]") {
      if (closers.pop() !== char) return giveUp(outerStringEnd(text, at, depth));
      at++;
      if (!closers.length)
        return { redacted: chunks.join("") + text.slice(copied, at), end: at };
      inValue = true;
      continue;
    }
    if (char === ",") {
      inValue = !inObject;
      at++;
      continue;
    }
    const arrow = text.startsWith("=>", at);
    if (char === ":" || arrow) {
      inValue = true;
      at += arrow ? 2 : 1;
      continue;
    }

    let open = at;
    while (text[open] === "\\") open++;
    const quote = text[open];
    if (quote === '"' || quote === "'") {
      const level = quoteDepth(open - at);
      const from = open - 2 ** level + 1;
      if (quote === '"' && level < depth) return giveUp(from);
      const { end, closed } = nestedStringEnd(text, open + 1, quote, level);
      if (!closed) return giveUp(end);
      const next = skipBlanks(text, end, depth);
      const isKey =
        text.startsWith("=>", next) ||
        (inObject && !inValue && text[next] === ":");
      if (isKey) keepKey(from, end);
      else replace(at, end, markerWith(text.slice(from, open + 1)));
      at = end;
      continue;
    }

    if (inObject && !inValue) {
      const end = matchEnd(BARE_KEY, text, at);
      if (end >= 0 && text[skipBlanks(text, end, depth)] === ":") {
        keepKey(at, end);
        at = end;
        continue;
      }
    }
    let end = Math.max(at + 1, matchEnd(BARE_VALUE, text, at));
    while (end > at + 1 && (text[end - 1] === " " || text[end - 1] === "\t"))
      end--;
    replace(at, end, bareMarker);
    at = end;
  }
}

/** Counts digits only until the number is long enough to be a secret. */
function isLongNumber(text: string, start: number, end: number): boolean {
  let digits = 0;
  for (let at = start; at < end && digits < 6; at++)
    if (text[at] >= "0" && text[at] <= "9") digits++;
  return digits >= 6;
}

function numberValue(
  text: string,
  start: number,
  strength: Strength,
  keyQuote: string,
): Value | null {
  if (strength === "plural") return null;
  const end = matchEnd(JSON_NUMBER, text, start);
  if (end < 0) return null;
  if (strength === "weak" && !isLongNumber(text, start, end)) return null;
  return { end, quote: keyQuote };
}

// Stands for a redacted structure, whose punctuation the patterns for plain
// text would misread. Both are noncharacters; literal U+FDD0 is doubled once a
// structure is emitted so it cannot collide with a placeholder.
const PLACEHOLDER = /\ufdd0(?:\ufdd0|(\d{1,9})\ufdd1)/g;
const SENTINEL = /\ufdd0/g;

function expandStructures(text: string, structures: string[]): string {
  return structures.length
    ? text.replace(PLACEHOLDER, (match, index?: string) =>
        index === undefined ? "\ufdd0" : (structures[Number(index)] ?? match),
      )
    : text;
}

type Edit = { from: number; to: number; replacement: string };

function structureEdit(
  text: string,
  from: number,
  keyQuote: string,
  structures: string[],
): Edit {
  const { redacted, end } = redactStructure(text, from, keyQuote);
  const replacement = `\ufdd0${structures.push(redacted) - 1}\ufdd1`;
  return { from, to: end, replacement };
}

// Shows that a string really ended, as another key or item comes next.
const CLEAN_CLOSE =
  /\s*(?:[}\]]|$|,\s*(?:(\\{0,15}["'])[^"'\\\r\n]{0,256}\1\s*(?:[:,}\]]|=>)|[\w.-]{1,128}\s*[:=]))/y;

/** Whether the closing quote is more likely to open the next string. */
function opensNext(text: string, value: Value): boolean {
  return value.quote !== "" && /\w/.test(text[value.end] ?? "");
}

function closesCleanly(text: string, end: number): boolean {
  return matchEnd(CLEAN_CLOSE, text, end) >= 0;
}

/** Edits may overlap, everything that one of them covers is replaced. */
function applyEdits(
  text: string,
  edits: Edit[],
  escapeSentinels: boolean,
): string {
  edits.sort((a, b) => a.from - b.from || b.to - a.to);
  const chunks: string[] = [];
  let cursor = 0;
  const keep = (to: number) => {
    const kept = text.slice(cursor, to);
    chunks.push(
      escapeSentinels ? kept.replace(SENTINEL, "\ufdd0\ufdd0") : kept,
    );
  };
  for (const { from, to, replacement } of edits) {
    if (to <= cursor) continue;
    if (from >= cursor) keep(from);
    chunks.push(from >= cursor ? replacement : "<REDACTED>");
    cursor = to;
  }
  keep(text.length);
  return chunks.join("");
}

function isSecretLeaf(
  key: string,
  strength: Strength | null,
  value: string,
  quoted: boolean,
): boolean {
  if (quoted ? !value || isPwdPath(key, value) : FLAG_VALUE.test(value))
    return false;
  if (!strength || strength === "hint") return looksLikeCredential(value);
  if (quoted || matchEnd(JSON_NUMBER, value, 0) !== value.length) return true;
  return (
    strength === "strong" ||
    (strength === "weak" && isLongNumber(value, 0, value.length))
  );
}

// Unlike `redactStructure` this keeps harmless values, and it returns where it
// stopped, since what cannot be read may be unrelated.
function findSecretLeaves(
  scanner: Scanner,
  start: number,
  keyQuote: string,
  classify: ClassifyKey,
  structures: string[],
  edits: Edit[],
  sealed: Edit[],
): number {
  const { text } = scanner;
  const depth = quoteDepth(keyQuote.length - 1);
  const closers: string[] = [];
  let at = start;
  let key = "";
  // Whether a value or a key may come next.
  let expected = true;

  const checkLeaf = (from: number, body: number, to: number, quote: string) => {
    const quoted = body > from;
    const value = text.slice(body, to - quote.length);
    if (isSecretLeaf(key, classify(key), value, quoted)) {
      const mark = quoted ? quote : keyQuote;
      const edit = { from, to, replacement: `${mark}<REDACTED>${mark}` };
      edits.push(edit);
      if (quote && closesCleanly(text, to)) sealed.push(edit);
    }
  };

  // In malformed text a leaf can end with a name whose value comes after it, as
  // in `["a,token:"b"`. The patterns that run later still have to see the name.
  const hidesName = (from: number, to: number) => {
    const next = skipBlanks(text, to, depth);
    return (
      !/^(?:[,:\]}]|=>|$)/.test(text.slice(next, next + 2)) &&
      /[:=]/.test(text.slice(from, to))
    );
  };

  for (;;) {
    const previous = at;
    at = skipBlanks(text, at, depth);
    if (at >= text.length) return at;
    const char = text[at];
    if (char === "}" || char === "]") {
      if (closers.pop() !== char) return at;
      at++;
      if (!closers.length) return at;
      expected = false;
      continue;
    }
    const arrow = text.startsWith("=>", at);
    if (char === "," || char === ":" || arrow) {
      if (char === ",") key = "";
      expected = true;
      at += arrow ? 2 : 1;
      continue;
    }
    if (!expected) return at;
    if (char === "{" || char === "[") {
      const strength = classify(key);
      if (strength && strength !== "hint") {
        const edit = structureEdit(text, at, keyQuote, structures);
        edits.push(edit);
        sealed.push(edit);
        at = edit.to;
        expected = false;
      } else {
        closers.push(char === "{" ? "}" : "]");
        at++;
      }
      key = "";
      continue;
    }

    const inObject = closers[closers.length - 1] === "}";
    let open = at;
    while (text[open] === "\\") open++;
    if (text[open] === '"' || text[open] === "'") {
      const level = quoteDepth(open - at);
      if (text[open] === '"' && level < depth) return at;
      const from = open - 2 ** level + 1;
      const quote = text.slice(from, open + 1);
      const { end, closed } = scanner.quote(quote, open + 1);
      const next = skipBlanks(text, end, depth);
      if (
        closed &&
        (text.startsWith("=>", next) || (inObject && !key && text[next] === ":"))
      ) {
        key = text.slice(open + 1, end - quote.length);
        at = end;
        continue;
      }
      if (!closed || end !== open + 1 + quote.length) {
        const value = quotedValue(scanner, from, quote);
        if (!value || (value.quote && hidesName(open + 1, end))) return open + 1;
        checkLeaf(from, open + 1, value.end, value.quote);
        if (!value.quote) return value.end;
      }
      at = end;
      expected = false;
      continue;
    }

    if (inObject && !key) {
      const end = matchEnd(BARE_KEY, text, at);
      if (end >= 0 && text[skipBlanks(text, end, depth)] === ":") {
        key = text.slice(at, end);
        at = end;
        continue;
      }
    }
    let end = Math.max(at + 1, matchEnd(BARE_VALUE, text, at));
    while (end > at + 1 && /[ \t]/.test(text[end - 1])) end--;
    // Several words on a new line are more likely to be other output.
    if (
      hidesName(at, end) ||
      (/[\r\n]/.test(text.slice(previous, at)) &&
        /[ \t]/.test(text.slice(at, end)))
    )
      return at;
    checkLeaf(at, at, end, "");
    at = end;
    expected = false;
  }
}

type Walk = { scanner: Scanner; end: number; sealed: Edit[]; next: number };

/** Whether a redacted structure or cleanly closed string covers the position. */
function isSealed(walk: Walk, at: number): boolean {
  const { sealed } = walk;
  while (walk.next < sealed.length && sealed[walk.next].to <= at) walk.next++;
  return walk.next < sealed.length && sealed[walk.next].from <= at;
}

function redactJson(text: string, structures: string[]): string {
  const edits: Edit[] = [];
  const scanner = new Scanner(text);
  // Structures can be nested in strings of others, once per kind of quote. For
  // each kind the walks only move forward, so the total work stays linear.
  const walks = new Map<string, Walk>();
  const classify = cachedKeyClassifier();
  let cursor = 0;
  let sealedEnd = 0;
  JSON_KEY.lastIndex = 0;
  for (
    let found = JSON_KEY.exec(text);
    found;
    found = JSON_KEY.exec(text)
  ) {
    const { 0: match, 1: keyQuote, 2: key, index } = found;
    if (index < sealedEnd) continue;
    if ([...walks.values()].some((walk) => isSealed(walk, index))) continue;
    let start = index + match.length;
    const quote = openingQuote(text, start);
    const isStructure = text[start] === "{" || text[start] === "[";
    // In malformed text a value can outlast the one it starts in.
    if (start < cursor && !isStructure && !quote) continue;
    const strength = classify(key);
    if (!strength) continue;
    if (isStructure) {
      if (strength === "hint") {
        const kind = keyQuote.slice(-(2 ** quoteDepth(keyQuote.length - 1)));
        const walk = walks.get(kind) ?? {
          scanner: new Scanner(text),
          end: 0,
          sealed: [],
          next: 0,
        };
        walks.set(kind, walk);
        if (start >= walk.end)
          walk.end = findSecretLeaves(
            walk.scanner,
            start,
            kind,
            classify,
            structures,
            edits,
            walk.sealed,
          );
        continue;
      }
      const edit = structureEdit(text, start, keyQuote, structures);
      edits.push(edit);
      sealedEnd = edit.to;
      cursor = Math.max(cursor, sealedEnd);
      continue;
    }
    let value = quote
      ? quotedValue(scanner, start, quote)
      : numberValue(text, start, strength, keyQuote);
    let padding = "";
    if (!value && !quote && keyQuote.length === 1) {
      const keyEnd = index + key.length + 2;
      const header = matchEnd(ASSIGN, text, keyEnd);
      if (
        header >= 0 &&
        text.slice(keyEnd, header).trim() === ":" &&
        matchEnd(JSON_LITERAL_START, text, start) < 0
      ) {
        const end = yamlValueEnd(scanner, index, header);
        if (end !== undefined && end > header) {
          start = header;
          padding = /[ \t]/.test(text[start - 1]) ? "" : " ";
          value = { end, quote: "" };
        }
      }
    }
    if (!value || value.end <= cursor) continue;
    if (index < cursor && opensNext(text, value)) continue;
    const rawValue = quote
      ? text.slice(start + quote.length, value.end - value.quote.length)
      : text.slice(start, value.end);
    if (
      (quote && value.quote && isPwdPath(key, rawValue)) ||
      (strength === "hint" && !looksLikeCredential(rawValue))
    )
      continue;
    edits.push({
      from: start,
      to: value.end,
      replacement: `${padding}${value.quote}<REDACTED>${value.quote}`,
    });
    cursor = value.end;
    if (value.quote && closesCleanly(text, cursor)) sealedEnd = cursor;
  }
  if (!edits.length) return text;
  return applyEdits(
    text,
    edits,
    structures.length > 0 && text.includes("\ufdd0"),
  );
}

const YAML_HEADER =
  /[|>](?:[+-][1-9]?|[1-9][+-]?)?(?:[ \t]+#[^\r\n]*)?[ \t]*(?=[\r\n]|$)/y;

// A mapping is no value itself, its own keys decide what is redacted.
const YAML_MAPPING = /(["']?)[\w./-]{1,128}\1:(?=[ \t\r\n]|$)/y;

function yamlValueEnd(
  scanner: Scanner,
  index: number,
  start: number,
): number | undefined {
  const { text } = scanner;
  if (matchEnd(YAML_HEADER, text, start) >= 0)
    return yamlBlockEnd(scanner, index, start, false);
  if (
    start === text.length ||
    /[\r\n]/.test(text[start]) ||
    (/[ \t]/.test(text[start - 1]) && isValueComment(text, start, true))
  )
    return yamlBlockEnd(scanner, index, start, true);
  return undefined;
}

function yamlBlockEnd(
  scanner: Scanner,
  index: number,
  start: number,
  allowMapping: boolean,
): number {
  const { text } = scanner;
  let line = index;
  while (line > 0) {
    const char = text[line - 1];
    if (char === " " || char === "\t") line--;
    else if (char === "-" && line < index && /[ \t]/.test(text[line])) line--;
    else break;
  }
  if (line && text[line - 1] !== "\r" && text[line - 1] !== "\n") return start;

  const indent = index - line;
  let end = scanner.lineEnd(start);
  let last = start;
  while (end < text.length) {
    line = nextLine(text, end);
    const content = matchEnd(HORIZONTAL_SPACE, text, line);
    end = scanner.lineEnd(content);
    if (content === end) continue;
    if (content - line <= indent) break;
    if (
      allowMapping &&
      last === start &&
      matchEnd(YAML_MAPPING, text, content) >= 0
    )
      return start;
    last = end;
  }
  return last;
}

/**
 * On its own line, as in a `.env` file, everything up to a comment or a shell
 * separator belongs to the value. A command after it looks like a passphrase.
 */
function lineValueEnd(text: string, start: number, yaml: boolean): number {
  let at = start;
  while (at < text.length && /[;&|]/.test(text[at])) at++;
  while (at < text.length) {
    const char = text[at];
    if (/[\r\n;|]/.test(char) || (char === "&" && text[at + 1] === "&")) break;
    if (char === " " || char === "\t") {
      const next = matchEnd(HORIZONTAL_SPACE, text, at);
      if (isValueComment(text, next, yaml)) return at;
      at = next;
      continue;
    }
    if (
      at === start &&
      /[ \t]/.test(text[at - 1]) &&
      isValueComment(text, at, yaml)
    )
      break;
    at++;
  }
  return at;
}

function isValueComment(text: string, start: number, yaml: boolean): boolean {
  return text[start] === "#" && (yaml || /[ \t\r\n]/.test(text[start + 1] ?? "\n"));
}

function findValue(
  scanner: Scanner,
  index: number,
  nameEnd: number,
): (Value & { start: number; yamlBlock?: true }) | null {
  const { text } = scanner;
  const start = matchEnd(ASSIGN, text, nameEnd);
  if (start < 0) return null;
  const quote = openingQuote(text, start);
  if (quote) {
    const value = quotedValue(scanner, start, quote);
    return value && { ...value, start };
  }
  const yaml = text.slice(nameEnd, start).trim() === ":";
  const yamlEnd = yaml ? yamlValueEnd(scanner, index, start) : undefined;
  if (yamlEnd !== undefined)
    return yamlEnd > start
      ? { start, end: yamlEnd, quote: "", yamlBlock: true }
      : null;
  // The value is empty in `KEY= && next`.
  if (/^=[ \t]+[;&|]/.test(text.slice(nameEnd, start + 1))) return null;
  let end: number;
  if (startsLine(text, index)) {
    end = lineValueEnd(text, start, yaml);
  } else {
    if (matchEnd(QUERY_PARAMETER, text, start) >= 0) return null;
    end = matchEnd(INLINE_VALUE, text, start);
  }
  return end > start ? { start, end, quote: "" } : null;
}

function isBenignValue(
  value: string,
  strength: Strength,
  isSummary: boolean,
): boolean {
  if (FLAG_VALUE.test(value)) return true;
  if (strength === "plural") return /^\d[\d.,_]*$/.test(value);
  if (strength !== "weak") return false;
  return (
    (WEAK_VALUE.test(value) && !isLongNumber(value, 0, value.length)) ||
    (isSummary &&
      SUMMARY_VALUE.test(value) &&
      value
        .split(/[^\d.,/:]+/)
        .every((count) => !isLongNumber(count, 0, count.length)))
  );
}

const REDACTED_VALUE = /^"<REDACTED(?::[a-z-]+)?>"$/;
const JSON_SCALAR = /"[^"\\]*(?:\\.[^"\\]*)*"|-?\d[\d.eE+-]*/g;

/** Whether the value is redacted JSON in which no credential is left. */
function isScrubbed(value: string, structures: string[]): boolean {
  if (!/^[{[]/.test(value) || !/<REDACTED|\ufdd0\d+\ufdd1/.test(value))
    return false;
  const json = expandStructures(value, structures);
  try {
    JSON.parse(json);
  } catch {
    return false;
  }
  // Parsing drops duplicate keys, so the keys and values are read from the text.
  for (const [scalar] of json.matchAll(JSON_SCALAR)) {
    const words = String(JSON.parse(scalar)).split(/[\s,;]+/);
    if (!REDACTED_VALUE.test(scalar) && words.some(looksLikeCredential))
      return false;
  }
  const edits: Edit[] = [];
  const nested: string[] = [];
  const classify = cachedKeyClassifier();
  findSecretLeaves(new Scanner(json), 0, '"', classify, nested, edits, []);
  return edits.every(({ from, to, replacement }) => {
    const kept = json.slice(from, to);
    return (
      REDACTED_VALUE.test(kept) || expandStructures(replacement, nested) === kept
    );
  });
}

function redactAssignments(text: string, structures: string[]): string {
  const chunks: string[] = [];
  let cursor = 0;
  // Blocks inside of a block end with it, so they are not read again.
  let blockEnd = 0;
  let sealedEnd = 0;
  let scrubbedEnd = 0;
  const scanner = new Scanner(text);
  for (const found of text.matchAll(ENV_NAME)) {
    const { 0: name, index } = found;
    if (index < sealedEnd) continue;
    const nameEnd = index + name.length;
    if (matchEnd(BEFORE_ASSIGN, text, nameEnd) < 0) continue;
    // A redacted value can end with another name, as in `{pass:a,token:"b"}`.
    const covered = index < cursor;
    if (covered) {
      const start = matchEnd(ASSIGN, text, nameEnd);
      if (
        start < cursor &&
        !openingQuote(text, start) &&
        (index < blockEnd || !startsLine(text, index))
      )
        continue;
    }
    if (name.includes(".") && matchEnd(HOST_PORT, text, nameEnd) >= 0) continue;
    const strength = classifyName(name, false);
    if (!strength) continue;
    const value = findValue(scanner, index, nameEnd);
    if (value?.yamlBlock) blockEnd = value.end;
    if (!value || value.end <= cursor) continue;
    if (covered && opensNext(text, value)) continue;
    const rawValue = value.quote
      ? text.slice(
          value.start + value.quote.length,
          value.end - value.quote.length,
        )
      : text.slice(value.start, value.end).trim();
    if (
      isPwdPath(name, rawValue) ||
      (strength === "hint" &&
        !looksLikeCredential(rawValue) &&
        !REDACTED_LEAF.test(rawValue))
    )
      continue;
    if (
      strength === "hint" &&
      index >= scrubbedEnd &&
      isScrubbed(rawValue, structures)
    ) {
      scrubbedEnd = Math.max(scrubbedEnd, value.end);
      continue;
    }
    const isSummary =
      /^pass$/i.test(name) && text.slice(nameEnd, value.start).trim() === ":";
    if (
      !value.quote &&
      isBenignValue(
        text.slice(value.start, value.end).trim(),
        strength,
        isSummary,
      )
    )
      continue;
    if (!covered)
      chunks.push(
        text.slice(cursor, index),
        value.yamlBlock
          ? `${name}: <REDACTED>`
          : `${name}=${value.quote}<REDACTED>${value.quote}`,
      );
    cursor = value.end;
    if (value.quote && closesCleanly(text, cursor)) sealedEnd = cursor;
  }
  return cursor ? chunks.join("") + text.slice(cursor) : text;
}

/** Redacts credentials that are recognized without a name. */
function redactShapes(text: string): string {
  let out = text.replace(
    URL_USERINFO,
    (match, scheme: string, userinfo: string) =>
      /^https?$/i.test(scheme) || userinfo.includes(":")
        ? `${scheme}://<REDACTED>@`
        : match,
  );
  for (const { kind, re, replacement } of PATTERNS) {
    out = out.replace(re, replacement ?? `<REDACTED:${kind}>`);
  }
  return out;
}

/** Redacts everything that is recognized without reading the text as JSON. */
function redactPlain(text: string, structures: string[] = []): string {
  return redactAssignments(
    redactShapes(
      text
        .replace(SECRET_HEADER, "$1: <REDACTED>")
        .replace(AUTH_HEADER, "$1<REDACTED>"),
    ),
    structures,
  );
}

export function redactSensitive(text: string): string {
  const structures: string[] = [];
  const json = redactJson(redactPrivateKeys(text), structures);
  return expandStructures(redactPlain(json, structures), structures);
}
