// Writes THIRD_PARTY_NOTICES.md, which ships in every bundle.
// `pnpm notices` regenerates it; `pnpm notices --check` fails if it is stale.

import { execFileSync } from "node:child_process";
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  bundledBuildTools,
  copyrightOverrides,
  sharedTexts,
  vendored,
  webview2Loader,
} from "./third-party-vendored.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outFile = join(root, "THIRD_PARTY_NOTICES.md");

const RUST_TARGETS = [
  "aarch64-apple-darwin",
  "x86_64-apple-darwin",
  "x86_64-unknown-linux-gnu",
  "aarch64-unknown-linux-gnu",
  "x86_64-pc-windows-msvc",
  "aarch64-pc-windows-msvc",
];

const ALLOWED = new Set([
  "0BSD",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "BSL-1.0",
  "CC0-1.0",
  "CDLA-Permissive-2.0",
  "ISC",
  "MIT",
  "MIT-0",
  "MPL-2.0",
  "OFL-1.1",
  "Unicode-3.0",
  "Unlicense",
  "Zlib",
]);

const MIT_BODY = `Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

const read = (path) => readFileSync(path, "utf8").replace(/\r\n?/g, "\n");
const flat = (text) =>
  text
    .replace(/[“”‘’']/g, '"')
    .replace(/\s+/g, " ")
    .trim();

const apacheText = read(join(root, "LICENSE")).trim();

// SPDX: true when every AND operand has at least one acceptable OR alternative.
function acceptable(expression) {
  const tokens = expression
    .replaceAll("/", " OR ")
    .replace(/ WITH [\w.-]+/g, "")
    .match(/\(|\)|[\w.+-]+/g);
  let at = 0;
  const atom = () => {
    if (tokens[at] !== "(") return ALLOWED.has(tokens[at++]);
    at++;
    const value = either();
    at++;
    return value;
  };
  const both = () => {
    let value = atom();
    while (tokens[at] === "AND") {
      at++;
      value = atom() && value;
    }
    return value;
  };
  const either = () => {
    let value = both();
    while (tokens[at] === "OR") {
      at++;
      value = both() || value;
    }
    return value;
  };
  return either();
}

const isLicenseName = (name) =>
  /^(un)?(licen[cs]e|copying|copyright|notice)/i.test(name) &&
  !/\.(c?js|mjs|ts|json|rs|map|spdx)$/i.test(name);

function licenseFiles(dir) {
  return readdirSync(dir)
    .filter(isLicenseName)
    .sort()
    .flatMap((name) => {
      const path = join(dir, name);
      if (!statSync(path).isDirectory()) return [path];
      return readdirSync(path)
        .sort()
        .map((child) => join(path, child));
    });
}

// Case matters: lowercase "(c)" and "copyright" also open ordinary clauses.
const COPYRIGHT_LINE =
  /^\s*(Copyright\s+(\([cC]\)|©|\d{4}|[A-Z])|copyright\s+(\(c\)|©|\d{4})|\(C\)\s|©|\(c\)\s*\d{4})/;
const NOT_A_HOLDER =
  /copyright (notice|holder|owner|license|and related|law|statement)/i;

const copyrightLines = (text) =>
  text
    .split("\n")
    .filter((line) => COPYRIGHT_LINE.test(line) && !NOT_A_HOLDER.test(line))
    .map((line) => line.trim().replace(/\s+/g, " "));

const TITLE_LINE =
  /^(the )?mit license( mit)?:?$|^all rights reserved\.?$|^=+$/i;

const withoutCopyright = (text) =>
  flat(
    text
      .split("\n")
      .filter(
        (line) =>
          !/^\s*copyright\s+(\(c\)|©|\d{4}|\[|\{|<)/i.test(line) &&
          !(COPYRIGHT_LINE.test(line) && !NOT_A_HOLDER.test(line)),
      )
      .join("\n"),
  ).replaceAll("http://", "https://");

const END_OF_TERMS = "END OF TERMS AND CONDITIONS";
const [apacheTerms] = apacheText.split(END_OF_TERMS);
const APPENDIX =
  /^(APPENDIX: How to apply .{0,1200}|Licensed under the Apache License, Version 2\.0 \(the "License"\); .{0,600})limitations under the License\.$/;

// Standard terms followed by nothing but the usual appendix. Anything else a
// package adds makes the file print in full.
function isPlainApache(text) {
  const [terms, ...rest] = text.split(END_OF_TERMS);
  if (rest.length !== 1) return false;
  const tail = withoutCopyright(rest[0]);
  return (
    withoutCopyright(terms) === withoutCopyright(apacheTerms) &&
    (tail === "" || APPENDIX.test(tail))
  );
}

// Splits a license file into the parts unique to the package (copyright lines)
// and the body, so identical standard bodies are printed once.
function classify(text) {
  const start = text.indexOf("Permission is hereby granted");
  if (start >= 0 && flat(text.slice(start)) === flat(MIT_BODY)) {
    const preamble = text
      .slice(0, start)
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const plain = preamble.every(
      (line) =>
        COPYRIGHT_LINE.test(line) ||
        TITLE_LINE.test(line.replace(/[#()]/g, "").trim()),
    );
    if (plain) return { kind: "MIT", copyright: copyrightLines(text) };
  }
  if (isPlainApache(text)) {
    return { kind: "Apache-2.0", copyright: copyrightLines(text) };
  }
  return { kind: "other", copyright: copyrightLines(text) };
}

function override(name) {
  const key = Object.keys(copyrightOverrides).find((k) =>
    k.endsWith("*") ? name.startsWith(k.slice(0, -1)) : k === name,
  );
  return key ? copyrightOverrides[key] : [];
}

const otherTexts = new Map();
const problems = [];

function describe({ name, version, license, dir, authors, truncate }) {
  if (!license || !acceptable(license)) {
    problems.push(`${name} ${version}: license "${license}" is not allowed`);
  }
  const copyright = new Set();
  const files = licenseFiles(dir);
  for (const file of files) {
    let text = read(file);
    if (truncate) text = text.split(/^#+ Licenses of bundled/im)[0];
    text = text.trim();
    const parsed = classify(text);
    for (const line of parsed.copyright) copyright.add(line);
    if (parsed.kind !== "other") continue;
    const key = flat(text);
    if (!otherTexts.has(key)) otherTexts.set(key, { text, users: new Set() });
    otherTexts.get(key).users.add(`${name} ${version}`);
  }
  if (copyright.size === 0) {
    for (const line of override(name)) copyright.add(line);
  }
  return {
    name,
    version,
    license,
    copyright: [...copyright],
    authors: copyright.size === 0 ? authors : "",
    bare: files.length === 0,
  };
}

const run = (command, args, cwd) =>
  execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 1 << 28,
    stdio: ["ignore", "pipe", "inherit"],
  });

function npmPackages() {
  const report = JSON.parse(
    run("pnpm", ["licenses", "list", "--prod", "--json"], root),
  );
  const found = new Map();
  for (const entry of Object.values(report).flat()) {
    for (const dir of entry.paths) {
      const manifest = JSON.parse(read(join(dir, "package.json")));
      if (!manifest.version) {
        throw new Error(`Missing version in ${join(dir, "package.json")}`);
      }
      const version = manifest.version;
      found.set(`${entry.name}@${version}`, {
        name: entry.name,
        version,
        // Some manifests omit the field although they ship a license file.
        license: manifest.license ?? (entry.name === "khroma" ? "MIT" : ""),
        authors: entry.author ?? "",
        dir,
      });
    }
  }
  for (const spec of bundledBuildTools) {
    const [first, nested] = spec.split("/");
    let dir = realpathSync(join(root, "node_modules", first));
    if (nested) dir = realpathSync(join(dir, "..", nested));
    const manifest = JSON.parse(read(join(dir, "package.json")));
    found.set(`${manifest.name}@${manifest.version}`, {
      name: manifest.name,
      version: manifest.version,
      license: manifest.license,
      authors: manifest.author?.name ?? manifest.author ?? "",
      dir,
      truncate: true,
    });
  }
  return [...found.values()];
}

function crates() {
  const found = new Map();
  for (const target of RUST_TARGETS) {
    const meta = JSON.parse(
      run(
        "cargo",
        [
          "metadata",
          "--format-version=1",
          "--locked",
          `--filter-platform=${target}`,
        ],
        join(root, "src-tauri"),
      ),
    );
    const packages = new Map(meta.packages.map((p) => [p.id, p]));
    const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
    const seen = new Set();
    const queue = [...meta.workspace_members];
    while (queue.length > 0) {
      const id = queue.pop();
      if (seen.has(id)) continue;
      seen.add(id);
      for (const dep of nodes.get(id).deps) {
        // Dev, build and proc-macro crates are not linked into the binaries.
        if (!dep.dep_kinds.some((k) => k.kind === null)) continue;
        const targets = packages.get(dep.pkg).targets;
        if (targets.some((t) => t.kind.includes("proc-macro"))) continue;
        queue.push(dep.pkg);
      }
    }
    for (const id of seen) {
      if (meta.workspace_members.includes(id)) continue;
      const p = packages.get(id);
      found.set(`${p.name}@${p.version}`, {
        name: p.name,
        version: p.version,
        license: p.license,
        authors: p.authors.join(", "),
        dir: dirname(p.manifest_path),
      });
    }
  }
  return [...found.values()];
}

const byName = (a, b) => {
  const x = `${a.name} ${a.version}`;
  const y = `${b.name} ${b.version}`;
  return x < y ? -1 : x > y ? 1 : 0;
};

const fence = (text) => `\`\`\`\`text\n${text}\n\`\`\`\``;

