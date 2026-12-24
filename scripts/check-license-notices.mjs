// Fails when the Apache 2.0 notices for the Terax-derived code are incomplete.
// Needs full git history, since it compares against the original commit.

import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const BASE = "bd577d84fbfe80171bd328e0375d71659df00b85";
// Formats that hold no comments, or lose them when regenerated. Their entry in
// CHANGES.md is their notice.
const NO_COMMENTS =
  /(\.(json|png|ico|icns|jpg|mp3|woff2?)|Cargo\.lock|pnpm-lock\.yaml)$/;
const HEADER = "Modified by j-kemble";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const git = (...args) =>
  execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 1 << 28,
  });
const read = (file) => readFileSync(join(root, file), "utf8");

const problems = [];

const changes = read("CHANGES.md");
const listed = new Set(
  [...changes.matchAll(/^- `([^`]+)`(?: to `([^`]+)`)?/gm)].map(
    (match) => match[2] ?? match[1],
  ),
);

// Compares the working tree, so uncommitted edits are checked too.
const diff = git("diff", "-M", "--name-status", "-z", BASE).split("\0");
for (let i = 0; i < diff.length - 1; ) {
  const status = diff[i++];
  if (status.startsWith("R")) i++;
  const file = diff[i++];

  if (file !== "CHANGES.md" && !listed.has(file)) {
    problems.push(`${file}: not listed in CHANGES.md`);
  }

  const modified =
    status === "M" || (status.startsWith("R") && status !== "R100");
  if (!modified || NO_COMMENTS.test(file)) continue;
  if (lstatSync(join(root, file)).isSymbolicLink()) continue;
  if (!read(file).split("\n", 8).join("\n").includes(HEADER)) {
    problems.push(`${file}: missing the "${HEADER}" notice at the top`);
  }
}

if (git("diff", "--name-only", BASE, "--", "LICENSE").trim()) {
  problems.push("LICENSE: differs from the original");
}
if (!read("NOTICE").includes("Copyright 2026 Crynta")) {
  problems.push("NOTICE: the Crynta copyright line is missing");
}

if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log("License notices are complete.");
