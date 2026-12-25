// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolContext } from "@/modules/ai/tools/context";

const mock = vi.hoisted(() => ({ canonicalize: vi.fn() }));
vi.mock("@/modules/ai/lib/native", () => ({ native: mock }));

import {
  resolveNewPendingEditPaths,
  resolvePendingEditPaths,
} from "@/modules/ai/lib/approvalFiles";
import {
  approvalPayload,
  clearApprovals,
  consumeApproval,
  pinApproval,
} from "@/modules/ai/lib/approvals";

const context = {
  getSessionId: () => "current",
  getCwd: () => "/work/tab-after-approval",
} as ToolContext;

afterEach(() => {
  clearApprovals("current");
  clearApprovals("other");
  mock.canonicalize.mockReset();
});

describe("pending edit paths", () => {
  it("uses the current session's pinned canonical path after a tab change", async () => {
    pinApproval("current", "edit", {
      approvalId: "review",
      workspace: { kind: "local" },
      absPath: "/repo/reviewed.ts",
    });
    await expect(
      resolvePendingEditPaths(new Map([["edit", "./reviewed.ts"]]), context),
    ).resolves.toEqual(new Map([["edit", "/repo/reviewed.ts"]]));
    expect(mock.canonicalize).not.toHaveBeenCalled();
  });

  it("canonicalizes a relative fallback without looking up another session's approval", async () => {
    pinApproval("other", "edit", {
      approvalId: "review",
      workspace: { kind: "local" },
      absPath: "/repo/other.ts",
    });
    mock.canonicalize.mockResolvedValueOnce("/work/target.ts");
    await expect(
      resolvePendingEditPaths(new Map([["edit", "../target.ts"]]), context),
    ).resolves.toEqual(new Map([["edit", "/work/target.ts"]]));
    expect(mock.canonicalize).toHaveBeenCalledWith(
      "/work/tab-after-approval/../target.ts",
      { kind: "local" },
    );
  });

  it("moves a known path to its pin once the approval is pinned", async () => {
    const known = new Map([["edit", "/work/guess.ts"]]);
    pinApproval("current", "edit", {
      approvalId: "review",
      workspace: { kind: "local" },
      absPath: "/repo/reviewed.ts",
    });
    const calls = new Map([["edit", "./guess.ts"]]);
    await resolveNewPendingEditPaths(known, calls, context);
    expect(known.get("edit")).toBe("/repo/reviewed.ts");
    clearApprovals("current");
    await resolveNewPendingEditPaths(known, calls, context);
    expect(known.get("edit")).toBe("/repo/reviewed.ts");
    expect(mock.canonicalize).not.toHaveBeenCalled();
  });

  it("resolves only calls that are not known yet", async () => {
    const known = new Map([["first", "/repo/first.ts"]]);
    await resolveNewPendingEditPaths(
      known,
      new Map([["first", "./first.ts"]]),
      context,
    );
    expect(mock.canonicalize).not.toHaveBeenCalled();

    mock.canonicalize.mockResolvedValueOnce("/repo/second.ts");
    await resolveNewPendingEditPaths(
      known,
      new Map([
        ["first", "./first.ts"],
        ["second", "/link/second.ts"],
      ]),
      context,
    );
    expect(mock.canonicalize).toHaveBeenCalledOnce();
    expect([...known.values()]).toEqual(["/repo/first.ts", "/repo/second.ts"]);
  });
});

describe("approval payloads", () => {
  const strict = { ...context, requirePinnedApprovals: true };
  const pin = (payload?: string) =>
    pinApproval("current", "call", {
      approvalId: "review",
      workspace: { kind: "local" },
      payload,
    });

  it("treats a single edit and a normalized edit list as the same payload", () => {
    const edit = { old_string: "a", new_string: "b" };
    pin(approvalPayload({ ...edit }));
    expect(
      consumeApproval(
        strict,
        "call",
        approvalPayload({ edits: [{ ...edit, replace_all: undefined }] }),
      ),
    ).toMatchObject({ approvalId: "review" });
  });

  it.each([
    [{ command: "ls" }, { command: "ls -a" }],
    [{ command: "ls" }, { command: "ls", timeout_secs: 300 }],
    [
      { command: "ls", timeout_secs: 5 },
      { command: "ls", timeout_secs: 300 },
    ],
    [{ content: "a" }, { content: "b" }],
    [
      { old_string: "a", new_string: "b" },
      { edits: [{ old_string: "a", new_string: "b", replace_all: true }] },
    ],
  ])("refuses input that changed after review", (reviewed, executed) => {
    pin(approvalPayload(reviewed));
    expect(() =>
      consumeApproval(strict, "call", approvalPayload(executed)),
    ).toThrow("changed after it was reviewed");
    // A refused approval cannot be replayed.
    expect(() =>
      consumeApproval(strict, "call", approvalPayload(reviewed)),
    ).toThrow("unavailable");
  });
});
