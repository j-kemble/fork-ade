// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { describe, expect, it } from "vitest";
import { clipUtf8, describeRead, readWindow } from "@/modules/ai/lib/fileEdits";
import { redactSensitive } from "@/modules/ai/lib/redact";
import {
  checkReadable,
  checkTerminalPaste,
  checkWritableCanonical,
  stripTerminalControls,
  sanitizeManagedPrompt,
} from "@/modules/ai/lib/security";
import { injectStableEnv } from "@/modules/ai/lib/transport";
import type { UIMessage } from "ai";

describe("path and text guards", () => {
  it.each([
    "/repo/.env/",
    "/repo/.env/.",
    "/repo/dir/../.envrc",
    "C:\\repo\\secrets.tfstate.backup::$DATA",
    "/repo/file.env",
    "/repo/.codex/data",
  ])("refuses %s", (path) => expect(checkReadable(path).ok).toBe(false));

  it("distinguishes root-anchored system paths from source folders", () => {
    expect(checkReadable("/repo/src-tauri/src/modules/proc/mod.rs").ok).toBe(
      true,
    );
    expect(checkReadable("/repo/../proc/self/environ").ok).toBe(false);
  });

  it("checks a symlinked ancestor beneath multiple missing path segments", async () => {
    const resolve = async (path: string) => {
      if (path === "/repo/link") return "/home/user/.ssh";
      throw "No such file or directory (os error 2)";
    };
    expect(
      (await checkWritableCanonical("/repo/link/new/dir/config", resolve)).ok,
    ).toBe(false);
  });

  it("rejects terminal controls and checks each visible line", () => {
    expect(checkTerminalPaste("echo one\necho two").ok).toBe(true);
    expect(checkTerminalPaste("echo one\rhidden").ok).toBe(false);
    expect(checkTerminalPaste("echo one\n\x1b[201~").ok).toBe(false);
    expect(checkTerminalPaste("echo \u202eone").ok).toBe(false);
    expect(stripTerminalControls("before\x1b[201~\x00\x7fafter")).toBe(
      "before[201~after",
    );
  });

  it("preserves managed prompt formatting and removes terminal controls", () => {
    const prompt =
      "Review this:\n\n```sh\n\techo ok\n```\x1b[201~\x00\x07\x7f\u202e";
    expect(sanitizeManagedPrompt(prompt)).toBe(
      "Review this:\n\n```sh\n\techo ok\n```",
    );
  });

  it("redacts structured values, secret headers, credentials, and private keys", () => {
    const secrets = [
      `csk-${"a".repeat(20)}`,
      `glpat-${"a".repeat(20)}`,
      "alpha beta",
      "myHeader",
      "pAssword",
      "PEM_BODY",
    ];
    const text = [
      secrets[0],
      secrets[1],
      `{"password":"${secrets[2]}"}`,
      `x-goog-api-key: ${secrets[3]}`,
      `https://user:${secrets[4]}@example.test`,
      `-----BEGIN PRIVATE KEY-----\n${secrets[5]}\n-----END PRIVATE KEY-----`,
    ].join("\n");
    for (const secret of secrets)
      expect(redactSensitive(text)).not.toContain(secret);
  });
});

describe("read windows and prompt stability", () => {
  it("records byte length and returns an accurate UTF-8-clipped window", () => {
    expect(describeRead("λ", true).size).toBe(2);
    expect(clipUtf8("λo", 1)).toBe("");
    const content = `header\n${"λ".repeat(30_000)}\nlast`;
    const read = readWindow(content, 1, 2);
    expect(read).toMatchObject({
      complete: false,
      truncated: true,
      start_line: 1,
      end_line: 2,
    });
    expect(new TextEncoder().encode(read.content).length).toBe(25 * 1024);
  });

  it("preserves previous user environment blocks when the live cwd changes", () => {
    const message = (id: string): UIMessage => ({
      id,
      role: "user",
      parts: [{ type: "text", text: id }],
    });
    const cache = new Map<string, string | null>();
    const first = injectStableEnv(
      [message("one")],
      cache,
      "<env>\nfirst\n</env>",
    );
    const second = injectStableEnv(
      [message("one"), message("two")],
      cache,
      "<env>\nsecond\n</env>",
    );
    expect(second[0]).toEqual(first[0]);
    expect(second[1].parts[0]).toHaveProperty(
      "text",
      "<env>\nsecond\n</env>\n\ntwo",
    );
  });
});
