// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
const JSON_SECRET = new RegExp(
  // The key may be namespaced, as in `auth.token` or `db_password`.
  String.raw`((["'])(?:[\w.:/-]*[.:/_-])?(?:api[_-]?key|token|password|passwd|secret(?:[_-]?key)?|(?:access|refresh|id|auth|session)[_-]?token|client[_-]?secret|private[_-]?key|(?:aws[_-]?)?secret[_-]?access[_-]?key)\2\s*:\s*)` +
    String.raw`(?:(["'])(?:(?!\3)[^\\]|\\[\s\S])*\3|-?\d[\w.+-]*)`,
  "gi",
);
const SECRET_HEADER = /\b(x-api-key|x-goog-api-key)\s*:\s*[^\s,;]+/gi;
const AUTH_HEADER =
  /\b(Authorization[ \t]*:[ \t]*(?:Basic|Bearer)[ \t]+)[A-Za-z0-9._~+/-]+=*/gi;
const URL_USERINFO = /([a-z][a-z\d+.-]{0,31}):\/\/([^\s/?#"'<>`\\]+)@/gi;
const ENV_NAME = /\b[a-z_][a-z\d_]*(?:-[a-z\d_]+){0,8}(?=\s*[:=])/gi;
const SECRET_ENV_NAME =
  /API_?KEY|ACCESS_?KEY|SECRET|(?:ACCESS|AUTH|REFRESH|SESSION)_?TOKEN|PASSW(?:ORD|D)|PRIVATE_?KEY/i;
// Matched against the whole name. `max_tokens`, `token_count` and `bypass`
// are not secrets, while `token-a-b-c` is a token named by its parts.
const HYPHENATED_SECRET_ENV_NAME =
  /API-KEY|ACCESS-KEY|SECRET-KEY|(?:ACCESS|AUTH|REFRESH|SESSION)-TOKEN|PRIVATE-KEY|CLIENT-SECRET|(?:^|[_-])(?:TOKEN|PASS)$|^TOKEN(?:-[A-Z\d_]+){3,}$/i;
const QUOTED_VALUE = String.raw`(["'])(?:\\[^\r\n]|(?!\1)[^\\\r\n])+(?:(\1)|\\?(?=[\r\n]|$))`;
const envValue = (unquoted: string) =>
  new RegExp(
    String.raw`[^\S\r\n]*[:=][^\S\r\n]*(?:${QUOTED_VALUE}|${unquoted})`,
    "y",
  );
// On its own line, as in a `.env` file, everything up to a shell separator
// belongs to the value.
const LINE_VALUE = envValue(String.raw`[^\s"';|&][^\r\n;|&]*`);
// An apostrophe followed by more text is part of the value, a closing one is
// not. After an opening quote, any apostrophe ends the value.
const INLINE_VALUE = envValue(
  String.raw`[^\s"';|&](?:[^\s"';|&]|'(?=[^\s"';|&,)\]}]))*`,
);
const WRAPPED_VALUE = envValue(String.raw`[^\s"';|&]+`);

const KEY_LABEL = String.raw`\s+(?:[A-Z\d]{1,16}\s+){0,4}PRIVATE\s+KEY(?:\s+BLOCK)?-----`;
const KEY_BEGIN = new RegExp(`-----BEGIN${KEY_LABEL}`, "gi");
const KEY_END = new RegExp(`-----END${KEY_LABEL}`, "gi");
// Keys also show up inside JSON strings, where line breaks and slashes are
// escaped, and in quoted or indented text.
const KEY_BREAK = /(?:\s|\\+[nr]|[>|])*/y;
const KEY_HEADER =
  /(?:Proc-Type|DEK-Info|Version|Comment|Hash|Charset|MessageID):[^\r\n\\"]*/iy;
const KEY_DATA = /=?(?:[A-Za-z\d+/]|\\\/)+={0,2}/y;
const KEY_LINE_END = /[ \t]*(?:$|[\r\n"'`]|\\+[nr])/y;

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
  if (length >= 40 || line === start) return true;
  if (matchEnd(KEY_LINE_END, text, end) >= 0) return true;
  // Text on the marker's own line is more likely to be the key.
  const sameLine = !/[\r\n\\]/.test(text.slice(start, Math.min(line, start + 8)));
  return (
    length >= (sameLine ? 8 : 16) && /[A-Z\d+/]/.test(text.slice(line, end))
  );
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

function redactAssignments(text: string): string {
  const chunks: string[] = [];
  let cursor = 0;
  for (const { 0: name, index } of text.matchAll(ENV_NAME)) {
    if (index < cursor) continue;
    const dash = name.indexOf("-");
    const suffix = name.slice(dash + 1);
    if (
      !(
        HYPHENATED_SECRET_ENV_NAME.test(name) ||
        (/^[a-z]/i.test(suffix) && SECRET_ENV_NAME.test(suffix))
      )
    )
      continue;

    const pattern = startsLine(text, index)
      ? LINE_VALUE
      : text[index - 1] === "'"
        ? WRAPPED_VALUE
        : INLINE_VALUE;
    pattern.lastIndex = index + name.length;
    const value = pattern.exec(text);
    if (!value) continue;
    const quote = value[2] ?? "";
    chunks.push(
      text.slice(cursor, index),
      `${name}=${quote}<REDACTED>${quote}`,
    );
    cursor = pattern.lastIndex;
  }
  return cursor ? chunks.join("") + text.slice(cursor) : text;
}

export function redactSensitive(text: string): string {
  let out = redactPrivateKeys(text)
    .replace(
      JSON_SECRET,
      (_match, key: string, keyQuote: string, valueQuote?: string) => {
        const quote = valueQuote ?? keyQuote;
        return `${key}${quote}<REDACTED>${quote}`;
      },
    )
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
