// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
// The quotes may be escaped, as in JSON inside a JSON string.
const JSON_KEY = /(\\{0,15}["'])([\w.:/-]{1,256})\1\s*(?::|=>)\s*/g;
const JSON_NUMBER = /-?\d[\w.+-]*/y;
const SECRET_HEADER = /\b(x-api-key|x-goog-api-key)\s*:\s*[^\s,;]+/gi;
const AUTH_HEADER =
  /\b(Authorization[ \t]*:[ \t]*(?:Basic|Bearer)[ \t]+)[A-Za-z0-9._~+/-]+=*/gi;
const URL_USERINFO = /([a-z][a-z\d+.-]{0,31}):\/\/([^\s/?#"'<>`\\]+)@/gi;
const ENV_NAME = /\b\w+(?:-\w+){0,8}(?=\s*[:=])/g;

// Names are matched as `_word_word_`, see `nameForms`. These parts look like
// credentials but are not: pagination, model tokens, counters and references.
const BENIGN_NAME = new RegExp(
  [
    "_(?:(?:next|prev|previous)_?)?(?:next|prev|previous|page|pagination|cursor|continuation|bos|eos|pad|unk|stop)_?token_$",
    "token_?(?:counts?|counter|limits?|usage|budget|types?|length|size|index|ttl|expiry|expiration|expires(?:_?(?:in|at))?)_$",
    "^_(?:(?!access|auth|refresh|session)[a-z\\d]+_)*token_?(?:url|uri|endpoint|name)_$",
    "secret_?(?:key_?)?ref_$",
    "secretar(?:y|ies|ial|iat)_",
    "password_?less_",
  ].join("|"),
);
const LIKELY_NAME = /key|token|secret|pass|cookie|session/i;
const STRONG_WORDS =
  "api_?key|access_?key|private_?key|secret_?key|passw(?:or)?d|secret";
const SECRET_ENV_NAME = new RegExp(`${STRONG_WORDS}|token_|_pass_$`);
// JSON has many more keys that only mention a credential, so the word has to
// come last there.
const SECRET_JSON_NAME = new RegExp(
  `(?:${STRONG_WORDS}|token|_pass)_(?:(?:value|old|new|prod|dev|\\d+)_)*$`,
);
// Often a flag or a counter, so small numbers and booleans do not count.
const WEAK_ENV_NAME = /^_pass_$/;
const WEAK_JSON_NAME = /_(?:pass|cookie|session)_$/;
// Holds either several tokens or how many there are.
const PLURAL_NAME = /(?:access|auth|refresh|session)_?tokens_$/;
const WEAK_VALUE =
  /^(?:[+-]?\d{1,5}(?:[.,/:]\d{1,5})*(?:%|ms|s)?|true|false|yes|no|null|none)?[,;.)\]}]*$/i;
const FLAG_VALUE = /^(?:true|false|null|undefined)[,;)\]}]*$/i;

