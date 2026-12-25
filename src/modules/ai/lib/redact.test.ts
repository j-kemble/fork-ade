// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { describe, expect, it } from "vitest";
import { redactSensitive } from "@/modules/ai/lib/redact";

const SECRETS: Array<{ name: string; secret: string }> = [
  { name: "openai key", secret: "sk-proj-abcdefghijklmnopqrstuvwxyz012345" },
  { name: "anthropic key", secret: "sk-ant-abcdefghijklmnopqrstuvwxyz012345" },
  { name: "aws access key", secret: "AKIA1234567890ABCDEF" },
  { name: "github token", secret: `ghp_${"a".repeat(36)}` },
  { name: "github pat", secret: `github_pat_${"A".repeat(40)}` },
  { name: "google api key", secret: `AIza${"a".repeat(35)}` },
  { name: "slack token", secret: `xoxb-${"1".repeat(12)}` },
  { name: "stripe key", secret: `sk_live_${"a".repeat(24)}` },
  { name: "jwt", secret: "eyJabcdefgh.ZYXWVUTSR.qwertyuiop" },
];

describe("redactSensitive", () => {
  for (const { name, secret } of SECRETS) {
    it(`removes a ${name} from surrounding text`, () => {
      const out = redactSensitive(`prefix ${secret} suffix`);
      expect(out).not.toContain(secret);
      expect(out).toContain("<REDACTED");
      expect(out.startsWith("prefix ")).toBe(true);
      expect(out.endsWith(" suffix")).toBe(true);
    });
  }

  it("redacts a bearer token while keeping the header name", () => {
    const out = redactSensitive(
      "Authorization: Bearer abcdefghijklmnopqrstuvwx",
    );
    expect(out).not.toContain("abcdefghijklmnopqrstuvwx");
    expect(out).toContain("Authorization:");
  });

  it("redacts an assigned secret value but keeps the key name", () => {
    const out = redactSensitive('MY_SECRET_KEY="hunter2hunter2"');
    expect(out).toContain("MY_SECRET_KEY");
    expect(out).not.toContain("hunter2hunter2");
    expect(out).toContain("<REDACTED>");
  });

  it("redacts a password assignment", () => {
    const out = redactSensitive("DB_PASSWORD=p@ssw0rdlong");
    expect(out).not.toContain("p@ssw0rdlong");
    expect(out).toContain("DB_PASSWORD");
  });

  it.each([
    ['DB_PASSWORD="two words"', 'DB_PASSWORD="<REDACTED>"'],
    ['DB_PASSWORD="abc;def&g"', 'DB_PASSWORD="<REDACTED>"'],
    ["DB_PASSWORD='x&y|z'", "DB_PASSWORD='<REDACTED>'"],
    ['password: "correct horse battery staple"', 'password="<REDACTED>"'],
    ['DB_PASSWORD="abc', "DB_PASSWORD=<REDACTED>"],
    [String.raw`DB_PASSWORD="a\"b c"`, 'DB_PASSWORD="<REDACTED>"'],
    [
      'DB_PASSWORD="two words&more\r\nMODE=dev',
      "DB_PASSWORD=<REDACTED>\r\nMODE=dev",
    ],
    ["DB_PASSWORD=abc;ls", "DB_PASSWORD=<REDACTED>;ls"],
    ['DB_PASSWORD=""', 'DB_PASSWORD=""'],
    ["DB_PASSWORD=\nMODE=dev", "DB_PASSWORD=\nMODE=dev"],
  ])("redacts only the assignment value in %s", (text, expected) => {
    expect(redactSensitive(text)).toBe(expected);
  });

  it.each([
    ["REFRESH_TOKEN=credential", "REFRESH_TOKEN=<REDACTED>"],
    ["SESSION_TOKEN=credential", "SESSION_TOKEN=<REDACTED>"],
    ["AWS_SESSION_TOKEN=credential", "AWS_SESSION_TOKEN=<REDACTED>"],
    ["aws_session_token = credential", "aws_session_token=<REDACTED>"],
    ["REFRESH-TOKEN=credential", "REFRESH-TOKEN=<REDACTED>"],
    ["SESSION-TOKEN=credential", "SESSION-TOKEN=<REDACTED>"],
    ["max_tokens=100", "max_tokens=100"],
    ["tokenizer=bpe token_count=3", "tokenizer=bpe token_count=3"],
    ["TOKEN=credential", "TOKEN=<REDACTED>"],
    ["AWS_ACCESS_KEY=credential", "AWS_ACCESS_KEY=<REDACTED>"],
    ["access-key: credential", "access-key=<REDACTED>"],
    ["aws-secret-access-key=credential", "aws-secret-access-key=<REDACTED>"],
    ["my-client-secret=credential", "my-client-secret=<REDACTED>"],
    ["a-b-c-d-e-api-key=credential", "a-b-c-d-e-api-key=<REDACTED>"],
    ["run --log-level=debug", "run --log-level=debug"],
    ["GH_TOKEN=credential", "GH_TOKEN=<REDACTED>"],
    ["API_TOKEN=credential", "API_TOKEN=<REDACTED>"],
    ["NPM_TOKEN=credential", "NPM_TOKEN=<REDACTED>"],
    ["BEARER_TOKEN=credential", "BEARER_TOKEN=<REDACTED>"],
    ["my_token=credential", "my_token=<REDACTED>"],
    ["_token=credential", "_token=<REDACTED>"],
    ["my-token=credential", "my-token=<REDACTED>"],
    ["token-a-b-c-d-e-f-g=credential", "token-a-b-c-d-e-f-g=<REDACTED>"],
    ["pass=credential", "pass=<REDACTED>"],
    ["DB_PASS=credential", "DB_PASS=<REDACTED>"],
    ["bypass=1 compass=2 tokens=3", "bypass=1 compass=2 tokens=3"],
    ["max-tokens=100 token-count=3", "max-tokens=100 token-count=3"],
  ])("handles token assignments in %s", (text, expected) => {
    expect(redactSensitive(text)).toBe(expected);
  });

  it.each([
    ["DB_PASSWORD=two words", "DB_PASSWORD=<REDACTED>"],
    ["DB_PASSWORD=it's a secret\nMODE=dev", "DB_PASSWORD=<REDACTED>\nMODE=dev"],
    ["  export DB_PASSWORD=two words;ls", "  export DB_PASSWORD=<REDACTED>;ls"],
    ["MODE=dev\r\npassword: two words | cat", "MODE=dev\r\npassword=<REDACTED>| cat"],
    ["run DB_PASSWORD=two words", "run DB_PASSWORD=<REDACTED> words"],
    ["run DB_PASSWORD=it's words", "run DB_PASSWORD=<REDACTED> words"],
    ["echo 'API_KEY=abc'", "echo 'API_KEY=<REDACTED>'"],
    ["echo 'MODE=dev API_KEY=abc' done", "echo 'MODE=dev API_KEY=<REDACTED>' done"],
    ["['API_KEY=abc','MODE=dev']", "['API_KEY=<REDACTED>','MODE=dev']"],
    ["reexport DB_PASSWORD=two words", "reexport DB_PASSWORD=<REDACTED> words"],
  ])("redacts unquoted values with spaces and apostrophes in %j", (text, expected) => {
    expect(redactSensitive(text)).toBe(expected);
  });

  it("redacts nested and hyphenated assignments while keeping their names", () => {
    const text = "OPTIONS=DB_PASSWORD=hunter2 SERVICE_API-KEY='abcdefgh'";
    expect(redactSensitive(text)).toBe(
      "OPTIONS=DB_PASSWORD=<REDACTED> SERVICE_API-KEY='<REDACTED>'",
    );
  });

  it("keeps the prefix ahead of a JWT", () => {
    expect(redactSensitive("prefix-eyJabcdefgh.ZYXWVUTSR.qwertyuiop")).toBe(
      "prefix-<REDACTED:jwt>",
    );
  });

  it.each([
    ["letters", "a".repeat(80_000)],
    ["secret-name fragments", "SECRET".repeat(13_334)],
    ["JWT-like fragments", "eyJabcdefgh-".repeat(6_667)],
    ["hyphenated fragments", "a-".repeat(40_000)],
    ["blank-separated names", "token ".repeat(13_334)],
    ["quoted fragments", "'token.".repeat(11_429)],
  ])(
    "leaves a long unbroken token of %s unchanged and returns quickly",
    (_label, text) => {
      const start = performance.now();
      const result = redactSensitive(text);
      const elapsed = performance.now() - start;
      expect(result).toBe(text);
      expect(elapsed).toBeLessThan(400);
    },
  );

  it("leaves non-sensitive text untouched", () => {
    const text = "just a normal log line with no secrets";
    expect(redactSensitive(text)).toBe(text);
  });

  it("redacts a long truncated quoted value in linear time", () => {
    const text = `DB_PASSWORD="${"x &|; ".repeat(16_000)}\nMODE=dev`;
    const start = performance.now();
    const result = redactSensitive(text);
    expect(performance.now() - start).toBeLessThan(400);
    expect(result).toBe("DB_PASSWORD=<REDACTED>\nMODE=dev");
  });

  it("redacts every secret when several appear together", () => {
    const input = `openai sk-proj-${"a".repeat(24)} and aws AKIA1234567890ABCDEF`;
    const out = redactSensitive(input);
    expect(out).not.toContain("AKIA1234567890ABCDEF");
    expect(out).not.toContain(`sk-proj-${"a".repeat(24)}`);
  });
});