function listing(packages) {
  return packages
    .sort(byName)
    .map((p) => {
      const notice = p.copyright.length
        ? p.copyright.join("; ")
        : p.authors
          ? `Authors: ${p.authors}`
          : "";
      const note = p.bare ? " (package ships no license file)" : "";
      return `- ${p.name} ${p.version}, ${p.license}${note}${notice ? `. ${notice}` : ""}`;
    })
    .join("\n");
}

function fontSection() {
  return ["@fontsource-variable/inter", "@fontsource/jetbrains-mono"]
    .map((name) => {
      const file = join(root, "node_modules", name, "LICENSE");
      if (!existsSync(file)) problems.push(`${name}: font license is missing`);
      return `### ${name}\n\n${fence(read(file).trim())}`;
    })
    .join("\n\n");
}

function render() {
  const npm = npmPackages().map(describe);
  const rust = crates().map(describe);
  for (const [name, sibling] of Object.entries(sharedTexts)) {
    const covered = [...npm, ...rust].filter((p) => p.name === name);
    for (const { users } of otherTexts.values()) {
      if (![...users].some((u) => u.startsWith(`${sibling} `))) continue;
      for (const p of covered) users.add(`${p.name} ${p.version}`);
    }
  }
  const mpl = rust.filter((p) => p.license === "MPL-2.0").sort(byName);

  const copied = vendored
    .map((v) =>
      [
        `### ${v.name}`,
        "",
        `${v.used}. ${v.license}. ${v.source}`,
        ...(v.copyright.length ? ["", ...v.copyright.map((c) => `> ${c}`)] : []),
      ].join("\n"),
    )
    .join("\n\n");

  const others = [...otherTexts.values()]
    .map(({ text, users }) => ({ text, users: [...users].sort() }))
    .sort((a, b) => (a.users.join() < b.users.join() ? -1 : 1))
    .map(
      ({ text, users }) =>
        `### Applies to: ${users.join(", ")}\n\n${fence(text)}`,
    )
    .join("\n\n");

  return `<!-- Generated by scripts/third-party-notices.mjs. Do not edit by hand. -->
# Third-party notices

Fork ADE includes the third-party software, fonts and artwork listed here. Each
remains under its own license. Fork ADE's own license is in LICENSE, and its
attribution to Terax is in NOTICE.

Where a component offers a choice of licenses, Fork ADE uses a permissive one
and does not choose a GPL, LGPL or AFL option. Names and logos belong to their
owners and do not imply endorsement.

## Fonts

${fontSection()}

## Code, icons and colors copied into Fork ADE

The MIT and Apache 2.0 texts are under "Standard license texts" below.

${copied}

## Components with further terms

### Mozilla Public License 2.0

These Rust crates are used unmodified. Their source code is available at the
links below, and the license text is under "Other license texts".

${mpl.map((p) => `- ${p.name} ${p.version}: https://crates.io/crates/${p.name}/${p.version}`).join("\n")}

### Microsoft Edge WebView2 loader (Windows builds)

Linked through the webview2-com-sys crate.

${fence(webview2Loader)}

### Rust standard library

The binaries link the Rust standard library, Copyright (c) The Rust Project
Contributors, MIT or Apache-2.0. https://github.com/rust-lang/rust

### Linux AppImage

The AppImage also carries system libraries copied from the machine that built
it, such as WebKitGTK, GTK and GStreamer, many under the LGPL. They are not
listed in this file.

## npm packages

${listing(npm)}

## Rust crates

${listing(rust)}

## Standard license texts

### MIT License

Each MIT component above is covered by its copyright line followed by:

${fence(MIT_BODY)}

### Apache License 2.0

${fence(apacheText)}

## Other license texts

Reproduced as shipped by the packages, including their NOTICE files.

${others}
`;
}

const output = render();

if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}

if (process.argv.includes("--check")) {
  if (!existsSync(outFile) || read(outFile) !== output) {
    console.error("THIRD_PARTY_NOTICES.md is stale. Run `pnpm notices`.");
    process.exit(1);
  }
} else {
  writeFileSync(outFile, output);
}
