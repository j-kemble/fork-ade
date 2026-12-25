// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolContext } from "@/modules/ai/tools/context";

const mock = vi.hoisted(() => ({ canonicalize: vi.fn() }));
vi.mock("@/modules/ai/lib/native", () => ({ native: mock }));

import { resolvePendingEditPaths } from "@/modules/ai/lib/approvalFiles";
import { clearApprovals, pinApproval } from "@/modules/ai/lib/approvals";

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
});