describe("private keys", () => {
  const line = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj";
  const marker = "<REDACTED:private-key>";

  it.each(["", "RSA ", "EC ", "ENCRYPTED ", "OPENSSH "])(
    "redacts a complete %sPEM key",
    (label) => {
      const key = `-----BEGIN ${label}PRIVATE KEY-----\n${line}\nabc=\n-----END ${label}PRIVATE KEY-----`;
      expect(redactSensitive(`before\n${key}\nafter`)).toBe(
        `before\n${marker}\nafter`,
      );
    },
  );

  it.each([
    ["at the end of the text", `${line}\n${line.slice(0, 20)}`, ""],
    ["before a log line", `${line}\r\n${line}`, "\n[exit 0] all done"],
    [
      "with legacy headers",
      `Proc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,00FF\n\n${line}`,
      "\nMODE=dev",
    ],
    ["in quoted text", `${line}\n> ${line}`, "\n> a normal sentence"],
    ["on a single line", `${line} ${line}`, " trailing words"],
  ])("redacts a truncated PEM key %s", (_label, body, rest) => {
    expect(
      redactSensitive(`-----BEGIN RSA PRIVATE KEY-----\n${body}${rest}`),
    ).toBe(`${marker}${rest}`);
  });

  it("redacts a truncated key with escaped line breaks", () => {
    const text = `{"pem":"-----BEGIN PRIVATE KEY-----\\n${line}\\n${line.slice(0, 9)}\\/x","next":1}`;
    expect(redactSensitive(text)).toBe(`{"pem":"${marker}","next":1}`);
  });

  it("redacts complete and truncated PGP private key blocks", () => {
    const begin = "-----BEGIN PGP PRIVATE KEY BLOCK-----";
    const body = `Version: GnuPG v2\nComment: laptop key\n\n${line}\n${line.slice(0, 30)}==\n=aB3d`;
    expect(
      redactSensitive(
        `${begin}\n${body}\n-----END PGP PRIVATE KEY BLOCK-----\nok`,
      ),
    ).toBe(`${marker}\nok`);
    expect(redactSensitive(`${begin}\n${body}\nnot armor`)).toBe(
      `${marker}\nnot armor`,
    );
  });

  it("keeps the text between a truncated key and the next complete one", () => {
    const text = `-----BEGIN PRIVATE KEY-----\n${line}\nplain text here\n-----BEGIN EC PRIVATE KEY-----\n${line}\n-----END EC PRIVATE KEY-----`;
    expect(redactSensitive(text)).toBe(
      `${marker}\nplain text here\n${marker}`,
    );
  });

  it("preserves public keys and certificates", () => {
    const text = `-----BEGIN PUBLIC KEY-----\n${line}\n-----END PUBLIC KEY-----`;
    expect(redactSensitive(text)).toBe(text);
  });

  it.each([
    ["an adjacent short chunk", "MIIabc trailing words", " trailing words"],
    ["a short chunk on the same line", " MIIEvQIBAD trailing words", " trailing words"],
    ["a medium chunk", "\nMIIEvQIBADANBgkqhk trailing words", " trailing words"],
    ["lowercase PGP headers", `\nversion: 2\ncomment: my key\n\n${line}\nplain text`, "\nplain text"],
    ["prose after the marker", " is the first line", " is the first line"],
    ["a long lowercase word", "\ninternationalization matters", "\ninternationalization matters"],
  ])("handles %s after a marker without an end", (_label, body, rest) => {
    expect(redactSensitive(`-----BEGIN PRIVATE KEY-----${body}`)).toBe(
      `${marker}${rest}`,
    );
  });

  it("accepts lowercase markers and irregular spacing", () => {
    const text = `-----begin  rsa\tprivate  key-----\n${line}\n-----end rsa private key-----\nok`;
    expect(redactSensitive(text)).toBe(`${marker}\nok`);
  });

  it("skips markers nested in a header line", () => {
    const text = `-----BEGIN PRIVATE KEY-----\nVersion: -----BEGIN PRIVATE KEY----- x\n${line}\nplain text`;
    expect(redactSensitive(text)).toBe(`${marker}\nplain text`);
  });

  it.each([
    "-----BEGIN PRIVATE KEY-----",
    "-----BEGIN PRIVATE KEY-----Version:",
    "-----BEGIN PRIVATE KEY-----\nVersion:",
    "-----BEGIN A          ",
    "-----BEGIN PRIVATE KEY-----\nA A",
    "-----BEGIN ",
  ])("handles 160k characters of repeated %j in linear time", (unit) => {
    const text = unit.repeat(Math.ceil(160_000 / unit.length));
    const start = performance.now();
    const result = redactSensitive(text);
    expect(performance.now() - start).toBeLessThan(400);
    expect(result).not.toContain("PRIVATE KEY");
  });
});