// `::` is a path separator, `=>` only assigns when a quoted value follows.
const ASSIGN =
  /[^\S\r\n]*(?::=|={1,3}(?!>)|:(?!:)|=>(?=[^\S\r\n]*\\*["']))[^\S\r\n]*/y;
// Tail lines of a longer quoted value are not recognized as part of it.
const MAX_MULTILINE_VALUE = 4096;
// An apostrophe followed by more text is part of the value, a closing one is
// not. After an opening quote, any apostrophe ends the value.
const INLINE_VALUE =
  /[;&|]*[^\s"';|&](?:[^\s"';|&]|'(?=[^\s"';|&,)\]}]))*/y;
const WRAPPED_VALUE = /[;&|]*[^\s"';|&]+/y;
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

type Strength = "strong" | "weak" | "plural";

function classifyName(
  name: string,
  strong: RegExp,
  weak: RegExp,
): Strength | null {
  if (!LIKELY_NAME.test(name)) return null;
  const [words, compact] = nameForms(name);
  const rest = words.replace(BENIGN_NAME, "_");
  if (weak.test(rest)) return "weak";
  if (PLURAL_NAME.test(rest)) return "plural";
  // `pAssWord` only reads as a word without the splits.
  return strong.test(rest) || (rest === words && strong.test(compact))
    ? "strong"
    : null;
}

/**
 * Finds closing quotes and line ends. Positions only move forward, so keeping
 * the last result of each kind makes any number of lookups linear.
 */
class Scanner {
  private readonly found = new Map<string, number>();
  private eol = -1;

  constructor(readonly text: string) {}

  quote(quote: string, from: number): number {
    const { text } = this;
    let at = this.found.get(quote) ?? -1;
    if (at >= from) return at;
    at = text.indexOf(quote, from);
    while (at >= 0) {
      let slashes = 0;
      while (at - slashes > from && text[at - slashes - 1] === "\\") slashes++;
      if (slashes % 2 === 0) break;
      at = text.indexOf(quote, at + 1);
    }
    if (at < 0) at = text.length;
    this.found.set(quote, at);
    return at;
  }

  lineEnd(from: number): number {
    if (this.eol < from) {
      let at = from;
      while (at < this.text.length && !/[\r\n]/.test(this.text[at])) at++;
      this.eol = at;
    }
    return this.eol;
  }
}

/** The end of a value, and the quote to put around its replacement. */
type Value = { end: number; quote: string };

function quotedValue(
  scanner: Scanner,
  start: number,
  multilineLimit: number,
): Value | null {
  const { text } = scanner;
  const quote = text[start];
  const body = start + 1;
  const eol = scanner.lineEnd(body);
  const end = scanner.quote(quote, body);
  if (end === body) return null;
  const closed =
    end < eol ||
    // Further down, it may just as well open the next value.
    (end < text.length &&
      end - body <= multilineLimit &&
      /^(?:[\s;,)}\]&|#<]|$)/.test(text.slice(end + 1, end + 2)));
  if (closed) return { end: end + 1, quote };
  // Without a closing quote, the output was cut off inside the value.
  return eol > body ? { end: eol, quote: "" } : null;
}

/** A value such as `\"abc\"`, inside a string that is itself quoted. */
function escapedValue(
  scanner: Scanner,
  start: number,
  quote: string,
): Value | null {
  const { text } = scanner;
  const body = start + quote.length;
  if (text.startsWith(quote, body)) return null;
  const line = text.slice(body, scanner.lineEnd(body));
  let length = line.indexOf(quote);
  // A more deeply escaped quote belongs to the value.
  while (length > 0 && line[length - 1] === "\\")
    length = line.indexOf(quote, length + quote.length);
  if (length >= 0) return { end: body + length + quote.length, quote };
  return line ? { end: body + line.length, quote: "" } : null;
}

function openingQuote(text: string, start: number): string | undefined {
  return /^\\{0,15}["']/.exec(text.slice(start, start + 16))?.[0];
}

function redactJson(text: string): string {
  const chunks: string[] = [];
  let cursor = 0;
  const scanner = new Scanner(text);
  for (const { 0: match, 1: keyQuote, 2: key, index } of text.matchAll(
    JSON_KEY,
  )) {
    if (index < cursor) continue;
    const strength = classifyName(key, SECRET_JSON_NAME, WEAK_JSON_NAME);
    if (!strength) continue;
    const start = index + match.length;
    const quote = openingQuote(text, start);
    let value: Value | null;
    if (quote) {
      value =
        quote.length === 1
          ? quotedValue(scanner, start, Number.POSITIVE_INFINITY)
          : escapedValue(scanner, start, quote);
    } else {
      const end = matchEnd(JSON_NUMBER, text, start);
      const digits = text.slice(start, end).replace(/\D/g, "").length;
      value =
        end < 0 || strength === "plural" || (strength === "weak" && digits < 6)
          ? null
          : { end, quote: keyQuote };
    }
    if (!value) continue;
    chunks.push(
      text.slice(cursor, start),
      `${value.quote}<REDACTED>${value.quote}`,
    );
    cursor = value.end;
  }
  return cursor ? chunks.join("") + text.slice(cursor) : text;
}

/**
 * On its own line, as in a `.env` file, everything up to a comment or a shell
 * separator belongs to the value.
 */
function lineValueEnd(text: string, start: number): number {
  let at = start;
  while (at < text.length && /[;&|]/.test(text[at])) at++;
  for (; at < text.length; at++) {
    const char = text[at];
    if (char === "\n" || char === "\r" || char === ";" || char === "|") break;
    if (char === "&" && text[at + 1] === "&") break;
    if (char === "#" && /[ \t]/.test(text[at - 1])) {
      while (at > start && /[ \t]/.test(text[at - 1])) at--;
      break;
    }
  }
  return at;
}

function findValue(
  scanner: Scanner,
  index: number,
  nameEnd: number,
): (Value & { start: number }) | null {
  const { text } = scanner;
  const start = matchEnd(ASSIGN, text, nameEnd);
  if (start < 0) return null;
  const quote = openingQuote(text, start);
  if (quote) {
    const value =
      quote.length === 1
        ? quotedValue(scanner, start, MAX_MULTILINE_VALUE)
        : escapedValue(scanner, start, quote);
    return value && { ...value, start };
  }
  // The value is empty in `KEY= && next`, and on the next lines in `KEY: |`.
  if (/^=[ \t]+[;&|]/.test(text.slice(nameEnd, start + 1))) return null;
  if (/^[|>][+-]?\d?[ \t]*(?:[\r\n]|$)/.test(text.slice(start, start + 16)))
    return null;
  let end: number;
  if (startsLine(text, index)) {
    end = lineValueEnd(text, start);
  } else {
    if (matchEnd(QUERY_PARAMETER, text, start) >= 0) return null;
    end = matchEnd(
      text[index - 1] === "'" ? WRAPPED_VALUE : INLINE_VALUE,
      text,
      start,
    );
  }
  return end > start ? { start, end, quote: "" } : null;
}

function isBenignValue(value: string, strength: Strength): boolean {
  if (FLAG_VALUE.test(value)) return true;
  const word = value.split(/\s/, 1)[0];
  if (strength === "weak") return WEAK_VALUE.test(word);
  return strength === "plural" && /^\d[\d.,_]*$/.test(word);
}

function redactAssignments(text: string): string {
  const chunks: string[] = [];
  let cursor = 0;
  const scanner = new Scanner(text);
  for (const { 0: name, index } of text.matchAll(ENV_NAME)) {
    if (index < cursor) continue;
    const strength = classifyName(name, SECRET_ENV_NAME, WEAK_ENV_NAME);
    if (!strength) continue;
    const value = findValue(scanner, index, index + name.length);
    if (!value) continue;
    if (
      !value.quote &&
      isBenignValue(text.slice(value.start, value.end).trim(), strength)
    )
      continue;
    chunks.push(
      text.slice(cursor, index),
      `${name}=${value.quote}<REDACTED>${value.quote}`,
    );
    cursor = value.end;
  }
  return cursor ? chunks.join("") + text.slice(cursor) : text;
}

export function redactSensitive(text: string): string {
  let out = redactJson(redactPrivateKeys(text))
    .replace(SECRET_HEADER, "$1: <REDACTED>")
    .replace(AUTH_HEADER, "$1<REDACTED>")
    .replace(URL_USERINFO, (match, scheme: string, userinfo: string) =>
      /^https?$/i.test(scheme) || userinfo.includes(":")
        ? `${scheme}://<REDACTED>@`
        : match,
    );
  for (const { kind, re, replacement } of PATTERNS) {
    out = out.replace(re, replacement ?? `<REDACTED:${kind}>`);
  }
  return redactAssignments(out);
}
