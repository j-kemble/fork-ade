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
    ["'api.key:ab'cd'", "'api.key=<REDACTED>'"],
    ["'API_KEY=ab'cd' done", "'API_KEY=<REDACTED>' done"],
    ["reexport DB_PASSWORD=two words", "reexport DB_PASSWORD=<REDACTED> words"],
  ])("redacts unquoted values with spaces and apostrophes in %j", (text, expected) => {
    expect(redactSensitive(text)).toBe(expected);
  });

  it.each([
    "next_token=abc page_token=def",
    "continuation_token=abc",
    "cursor_token=abc nextPageToken: def",
    '{"next_token":"abc","nextPageToken":"def","page_token":"g"}',
    "max_tokens=100 prompt_tokens=5 completion_tokens: 7",
    '{"max_tokens":100,"completion_tokens":"7","token_count":3}',
    "token_count=3 tokenCount: 4 token_type=bearer",
    "refresh_token_expires_in=3600",
    "token_url=https://example.com/oauth",
    "session_tokens=150000",
    "tokenizer=bpe bypass=1 compass: north",
    "pass: 5",
    "pass: true",
    "PASS=1",
    "tests 7 pass: 5 fail: 2",
    "pass: 5 fail: 2",
    "pass: 5/10, 98% done",
    '{"pass": 5, "session": 12, "cookie": true}',
    "password=true",
    "  token: null",
    "DB_PASSWORD= && ls",
    "GET /items?token=&page=2",
    "use crate::secrets::load;",
    "list.map(token => token.id)",
    "password: |",
    "secretary=Jane",
    "secretKeyRef: db",
    "pass: 12 failed: 0, skipped: 3",
    "pass: 12 fail: 2",
    "pass: 12345 fail: 12345",
    "tokens: 42",
    "access_tokens=12",
    "run access_tokens=12 fake tail",
    "PREV_PAGE_TOKEN=abc",
    "response.next_token=abc config.max_tokens=5",
    '{"page.next_token":"abc","nextContinuationToken":"def"}',
    "PUBLIC_SIGNING_KEY=abc",
    "VERIFICATION_SIGNING_KEY=abc",
    "SIGNING_KEY_ID=abc ENCRYPTION_KEY_PATH=/x MASTER_KEY_REF=db",
    '{"publicSigningKey":"abc","signingKeyId":"b","masterKeyRef":"c"}',
    "master_keyboard=qwerty",
    "https://api.key:443/x",
    "connect api.key:443",
    "https://db.password:5432/app",
    "pass: 5/10",
    "pass: 98.5%",
    "app.secret.path=/etc/app",
    "PWD=/Users/dev/project",
    "SESSION=main",
    "cookie: chocolate chip",
    "COOKIE=true",
    "SESSION_ID=42",
    "session_id=abc",
    "PHP_SESSION_ID=abc",
    '{"session_id":42,"sessionId":true}',
    '{"passwordless":"yes"}',
    '{"my_session_id":"abc"}',
  ])("keeps the harmless values in %j", (text) => {
    expect(redactSensitive(text)).toBe(text);
  });

  it.each([
    [
      '{"TOKEN_FOO":"abc","token_backup_plan":"def"}',
      '{"TOKEN_FOO":"<REDACTED>","token_backup_plan":"<REDACTED>"}',
    ],
    ["_API_KEY=abc", "_API_KEY=<REDACTED>"],
    ["_SECRET=abc", "_SECRET=<REDACTED>"],
    ["__PASSWORD=abc", "__PASSWORD=<REDACTED>"],
    ["2FA_SECRET=abc", "2FA_SECRET=<REDACTED>"],
    ["x-_API_KEY=abc", "x-_API_KEY=<REDACTED>"],
    ["GH_TOKEN_VALUE=abc", "GH_TOKEN_VALUE=<REDACTED>"],
    ["TOKEN_FOO=abc", "TOKEN_FOO=<REDACTED>"],
    ["pass=1234 fake tail", "pass=<REDACTED>"],
    ["pass: 1234 fake tail", "pass=<REDACTED>"],
    ["pass: 5 fail: 2 hunter2", "pass=<REDACTED>"],
    ["pass=5 fail: 2", "pass=<REDACTED>"],
    ["access_tokens=12 fake tail", "access_tokens=<REDACTED>"],
    ["ACCESS_NEXT_TOKEN=abc", "ACCESS_NEXT_TOKEN=<REDACTED>"],
    ["REFRESH_NEXT_TOKEN=abc", "REFRESH_NEXT_TOKEN=<REDACTED>"],
    ["refresh_next_token=abc", "refresh_next_token=<REDACTED>"],
    ["auth.next_token=abc", "auth.next_token=<REDACTED>"],
    ["ENCRYPTION_KEY=abc", "ENCRYPTION_KEY=<REDACTED>"],
    ["JWT_SIGNING_KEY=abc", "JWT_SIGNING_KEY=<REDACTED>"],
    ["masterKey: abc", "masterKey=<REDACTED>"],
    ["app.encryption.key=abc", "app.encryption.key=<REDACTED>"],
    ["api.key=abc", "api.key=<REDACTED>"],
    ["api.key: abc", "api.key=<REDACTED>"],
    ["api.key:abcsecret", "api.key=<REDACTED>"],
    ["api.key:abc def", "api.key=<REDACTED>"],
    ["db.password:abc def", "db.password=<REDACTED>"],
    ["api.key:123456", "api.key=<REDACTED>"],
    ["pass=12345.67890.11111", "pass=<REDACTED>"],
    ["pass: 12345.67890.11111", "pass=<REDACTED>"],
    ["pass=12345.67890", "pass=<REDACTED>"],
    ["pass: 12345.67890 fail: 2", "pass=<REDACTED>"],
    ["pass: 5 fail: 12345.67890", "pass=<REDACTED>"],
    ["pass: 5/10, 12345.67890 done", "pass=<REDACTED>"],
    ["run stripe.private.key := abc now", "run stripe.private.key=<REDACTED> now"],
    ["process.env.API_KEY=abc", "process.env.API_KEY=<REDACTED>"],
    ["db.password:abc", "db.password=<REDACTED>"],
    ["SESSION_ID=abc", "SESSION_ID=<REDACTED>"],
    ["export COOKIE='a=b; c=d'", "export COOKIE='<REDACTED>'"],
    ["FOO_TOKEN_BAR=abc", "FOO_TOKEN_BAR=<REDACTED>"],
    ["ACCESS_TOKEN_URL=abc", "ACCESS_TOKEN_URL=<REDACTED>"],
    ["VIDEOS_TOKEN=abc", "VIDEOS_TOKEN=<REDACTED>"],
    ["token-a=abc", "token-a=<REDACTED>"],
    ["mytoken=abc", "mytoken=<REDACTED>"],
    ["userToken: 'abc'", "userToken='<REDACTED>'"],
    ["pAssWord=abc", "pAssWord=<REDACTED>"],
    ["access_tokens=abc", "access_tokens=<REDACTED>"],
    ["pass: 123456", "pass=<REDACTED>"],
    ["password=12345", "password=<REDACTED>"],
    ["password=true story", "password=<REDACTED>"],
    ['password := "abc"', 'password="<REDACTED>"'],
    ["DB_PASSWORD=&secret", "DB_PASSWORD=<REDACTED>"],
    ["DB_PASSWORD=;secret", "DB_PASSWORD=<REDACTED>"],
    ["DB_PASSWORD=;&secret;ls", "DB_PASSWORD=<REDACTED>;ls"],
    ["run DB_PASSWORD=&secret now", "run DB_PASSWORD=<REDACTED> now"],
    ["run DB_PASSWORD=;secret now", "run DB_PASSWORD=<REDACTED> now"],
    ["DB_PASSWORD=a&b", "DB_PASSWORD=<REDACTED>"],
    ["DB_PASSWORD=abc&& ls", "DB_PASSWORD=<REDACTED>&& ls"],
    ["DB_PASSWORD=abc|| ls", "DB_PASSWORD=<REDACTED>|| ls"],
    ["DB_PASSWORD=a#b c # note", "DB_PASSWORD=<REDACTED> # note"],
    ["DB_PASSWORD= # note", "DB_PASSWORD= # note"],
    [
      "12:01 DB_PASSWORD=abc connected to db",
      "12:01 DB_PASSWORD=<REDACTED> connected to db",
    ],
    [
      "GET /items?access_token=abc&page=2",
      "GET /items?access_token=<REDACTED>&page=2",
    ],
    [
      String.raw`{"cmd":"API_KEY=\"two words\" run"}`,
      String.raw`{"cmd":"API_KEY=\"<REDACTED>\" run"}`,
    ],
  ])("redacts the secret in %j", (text, expected) => {
    expect(redactSensitive(text)).toBe(expected);
  });

  it.each([
    ['KEY_SECRET="one\ntwo\nthree"\nMODE=dev', 'KEY_SECRET="<REDACTED>"\nMODE=dev'],
    ["DB_PASSWORD='\none\r\ntwo\r\n'\r\nok", "DB_PASSWORD='<REDACTED>'\r\nok"],
    ['run DB_PASSWORD="one\ntwo" now', 'run DB_PASSWORD="<REDACTED>" now'],
    // The next quote opens another value.
    ['DB_PASSWORD="one\nMODE="dev"', 'DB_PASSWORD=<REDACTED>\nMODE="dev"'],
    ['DB_PASSWORD="one\nMODE=""', 'DB_PASSWORD=<REDACTED>\nMODE=""'],
    [
      `DB_PASSWORD="one\n${"x\n".repeat(3000)}"`,
      'DB_PASSWORD="<REDACTED>"',
    ],
  ])("handles the multiline value in %j", (text, expected) => {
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

describe("value boundaries", () => {
  it.each(["|", "|2-", "|-2", ">+", "|2- # credential", ""])(
    "redacts a YAML value after %j up to the next key",
    (header) => {
      const text = `settings:\n  password:${header && ` ${header}`}\n    first line\n\n    second line\n  mode: dev\nafter: kept`;
      expect(redactSensitive(text)).toBe(
        "settings:\n  password: <REDACTED>\n  mode: dev\nafter: kept",
      );
    },
  );

  it("keeps sibling keys, list items and CRLF after a YAML block", () => {
    const text =
      "items:\r\n  - password: >+ # credential\r\n      first\r\n  \r\n      second\r\n    name: kept\r\n  - name: next\r\n";
    expect(redactSensitive(text)).toBe(
      "items:\r\n  - password: <REDACTED>\r\n    name: kept\r\n  - name: next\r\n",
    );
  });

  it("checks the keys of a mapping under a secret name one by one", () => {
    expect(
      redactSensitive(
        "secrets:\n  db:\n    file: ./db.txt\n    password: abc\nvolumes: {}",
      ),
    ).toBe(
      "secrets:\n  db:\n    file: ./db.txt\n    password=<REDACTED>\nvolumes: {}",
    );
    expect(redactSensitive("secret: |\n  user: abc\nmode: dev")).toBe(
      "secret: <REDACTED>\nmode: dev",
    );
  });

  it.each([
    ['"password"', " |2-"],
    ["'password'", ""],
  ])("redacts indented YAML under a quoted key %s", (key, header) => {
    expect(
      redactSensitive(`  - ${key}:${header}\n      first line\n      second line\n    name: kept`),
    ).toBe(`  - ${key}: <REDACTED>\n    name: kept`);
  });

  it("keeps the layout of JSON literals on indented lines", () => {
    const text = '{\n  "pass":\n    123,\n  "password":\n    true,\n  "mode": "dev"\n}';
    expect(redactSensitive(text)).toBe(text);
  });

  it("keeps nested mappings under harmless keys", () => {
    const text =
      "config:\n  nested:\n    mode: dev\n  text: |\n    line one\n    line two";
    expect(redactSensitive(text)).toBe(text);
  });

  it.each([
    ["API_KEY=\"first\nsecond", "API_KEY=<REDACTED>"],
    [
      'API_KEY="first\r\nsecond part\r\nMODE="dev"\r\n[INFO] ready\r\n$ npm start',
      'API_KEY=<REDACTED>\r\nMODE="dev"\r\n[INFO] ready\r\n$ npm start',
    ],
    [
      'API_KEY="first\nsecond\nordinary output resumes here\nnext line',
      "API_KEY=<REDACTED>\nordinary output resumes here\nnext line",
    ],
    [
      'API_KEY="first\nsecond\nserver says "ready"\nmore output',
      'API_KEY=<REDACTED>\nserver says "ready"\nmore output',
    ],
    [
      'API_KEY="first\n  second part\n[INFO] listening on port "9000"\nmore output',
      'API_KEY=<REDACTED>\n[INFO] listening on port "9000"\nmore output',
    ],
    [
      'API_KEY="first\nsecond\nnpm start\nordinary output',
      "API_KEY=<REDACTED>\nnpm start\nordinary output",
    ],
    [
      'API_KEY="first\n\nsecond"\nMODE=dev',
      'API_KEY="<REDACTED>"\nMODE=dev',
    ],
    [
      'API_KEY="first\nFOO=value\nlast"\nMODE=dev',
      'API_KEY="<REDACTED>"\nMODE=dev',
    ],
    [
      `API_KEY="${"a".repeat(5000)}\nlast line"\nMODE=dev`,
      'API_KEY="<REDACTED>"\nMODE=dev',
    ],
    ['API_KEY="first\nlast line"/suffix', 'API_KEY="<REDACTED>"/suffix'],
    [
      String.raw`{"body":"{\"password\":\"first` +
        "\n" +
        String.raw`last line\",\"mode\":\"dev\"}","next":1}`,
      String.raw`{"body":"{\"password\":\"<REDACTED>\",\"mode\":\"dev\"}","next":1}`,
    ],
    [
      String.raw`{"body":"{\"password\":\"first` +
        "\n" +
        'last line","next":1}',
      '{"body":"{\\"password\\":<REDACTED>","next":1}',
    ],
    ['API_KEY="one\nMODE=dev\ntwo,"\nok', 'API_KEY="<REDACTED>"\nok'],
    // A plain quote inside of an escaped value does not end it.
    ['token=\\"one" two\\" now', 'token=\\"<REDACTED>\\" now'],
    ['{"token": \\"one" two\nMODE=dev', '{"token": <REDACTED>\nMODE=dev'],
    ["DB_PASSWORD=correct #horse", "DB_PASSWORD=<REDACTED>"],
    ["DB_PASSWORD=correct #comment", "DB_PASSWORD=<REDACTED>"],
    ["DB_PASSWORD=correct # comment", "DB_PASSWORD=<REDACTED> # comment"],
    // A passphrase may contain the name of a command, so the line is redacted.
    ["DB_PASSWORD=x npm start", "DB_PASSWORD=<REDACTED>"],
    ["DB_PASSWORD=my cat makes noise", "DB_PASSWORD=<REDACTED>"],
    ["run DB_PASSWORD=x npm start", "run DB_PASSWORD=<REDACTED> npm start"],
    ['run DB_PASSWORD="correct horse"', 'run DB_PASSWORD="<REDACTED>"'],
  ])("redacts only the value in case %#", (text, expected) => {
    expect(redactSensitive(text)).toBe(expected);
  });

  it("handles mixed truncated values and long lines in linear time", () => {
    const unit = `API_KEY="${"x".repeat(256)}\nsecret-tail\nMODE=dev\n[INFO] ready\n`;
    const text = unit.repeat(1400);
    const expected = "API_KEY=<REDACTED>\nMODE=dev\n[INFO] ready\n".repeat(1400);
    const start = performance.now();
    const result = redactSensitive(text);
    expect(performance.now() - start).toBeLessThan(1000);
    expect(result).toBe(expected);
  });
});

describe("redaction runtime", () => {
  it.each([
    'password="a" ',
    'password="a ',
    "password='a\n",
    'password=\\"\\" ',
    'password=\\"a ',
    "pass: 5 ",
    "pass: 5\n",
    "password=;",
    "password: | ",
    "password: |\n token: |\n",
    "password=token=",
    "password=a,token:'b ",
    "password= # ",
    '"password":"a',
    '"password":5,',
    '\\"password\\":\\"',
    "\\",
    '"a',
    "TOKEN_",
    "Aa",
    "AB",
    "token-",
    "-----BEGIN PRIVATE KEY-----\n-_",
    "-----BEGIN PRIVATE KEY-----\nab-",
    "-----BEGIN PRIVATE KEY-----\\",
  ])("handles 400k characters of repeated %j in linear time", (unit) => {
    const text = `${unit.repeat(Math.ceil(400_000 / unit.length))}=`;
    const start = performance.now();
    redactSensitive(text);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe("structured JSON values", () => {
  const hidden = "<REDACTED>";
  const redactParsed = (text: string) => JSON.parse(redactSensitive(text));

  it("replaces every leaf and keeps the keys, layout and siblings", () => {
    const value = {
      password: "before",
      note: "public",
      credentials: { id: 7 },
      tokens: ["kept"],
      access_tokens: [["a", 1], { "b, ]": -2.5e3, c: [true, null, {}] }, []],
      secret: { 'quo"te': 'x"]}', path: "C:\\", deep: { list: ["{"] }, e: "" },
      count: [1, 2],
      api_key: "after",
    };
    const expected = {
      ...value,
      password: hidden,
      access_tokens: [
        [hidden, hidden],
        { "b, ]": hidden, c: [hidden, hidden, {}] },
        [],
      ],
      secret: {
        'quo"te': hidden,
        path: hidden,
        deep: { list: [hidden] },
        e: hidden,
      },
      api_key: hidden,
    };
    for (const indent of [undefined, 2, "\t"]) {
      const text = JSON.stringify(value, null, indent);
      expect(redactSensitive(text)).toBe(
        JSON.stringify(expected, null, indent),
      );
      // The same document as a string in another one, and once more.
      let nested = JSON.stringify({ line: text, n: 1 }, null, indent);
      expect(JSON.parse(redactParsed(nested).line)).toEqual(expected);
      nested = JSON.stringify([nested, "public"]);
      const [inner, sibling] = redactParsed(nested);
      expect(JSON.parse(JSON.parse(inner).line)).toEqual(expected);
      expect(sibling).toBe("public");
    }
  });

  it.each([
    ['{"token" : [ 1 ,\n "a" ]}', '{"token" : [ "<REDACTED>" ,\n "<REDACTED>" ]}'],
    ['{"secret": {}, "token": [ ]}', '{"secret": {}, "token": [ ]}'],
    ["{'token': ['a', None, 5]}", "{'token': ['<REDACTED>', '<REDACTED>', '<REDACTED>']}"],
    [
      "['secret' => ['user' => 'a', 'b']]",
      "['secret' => ['user' => '<REDACTED>', '<REDACTED>']]",
    ],
    [
      '{"secret": {id: 5, url: http://a:b@c/d x, }}',
      '{"secret": {id: "<REDACTED>", url: "<REDACTED>", }}',
    ],
    [
      String.raw`log "{\"token\":[\"a\\\"]\",7]}" password=abc x`,
      String.raw`log "{\"token\":[\"<REDACTED>\",\"<REDACTED>\"]}" password=<REDACTED> x`,
    ],
    [
      'DB_PASSWORD="x" {"token":["a"]} run API_KEY=abc now',
      'DB_PASSWORD="<REDACTED>" {"token":["<REDACTED>"]} run API_KEY=<REDACTED> now',
    ],
    ['{"secret":{"DB_PASSWORD=abc":1}}', '{"secret":{"DB_PASSWORD=<REDACTED>":"<REDACTED>"}}'],
    [
      `{"secret":{'{"token":"abc"}' => 1}}`,
      '{"secret":{"<REDACTED>" => "<REDACTED>"}}',
    ],
    [
      `{"tokens":{"a":1},"auth_tokens":{"sk-${"a".repeat(24)}":1}}`,
      '{"tokens":{"a":1},"auth_tokens":{"<REDACTED:openai-key>":"<REDACTED>"}}',
    ],
  ])("handles %s", (text, expected) => {
    expect(redactSensitive(text)).toBe(expected);
  });

  it("redacts what follows a cut off or malformed structure", () => {
    const text = '{"n":1,"secret":{"a":["zqzq",{"b":"zqzq"}],"c":"zqzq"}}';
    const inner = text.indexOf("zqzq");
    for (let end = inner; end < text.length; end++) {
      const out = redactSensitive(text.slice(0, end));
      expect(out).not.toMatch(/[zq]/);
      expect(out.startsWith('{"n":1,"secret":{"a":[')).toBe(true);
    }
    for (const broken of [
      '{"secret":["a"} s3cr "s3cr"',
      '{"secret":{"a":[1}, s3cr]} s3cr',
      '{"secret":["a" s3cr: "s3cr", @@ s3cr',
      `{"secret":["a", don't s3cr] s3cr`,
    ])
      expect(redactSensitive(broken)).not.toContain("s3cr");
  });

  it("ends a cut off structure with the string around it", () => {
    const line = '{"secret":["s3cr",{"a":"s3cr';
    for (const cut of [line, `${line}"}}`, '{"secret":["a",']) {
      const out = redactParsed(JSON.stringify({ line: cut, token_id: "kept" }));
      expect(out.line).not.toContain("s3cr");
      expect(out.token_id).toBe("kept");
    }
  });

  it("leaves text that looks like its placeholders alone", () => {
    const fake = "\ufdd00\ufdd1 \ufdd09\ufdd1";
    expect(redactSensitive(fake)).toBe(fake);
    expect(redactSensitive(`${fake} {"token":["a"]}`)).toBe(
      `${fake} {"token":["<REDACTED>"]}`,
    );
    expect(redactSensitive('\ufdd0\ufdd00\ufdd1 {"token":["a"]}')).toBe(
      '\ufdd0\ufdd00\ufdd1 {"token":["<REDACTED>"]}',
    );
    expect(redactSensitive('\ufdd0{"token":["a"]}')).toBe(
      '\ufdd0{"token":["<REDACTED>"]}',
    );
    expect(redactSensitive('{"token":{"\ufdd00\ufdd1":"secret"}}')).toBe(
      '{"token":{"\ufdd00\ufdd1":"<REDACTED>"}}',
    );
  });

  const size = 160_000;
  const fill = (unit: string) => unit.repeat(Math.ceil(size / unit.length));
  it.each([
    ["dense leaves", `{"secret":[${fill("1,")}2]}`],
    ["string leaves", `{"secret":{${fill('"a":"b",')}"c":1}}`],
    ["deep nesting", `{"secret":${"[".repeat(size / 2)}${"]".repeat(size / 2)}}`],
    ["nested secret keys", fill('{"secret":')],
    ["short containers", fill('{"token":["a"]},')],
    ["nonnumeric candidates", fill('"token":x,')],
    ["weak near misses", fill('"pass":12345,')],
    ["long weak numbers", `"pass":${fill("1.")}`],
    ["escaped containers", fill(String.raw`{\"token\":[\"a\"]},`)],
    ["escaped cut off containers", fill(String.raw`"{\"token\":[\"a",`)],
    ["cut off containers", fill('{"token":["a')],
    ["mismatched containers", fill('{"token":[}')],
    ["backslashes", `{"token":["${"\\".repeat(size)}`],
    ["dotted names", fill("a.token.")],
    ["dotted assignments", fill("api.key=a ")],
    ["pagination names", `${fill("next_page_")}x_token=a`],
    ["test summaries", `pass: 5${fill(" fail: 2")} x`],
    ["sentinel placeholders", `${fill("\ufdd00\ufdd1")}{"token":["a"]}`],
  ])("handles %s in linear time", (_label, text) => {
    const start = performance.now();
    redactSensitive(text);
    expect(performance.now() - start).toBeLessThan(400);
  });
});

describe("structures under names that only hint at a credential", () => {
  it.each([
    [
      '{"custom_key":[123456789012, 42, "hunter2Xy9", "main"]}',
      '{"custom_key":["<REDACTED>", 42, "<REDACTED>", "main"]}',
    ],
    [
      '{"custom_key":{"a":"hunter2Xy9","b":{"c":["main","hunter2Xy9"]},"d":true},"e":"hunter2Xy9"}',
      '{"custom_key":{"a":"<REDACTED>","b":{"c":["main","<REDACTED>"]},"d":true},"e":"hunter2Xy9"}',
    ],
    [
      '{"custom_key":{"password":"abc","pass":12,"dbPass":1234567,"access_tokens":3,"token":5,"secret":null}}',
      '{"custom_key":{"password":"<REDACTED>","pass":12,"dbPass":"<REDACTED>","access_tokens":3,"token":"<REDACTED>","secret":null}}',
    ],
    [
      '{"custom_key":{"password":{"a":["b",1]},"pwd":"/home/me/app1234","x":""}}',
      '{"custom_key":{"password":{"a":["<REDACTED>","<REDACTED>"]},"pwd":"/home/me/app1234","x":""}}',
    ],
    // Names that the search for quoted keys does not cover.
    [
      '{"custom_key":{"my password":"abc","my secret":{"a":"b"},"my pass":7,"my token":true}}',
      '{"custom_key":{"my password":"<REDACTED>","my secret":{"a":"<REDACTED>"},"my pass":7,"my token":true}}',
    ],
    ['{"custom_key":{token:["a"], b:1}}', '{"custom_key":{token=<REDACTED> b:1}}'],
    [
      "['custom_key' => ['a' => 'hunter2Xy9', 'main', 'hunter2Xy9']]",
      "['custom_key' => ['a' => '<REDACTED>', 'main', '<REDACTED>']]",
    ],
    ['{"custom_key":["DB_PASSWORD=abc"]}', '{"custom_key":["DB_PASSWORD=<REDACTED>"]}'],
    [
      '{"custom_key":["Authorization: Bearer shorttoken"]}',
      '{"custom_key":["Authorization: Bearer <REDACTED>"]}',
    ],
    [
      String.raw`{"custom_key":["{\"password\": \"abc\"}"]}`,
      String.raw`{"custom_key":["{\"password\": \"<REDACTED>\"}"]}`,
    ],
    [
      String.raw`{"custom_key":["{\"b_key\": [\"123456789012\", \"main\"]}", "main"]}`,
      String.raw`{"custom_key":["{\"b_key\": [\"<REDACTED>\", \"main\"]}", "main"]}`,
    ],
    [
      `{"custom_key":["{'b_key': ['123456789012', 'main']}", "hunter2Xy9"]}`,
      `{"custom_key":["{'b_key': ['<REDACTED>', 'main']}", "<REDACTED>"]}`,
    ],
    [
      String.raw`log "{\"custom_key\":[\"hunter2Xy9\",123456789012]}" done`,
      String.raw`log "{\"custom_key\":[\"<REDACTED>\",\"<REDACTED>\"]}" done`,
    ],
    [
      '\ufdd0 {"custom_key":["\ufdd00\ufdd1",{"token":["a"]},"hunter2Xy9"]}',
      '\ufdd0 {"custom_key":["\ufdd00\ufdd1",{"token":["<REDACTED>"]},"<REDACTED>"]}',
    ],
    // The structure in the redacted value never makes it to the output.
    [
      String.raw`${"\ufdd0"} {"custom_key":["hunter2Xy9 {\"token\":[\"a\"]}"]}`,
      `\ufdd0 {"custom_key":["<REDACTED>"]}`,
    ],
    ['{"custom_key":{"DB_PASSWORD=abc":1}}', '{"custom_key":{"DB_PASSWORD=<REDACTED>":"<REDACTED>"}}'],
  ])("redacts only what looks like a credential in %s", (text, expected) => {
    expect(redactSensitive(text)).toBe(expected);
  });

  it.each([
    ['{"custom_key":["main","hunter2Xy9', '{"custom_key":["main",<REDACTED>'],
    [
      '{"custom_key":["hunter2Xy9\n[INFO] request abc12345 done',
      '{"custom_key":[<REDACTED>\n[INFO] request abc12345 done',
    ],
    [
      '{"custom_key":["hunter2Xy9"}\nrequest "abc12345" done',
      '{"custom_key":["<REDACTED>"}\nrequest "abc12345" done',
    ],
    [
      '{"custom_key":["hunter2Xy9",\n[INFO] request abc12345 done',
      '{"custom_key":["<REDACTED>",\n[INFO] request abc12345 done',
    ],
    [
      '{"custom_key":["hunter2Xy9",\nrequest abc12345 done',
      '{"custom_key":["<REDACTED>",\nrequest abc12345 done',
    ],
    [
      String.raw`{"line":"{\"custom_key\":[\"hunter2Xy9","id":"abc12345"}`,
      String.raw`{"line":"{\"custom_key\":[<REDACTED>","id":"abc12345"}`,
    ],
  ])("stops where the structure in %j breaks off", (text, expected) => {
    expect(redactSensitive(text)).toBe(expected);
  });

  const nestedBlocks = Array.from(
    { length: 850 },
    (_, depth) => `${" ".repeat(depth)}token: |\n`,
  ).join("");
  const fill = (unit: string) =>
    unit.repeat(Math.ceil(400_000 / unit.length));
  it.each([
    ["leaves", `{"custom_key":[${fill('"hunter2Xy9",1,')}2]}`],
    ["objects", `{"custom_key":[${fill('{"a":"b"},')}2]}`],
    ["deep nesting", `{"custom_key":${"[".repeat(200_000)}${"]".repeat(200_000)}}`],
    ["nested hints", fill('{"custom_key":')],
    ["mixed quotes", fill(`{"custom_key":{'my_key':`)],
    ["nested secrets", `{"custom_key":[${fill('{"token":["a"]},')}2]}`],
    ["mismatched containers", fill('{"custom_key":[}')],
    ["cut off strings", fill('{"custom_key":["a\n')],
    ["cut off strings of the other kind", fill(`{'custom_key':["a\n`)],
    ["cut off containers", fill('{"custom_key":["a",')],
    ["escaped containers", fill(String.raw`{\"custom_key\":[\"a\"]},`)],
    ["escaped containers in a leaf", `{"custom_key":["${fill(String.raw`{\"b_key\": [\"a`)}"]}`],
    ["blanks", `{"custom_key":[${fill(" ")}`],
    ["nested YAML blocks", `password="\n${nestedBlocks}"`],
    ["backslashes", `{"custom_key":["${fill("\\")}`],
    [
      "distinct keys",
      Array.from(
        { length: 6_000 },
        (_, i) =>
          `{"db${i}_password":"a 'token${i}':'b","app${i}_key":["hunter2Xy9 'c${i}':'d"],"n${i}":1}\n`,
      ).join(""),
    ],
    ["mappings", fill('custom_key: {"token":"abc","user":"bob"}\n')],
  ])("handles %s in linear time", (_label, text) => {
    const start = performance.now();
    redactSensitive(text);
    expect(performance.now() - start).toBeLessThan(1000);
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

  it.each([
    ["base64url lines", "\nabc-DEF_123\n-_x9\nplain text", "\nplain text"],
    ["a cut off first line", "\nMIIE", ""],
    ["a short first line and an ellipsis", "\nMIIE... [cut]", "... [cut]"],
    ["a short first line and prose", "\nMIIEvQ was cut", " was cut"],
    ["a base64url tail before prose", `\n${line}\nabCD-1234_efGH567 is the end`, " is the end"],
    ["a YAML separator", `\n${line}\n---\nkind: x`, "\n---\nkind: x"],
    ["an error code", `\n${line}\nERR_MODULE_NOT_FOUND_1 x`, "\nERR_MODULE_NOT_FOUND_1 x"],
    ["a flag", `\n${line}\n--max-old-space-size=4096`, "\n--max-old-space-size=4096"],
    [
      "another secret",
      `\n${line}\nAWS_SECRET_ACCESS_KEY=abc`,
      "\nAWS_SECRET_ACCESS_KEY=<REDACTED>",
    ],
  ])("ends truncated armor at %s", (_label, body, rest) => {
    expect(redactSensitive(`-----BEGIN PRIVATE KEY-----${body}`)).toBe(
      `${marker}${rest}`,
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
    "dbPassword",
    "mySecret",
    "userToken",
    "newPassword",
    "myApiKey",
    "accessKey",
    "privateKey",
    "OPENAI_API_KEY",
    "_token",
    "tokenValue",
    "pass",
    "dbPass",
    "cookie",
    "session",
    "ACCESS_NEXT_TOKEN",
    "REFRESH_NEXT_TOKEN",
    "refresh_next_token",
    "encryption_key",
    "encryptionKey",
    "jwtSigningKey",
    "MASTER_KEY",
    "api.key",
    "private.key",
    "password_backup",
    "apiKeyBak",
    "password1",
    "dbPassword2",
    "session_id",
    "sessionId",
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
    [`{"password": ""}`, `{"password": ""}`],
    [`{"pass": 1234567}`, `{"pass": "<REDACTED>"}`],
    [`{"n":1,"password":"cut off`, `{"n":1,"password":<REDACTED>`],
    [`['password' => 'abc']`, `['password' => '<REDACTED>']`],
    [
      String.raw`{"body":"{\"password\":\"a \\\"b\",\"n\":1}"}`,
      String.raw`{"body":"{\"password\":\"<REDACTED>\",\"n\":1}"}`,
    ],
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

describe("name classification", () => {
  it.each([
    ["SESSION=hunter2Xy9", "SESSION=<REDACTED>"],
    ["SESSION=s9f8a7b6c5d4e3f2a1b0", "SESSION=<REDACTED>"],
    ["SESSION=AbCdEfGhIjKlMnOpQrStUv", "SESSION=<REDACTED>"],
    ["PWD=hunter2Xy9", "PWD=<REDACTED>"],
    ["PWD=MyS3cr3tP@ss!", "PWD=<REDACTED>"],
    ['{"pwd":"MyS3cr3tP@ss!"}', '{"pwd":"<REDACTED>"}'],
    ["myCookie=hunter2Xy9", "myCookie=<REDACTED>"],
    ["myCookie=sid_9f8a7b6c5d4e3f2a", "myCookie=<REDACTED>"],
    ['myCookie="foo=1; sid=hunter2Xy9"', 'myCookie="<REDACTED>"'],
    ["session_id=hunter2Xy9", "session_id=<REDACTED>"],
    ["session_id=sess_9f8a7b6c5d4e3f2a", "session_id=<REDACTED>"],
    ["FOO_KEY=hunter2Xy9", "FOO_KEY=<REDACTED>"],
    ["FOO_KEY=k_9f8a7b6c5d4e3f2a", "FOO_KEY=<REDACTED>"],
    ["DEPLOY_KEY=hunter2Xy9", "DEPLOY_KEY=<REDACTED>"],
    ["DEPLOY_KEY=dk_9f8a7b6c5d4e3f2a", "DEPLOY_KEY=<REDACTED>"],
    ["SSH_KEY=hunter2Xy9", "SSH_KEY=<REDACTED>"],
    ["SSH_KEY=ssh_priv_9f8a7b6c5d4e", "SSH_KEY=<REDACTED>"],
    ["STRIPE_KEY=hunter2Xy9", "STRIPE_KEY=<REDACTED>"],
    ['{"custom_key":"hunter2Xy9"}', '{"custom_key":"<REDACTED>"}'],
    ['{"custom_key":"ck_9f8a7b6c5d4e3f2a"}', '{"custom_key":"<REDACTED>"}'],
    ['{"custom_key":"AbCdEfGhIjKlMnOpQrStUv"}', '{"custom_key":"<REDACTED>"}'],
    ['{"TOKEN_FOO":"hunter2Xy9"}', '{"TOKEN_FOO":"<REDACTED>"}'],
    ['{"TOKEN_FOO":"tok_9f8a7b6c5d4e3f2a"}', '{"TOKEN_FOO":"<REDACTED>"}'],
    ['{"password_hash":"hunter2Xy9"}', '{"password_hash":"<REDACTED>"}'],
    [
      '{"password_hash":"$2b$12$abcdefghijklmnopqrstuv"}',
      '{"password_hash":"<REDACTED>"}',
    ],
    ['{"token2":"hunter2Xy9"}', '{"token2":"<REDACTED>"}'],
    ['{"token2":"tok_9f8a7b6c5d4e3f2a"}', '{"token2":"<REDACTED>"}'],
    ['{"my_session_id":"hunter2Xy9"}', '{"my_session_id":"<REDACTED>"}'],
    [
      '{"my_session_id":"sess_9f8a7b6c5d4e3f2a"}',
      '{"my_session_id":"<REDACTED>"}',
    ],
    ["DBPASS=hunter2Xy9", "DBPASS=<REDACTED>"],
    ["DBPASS=p@ssw0rd_9f8a7b6c", "DBPASS=<REDACTED>"],
    ["TOKENVALUE=hunter2Xy9", "TOKENVALUE=<REDACTED>"],
    ["TOKENVALUE=tok_9f8a7b6c5d4e3f2a", "TOKENVALUE=<REDACTED>"],
    [
      "TOKEN-a-b-c-d-e-f-g-h-i=hunter2Xy9",
      "TOKEN-a-b-c-d-e-f-g-h-i=<REDACTED>",
    ],
    [
      "TOKEN-a-b-c-d-e-f-g-h-i=tok_9f8a7b6c5d4e3f2a",
      "TOKEN-a-b-c-d-e-f-g-h-i=<REDACTED>",
    ],
    ["SECRET_KEY_ID=abc", "SECRET_KEY_ID=<REDACTED>"],
    ["API_KEY_ID=abc", "API_KEY_ID=<REDACTED>"],
    ["PASSWORD_FILE=/etc/pw", "PASSWORD_FILE=<REDACTED>"],
    ["SECRET_PATH=/etc/secret", "SECRET_PATH=<REDACTED>"],
    ["PRIVATE_KEY_PATH=/etc/key", "PRIVATE_KEY_PATH=<REDACTED>"],
    ["api_key_name=my_key", "api_key_name=<REDACTED>"],
    ["PGPASS=p@ssw0rd_9f8a7b6c", "PGPASS=<REDACTED>"],
    ["DB_PWD=/not/a/cwd/secret", "DB_PWD=<REDACTED>"],
    [
      '{"pwd":"/home/me/app","db_pwd":"/not/a/cwd"}',
      '{"pwd":"/home/me/app","db_pwd":"<REDACTED>"}',
    ],
    ["PWD=~s3cr3tpass", "PWD=<REDACTED>"],
    ["PWD=.s3cr3tpass", "PWD=<REDACTED>"],
    ["PWD=p@ss/w0rd_9f8a", "PWD=<REDACTED>"],
    [
      "PWD=/home/me/app API_KEY=k_9f8a7b6c",
      "PWD=/home/me/app API_KEY=<REDACTED>",
    ],
    ["PASSPHRASE=correct-horse-battery-staple", "PASSPHRASE=<REDACTED>"],
    [
      "SSH_KEY_PASSPHRASE=correct-horse-battery-staple",
      "SSH_KEY_PASSPHRASE=<REDACTED>",
    ],
    ["JSESSIONID=9F8A7B6C5D4E3F2A1B0C", "JSESSIONID=<REDACTED>"],
    ["APIKEY=k_9f8a7b6c5d4e3f2a", "APIKEY=<REDACTED>"],
    ["SSHKEY=ssh_priv_9f8a7b6c5d4e", "SSHKEY=<REDACTED>"],
    ["DEPLOYKEY=dk_9f8a7b6c5d4e3f2a", "DEPLOYKEY=<REDACTED>"],
    ["MYCOOKIE=sid_9f8a7b6c5d4e3f2a", "MYCOOKIE=<REDACTED>"],
    ["bypass_token=tok_9f8a7b6c5d4e", "bypass_token=<REDACTED>"],
    ["compass_api_key=k_9f8a7b6c5d4e", "compass_api_key=<REDACTED>"],
    ["PUBLIC_KEY_SECRET=s3cr3t_9f8a7b6c", "PUBLIC_KEY_SECRET=<REDACTED>"],
    ["primary_key_secret=s3cr3t_9f8a7b6c", "primary_key_secret=<REDACTED>"],
    [
      "a.b.c.d.e.f.g.h.i.API_KEY=k_9f8a7b6c5d4e",
      "a.b.c.d.e.f.g.h.i.API_KEY=<REDACTED>",
    ],
    [
      '{"DBPASS":"p@ssw0rd_9f8a","TOKENVALUE":"tok_9f8a7b6c","DEPLOY_KEY":"dk_9f8a7b6c"}',
      '{"DBPASS":"<REDACTED>","TOKENVALUE":"<REDACTED>","DEPLOY_KEY":"<REDACTED>"}',
    ],
    ['{"passcode":"948271"}', '{"passcode":"<REDACTED>"}'],
    ["SESSION=123456789012", "SESSION=<REDACTED>"],
    ['{"session_id":"123456789012"}', '{"session_id":"<REDACTED>"}'],
    ['{"custom_key":123456789012}', '{"custom_key":"<REDACTED>"}'],
    ['myCookie="foo=1; sid=123456789012"', 'myCookie="<REDACTED>"'],
    ["passwordx=abc", "passwordx=<REDACTED>"],
    ["pass123abc=abc", "pass123abc=<REDACTED>"],
    ["dbpass123abc=abc", "dbpass123abc=<REDACTED>"],
    ["passwd123abc=abc", "passwd123abc=<REDACTED>"],
    ["pwd123abc=abc", "pwd123abc=<REDACTED>"],
    ['{"password1x":"b"}', '{"password1x":"<REDACTED>"}'],
    ['{"passwordx":"b"}', '{"passwordx":"<REDACTED>"}'],
    ['{"pass123abc":"abc"}', '{"pass123abc":"<REDACTED>"}'],
    ['{"dbpass123abc":"abc"}', '{"dbpass123abc":"<REDACTED>"}'],
    ['{"passwd123abc":"abc"}', '{"passwd123abc":"<REDACTED>"}'],
  ])("redacts secret name in %s", (text, expected) => {
    expect(redactSensitive(text)).toBe(expected);
  });

  it.each([
    "PWD=/home/me/app",
    "PWD=/Users/dev/project",
    "PWD=~/projects/app",
    "PWD=~",
    String.raw`PWD=C:\Users\me\app`,
    "PWD=C:/Users/me/app",
    String.raw`PWD=\\fileserver\share\app`,
    "PWD=./subdir",
    "PWD=../parent",
    'PWD="/home/me/my app"',
    "process.env.PWD=/home/me/app",
    '{"pwd":"/home/me/app"}',
    String.raw`{"pwd":"C:\\Users\\me\\app"}`,
    '{"pwd":"~/projects/app"}',
    "OLDPWD=/home/me/prev",
    "OLDPWD=previous_dir_value",
    "primary_key=user_id",
    "foreign_key=account_id",
    "cache_key=user:123",
    "sort_key=created_at",
    "shortcut_key=Cmd+K",
    '{"key":"theme","value":"dark"}',
    "key_name=Escape key_code=27 key_type=string",
    '{"primary_key":"id","foreign_key":"org_id"}',
    '{"primaryKey":"id","foreignKey":"org_id"}',
    "PUBLIC_KEY=ssh-ed25519_AAAAC3Nza",
    "SSH_PUBLIC_KEY=ssh-ed25519_AAAAC3Nza",
    '{"public_key":"pk_public_cert_data"}',
    "DEPLOY_KEY_ID=dk_id_42",
    "SSH_KEY_ID=ssh_id_99",
    "SSH_KEY_PATH=/home/me/.ssh/id_ed25519",
    '{"api_key_id":"kid_12345","sshKeyId":"ssh_id_99"}',
    "token_count=42",
    "token_limit=8192",
    "max_tokens=4096",
    "tokens_used=350",
    "next_token=cursor_abc123",
    "page_token=page_xyz789",
    "compass=north",
    "bypass=enabled",
    "monkey=wrench",
    "keyboard=qwerty",
    "passenger=alice",
    "tokenizer=cl100k_base",
    "donkey=kong turkey=bird hockey=ice whiskey=rye",
    "keyword=const keymap=vim keyframe=fade",
    "obsession=chess possession=ball",
    '{"sessions":["main","dev"]}',
    "SESSION_TIMEOUT=30m COOKIE_DOMAIN=example.com COOKIE_SAME_SITE=lax",
    '{"compass":"north","bypass":"enabled","monkey":"wrench","keyboard":"qwerty","passenger":"alice","tokenizer":"cl100k_base"}',
    "SESSION=true",
    "SESSION=42",
    "session_id=7",
    "myCookie=false",
    '{"session":12,"myCookie":false,"my_session_id":99}',
    "function foo(session: Session) {}",
    "const cookie: Cookie = x",
    "session: started",
    "Session: connected to host",
    "tmux session: main",
    "DESKTOP_SESSION=hyprland",
    "XDG_SESSION_CLASS=user",
    "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus",
    "config_key=theme",
    "s3_key=a/b.txt",
    "registry_key=HKLM",
    "idempotency_key=abc",
    '{"object_key":"a/b.txt"}',
    "session_id=2026-12-25T20:32:49Z",
    "SESSION=2026-12-25",
    '{"passenger":"a","passport":"b","bypass":"c","compass":"d"}',
    '{"password_less":"yes","isPasswordless":"no"}',
    "custom_key=https://example.com/v1/items/123",
    "const x = { session: getSession1(id) }",
  ])("keeps harmless name or value in %j", (text) => {
    expect(redactSensitive(text)).toBe(text);
  });

  it.each([
    ['{password:false,token:"a b"}', "{password=<REDACTED>}"],
    ['{pass1a:x, dbPass:"a b", mode:"dev"}', '{pass1a=<REDACTED> dbPass="<REDACTED>", mode:"dev"}'],
    [`{"password":"a 'token': 'b" c', "d":1}`, `{"password":"<REDACTED>"<REDACTED>, "d":1}`],
    [
      `{"password":"a 'token':'b","user":"O'Neil"}`,
      `{"password":"<REDACTED>","user":"O'Neil"}`,
    ],
    [
      `{"password":"a 'token':{'b","user":"O'Neil","pin_password":1234,"d":1}`,
      `{"password":"<REDACTED>","user":"O'Neil","pin_password":"<REDACTED>","d":1}`,
    ],
    [
      `{"custom_key":["hunter2Xy9 'token':'b", "main"],"user":"O'Neil"}`,
      `{"custom_key":["<REDACTED>", "main"],"user":"O'Neil"}`,
    ],
    [
      `{'secret':{'a':'b "token":"c'}}\n{password:"d e", user:"bob"}`,
      `{'secret':{'a':'<REDACTED>'}}\n{password="<REDACTED>", user:"bob"}`,
    ],
    [
      `{'custom_key':[{'secret':{'a':'b "token":"c'}}]}\n{password:"d e"}`,
      `{'custom_key':[{'secret':{'a':'<REDACTED>'}}]}\n{password="<REDACTED>"}`,
    ],
    [
      `{'secret':['a "token":"b'], \\'c':1}\n{password:"d e"}`,
      `{'secret':['<REDACTED>'], \\'c':1}\n{password="<REDACTED>"}`,
    ],
    [
      `{"a":"b 'token':'","c":"d 'secret':'"}\n{password:'e f'}`,
      `{"a":"b 'token':'<REDACTED>'secret':'"}\n{password='<REDACTED>'}`,
    ],
    ['{"password":"a "token":"b"}', '{"password":"<REDACTED>"token":"<REDACTED>"}'],
    [`password="a token='b", user="O'Neil"`, `password="<REDACTED>", user="O'Neil"`],
    ['custom_key: {"token":"abc","user":"bob"}', 'custom_key: {"token":"<REDACTED>","user":"bob"}'],
    [
      'custom_key: {"token":["abc"],"user":"bob"}',
      'custom_key: {"token":["<REDACTED>"],"user":"bob"}',
    ],
    ['custom_key: {"token":"abc","a":"hunter2Xy9"}', "custom_key=<REDACTED>"],
    ['custom_key={"token":{"hunter2Xy9":1}}', "custom_key=<REDACTED>"],
    ['custom_key={"token":"abc","hunter2Xy9":"ok"}', "custom_key=<REDACTED>"],
    ['custom_key={"hunter2Xy9":"ok"}', "custom_key=<REDACTED>"],
    ['custom_key=["abcdefghijklmnop"]', "custom_key=<REDACTED>"],
    ['custom_key={"token":"abc","a":{"hunter2Xy9":1},"a":2}', "custom_key=<REDACTED>"],
    ['custom_key={"token":"abc","a":"b abcdefghijklmnopqrstu"}', "custom_key=<REDACTED>"],
    ['custom_key={"token":"abc","a":"b\\nc 1"}', 'custom_key={"token":"<REDACTED>","a":"b\\nc 1"}'],
    [
      'custom_key: {"token":["abc"],"user":"\ufdd0"}',
      'custom_key: {"token":["<REDACTED>"],"user":"\ufdd0"}',
    ],
    [
      'custom_key: {"token":"abc","a":"b c_key=abcdefghijklmnopqrstu"}',
      "custom_key=<REDACTED>",
    ],
    ['custom_key: {"token":"abc","my password":"b"}', "custom_key=<REDACTED>"],
    [`custom_key: {"token":"abc",'user':"bob"}`, "custom_key=<REDACTED>"],
    ['custom_key: {"token":"abc","user":"bob"', "custom_key=<REDACTED>"],
    [
      'password: "a\ntoken: >\n  b"\n  c\nmode: dev',
      'password="<REDACTED>"\nmode: dev',
    ],
    [
      "custom_key: |\n  {'token': ['abc'], 'a': 1}\n  more text\nmode: dev",
      "custom_key: <REDACTED>\nmode: dev",
    ],
  ])("redacts the value of a name inside another value in %j", (text, expected) => {
    expect(redactSensitive(text)).toBe(expected);
  });

  it.each([
    [
      "long segmented secret",
      `TOKEN-${"a-".repeat(80_000)}b=secret_val`,
      `TOKEN-${"a-".repeat(80_000)}b=<REDACTED>`,
    ],
    [
      "long segmented trailing secret",
      `${"a-".repeat(80_000)}TOKEN=secret_val`,
      `${"a-".repeat(80_000)}TOKEN=<REDACTED>`,
    ],
    [
      "repeated harmless key prefixes",
      `${"primary_key_".repeat(15_000)}x=kept`,
      `${"primary_key_".repeat(15_000)}x=kept`,
    ],
    [
      "repeated prefixes ending in token_count",
      `${"foo_".repeat(30_000)}token_count=5`,
      `${"foo_".repeat(30_000)}token_count=5`,
    ],
    [
      "repeated token words ending in count",
      `${"token_".repeat(30_000)}count=5`,
      `${"token_".repeat(30_000)}count=<REDACTED>`,
    ],
    [
      "long harmless hint prose",
      `Session: ${"word ".repeat(32_000)}end`,
      `Session: ${"word ".repeat(32_000)}end`,
    ],
  ])("handles %s in linear time", (_label, text, expected) => {
    const start = performance.now();
    const result = redactSensitive(text);
    expect(performance.now() - start).toBeLessThan(400);
    expect(result).toBe(expected);
  });
});