describe("credential shapes", () => {
  it.each(["npm_config_registry", "npm_package_version", "hf_hub_download"])(
    "keeps the identifier %s",
    (identifier) => expect(redactSensitive(identifier)).toBe(identifier),
  );

  it.each([
    `npm_${"a".repeat(36)}`,
    `hf_${"b".repeat(34)}`,
    `glpat-${"c".repeat(20)}`,
    `xai-${"d".repeat(20)}`,
    `gsk_${"e".repeat(20)}`,
    `csk-${"f".repeat(20)}`,
  ])("redacts provider-shaped credentials", (value) => {
    expect(redactSensitive(value)).toBe("<REDACTED:provider-key>");
  });

  it.each(["access_token", "refresh_token", "client_secret", "private_key"])(
    "redacts the full JSON value for %s",
    (key) => {
      expect(
        redactSensitive(JSON.stringify({ [key]: 'two words and a "quote"' })),
      ).toBe(JSON.stringify({ [key]: "<REDACTED>" }));
    },
  );

  it.each([
    "accessToken",
    "refreshToken",
    "clientSecret",
    "secretAccessKey",
    "id_token",
    "idToken",
    "aws_secret_access_key",
    "access-token",
    "refresh-token",
    "client-secret",
    "secret-access-key",
    "id-token",
    "aws-secret-access-key",
    "awsSecretAccessKey",
    "authToken",
    "auth_token",
    "sessionToken",
    "SessionToken",
    "secretKey",
    "secret_key",
    "passwd",
  ])("redacts JSON credentials named %s", (key) => {
    expect(redactSensitive(JSON.stringify({ [key]: "credential text" }))).toBe(
      JSON.stringify({ [key]: "<REDACTED>" }),
    );
  });

  it.each([
    [`{'password': 'it\\'s me'}`, `{'password': '<REDACTED>'}`],
    [`{"auth.token": "a b"}`, `{"auth.token": "<REDACTED>"}`],
    [`{"db.password":"a","n":1}`, `{"db.password":"<REDACTED>","n":1}`],
    [`{"aws.secret_access_key":"a"}`, `{"aws.secret_access_key":"<REDACTED>"}`],
    [`{"password": 12345, "n": 1}`, `{"password": "<REDACTED>", "n": 1}`],
    [`{'token': -1.5e3}`, `{'token': '<REDACTED>'}`],
    [`{"password": null}`, `{"password": null}`],
  ])("redacts the JSON-like value in %s", (text, expected) => {
    expect(redactSensitive(text)).toBe(expected);
  });

  it.each(["max_tokens", "tokenizer", "secretKeyRef"])(
    "preserves the JSON value for %s",
    (key) => {
      const text = JSON.stringify({ [key]: "keep this value" });
      expect(redactSensitive(text)).toBe(text);
    },
  );

  it.each(["https", "ssh", "ftp"])(
    "redacts all userinfo before the last authority separator for %s",
    (scheme) => {
      const text = `${scheme}://user:p@ss@host.test/path@kept?next=a@b#c@d`;
      expect(redactSensitive(text)).toBe(
        `${scheme}://<REDACTED>@host.test/path@kept?next=a@b#c@d`,
      );
    },
  );

  it("preserves username-only SSH remote URLs", () => {
    const remote = "origin ssh://git@github.com/org/repo.git (fetch)";
    expect(redactSensitive(remote)).toBe(remote);
  });

  it.each([
    '{"url":"https://example.com","email":"me@example.com"}',
    '["http://a.test","@scope/pkg"]',
    "['http://a.test','@scope/pkg']",
    '<a href="https://example.com">me@example.com</a>',
    "<a href='https://example.com'>me@example.com</a>",
    "`https://example.com`me@example.com",
    String.raw`https://example.com\me@example.com`,
  ])("preserves neighboring data next to a URL in %s", (text) => {
    expect(redactSensitive(text)).toBe(text);
  });

  it("redacts Basic and lowercase bearer credentials, including token-only URL userinfo", () => {
    expect(redactSensitive("Authorization: Basic YmFzZTY0PQ==")).toBe(
      "Authorization: Basic <REDACTED>",
    );
    expect(redactSensitive("authorization: bearer shorttoken")).toBe(
      "authorization: bearer <REDACTED>",
    );
    expect(redactSensitive("bearer abcdefghijklmnopqrstuvwx")).toBe(
      "<REDACTED:bearer>",
    );
    expect(redactSensitive("https://TOKEN@example.test/path")).toBe(
      "https://<REDACTED>@example.test/path",
    );
  });
});
