// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import type { ToolExecutionOptions } from "ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolContext } from "@/modules/ai/tools/context";

const nativeMock = vi.hoisted(() => ({
  canonicalize: vi.fn(async (path: string) => path),
  readFile: vi.fn(),
  writeFile: vi.fn(async () => ({ mtime: 13, stamp: "v1:saved" })),
}));

vi.mock("@/modules/ai/lib/native", () => ({ native: nativeMock }));

vi.mock("@/modules/ai/store/planStore", () => ({
  newQueuedEditId: () => "queued-edit",
  usePlanStore: { getState: () => ({ active: false, enqueue: vi.fn() }) },
}));

import { checkPlanSnapshot } from "@/modules/ai/lib/approvalFiles";
import { pinApproval } from "@/modules/ai/lib/approvals";
import { buildEditTools } from "@/modules/ai/tools/edit";

const toolOptions: ToolExecutionOptions = {
  toolCallId: "tool-call",
  messages: [],
};

const FILE = "/workspace/a.txt";

function makeContext(readCache: Map<string, { size: number; hash: number }>) {
  return {
    getCwd: () => "/workspace",
    getWorkspaceRoot: () => "/workspace",
    getTerminalContext: () => null,
    isActiveTerminalPrivate: () => false,
    injectIntoActivePty: () => false,
    openPreview: () => false,
    spawnAgent: () => null,
    readAgentOutput: () => null,
    readCache,
    getSessionId: () => "session",
  } as unknown as ToolContext;
}

/** Context with the file already marked as read, satisfying read-before-edit. */
function readContext() {
  return makeContext(new Map([[FILE, { size: 0, hash: 0 }]]));
}

function setFile(content: string, stamp?: string) {
  nativeMock.readFile.mockResolvedValue({
    kind: "text",
    content,
    size: content.length,
    mtime: 12,
    stamp,
  });
}

type EditResult = { error?: string; replacements?: number };

async function runEdit(
  ctx: ToolContext,
  input: Record<string, unknown>,
): Promise<EditResult> {
  const execute = buildEditTools(ctx).edit.execute;
  if (!execute) throw new Error("edit tool has no execute");
  return (await execute(input as never, toolOptions)) as unknown as EditResult;
}

async function runMultiEdit(
  ctx: ToolContext,
  input: Record<string, unknown>,
): Promise<EditResult> {
  const execute = buildEditTools(ctx).multi_edit.execute;
  if (!execute) throw new Error("multi_edit tool has no execute");
  return (await execute(input as never, toolOptions)) as unknown as EditResult;
}

beforeEach(() => {
  vi.clearAllMocks();
  nativeMock.canonicalize.mockImplementation(async (p: string) => p);
});

describe("edit tool guards", () => {
  it("refuses to edit a file that was never read (read-before-edit)", async () => {
    setFile("hello world");
    const result = await runEdit(makeContext(new Map()), {
      path: FILE,
      old_string: "hello",
      new_string: "bye",
    });
    expect(result.error).toContain("read_file");
    expect(nativeMock.writeFile).not.toHaveBeenCalled();
  });

  it("errors when old_string is absent", async () => {
    setFile("hello world");
    const result = await runEdit(readContext(), {
      path: FILE,
      old_string: "missing",
      new_string: "x",
    });
    expect(result.error).toContain("not found");
    expect(nativeMock.writeFile).not.toHaveBeenCalled();
  });

  it("errors when old_string is not unique and replace_all is off", async () => {
    setFile("a a");
    const result = await runEdit(readContext(), {
      path: FILE,
      old_string: "a",
      new_string: "b",
    });
    expect(result.error).toContain("not unique");
    expect(nativeMock.writeFile).not.toHaveBeenCalled();
  });

  it("rejects an identical old and new string", async () => {
    setFile("hello");
    const result = await runEdit(readContext(), {
      path: FILE,
      old_string: "hello",
      new_string: "hello",
    });
    expect(result.error).toContain("identical");
    expect(nativeMock.writeFile).not.toHaveBeenCalled();
  });

  it("rejects an empty old_string", async () => {
    setFile("hello");
    const result = await runEdit(readContext(), {
      path: FILE,
      old_string: "",
      new_string: "x",
    });
    expect(result.error).toContain("empty");
    expect(nativeMock.writeFile).not.toHaveBeenCalled();
  });

  it("refuses binary and oversized files", async () => {
    nativeMock.readFile.mockResolvedValue({ kind: "binary", size: 10 });
    const binary = await runEdit(readContext(), {
      path: FILE,
      old_string: "a",
      new_string: "b",
    });
    expect(binary.error).toContain("binary");

    nativeMock.readFile.mockResolvedValue({
      kind: "toolarge",
      size: 999,
      limit: 10,
    });
    const large = await runEdit(readContext(), {
      path: FILE,
      old_string: "a",
      new_string: "b",
    });
    expect(large.error).toContain("too large");
    expect(nativeMock.writeFile).not.toHaveBeenCalled();
  });
});

describe("edit tool replacement", () => {
  it("writes the file with a single unique replacement", async () => {
    setFile("hello world");
    const result = await runEdit(readContext(), {
      path: FILE,
      old_string: "world",
      new_string: "there",
    });
    expect(result.replacements).toBe(1);
    expect(nativeMock.writeFile).toHaveBeenCalledWith(FILE, "hello there", {
      expectedMtime: 12,
      workspace: { kind: "local" },
    });
  });

  it("replaces every occurrence and counts them with replace_all", async () => {
    setFile("a b a b a");
    const result = await runEdit(readContext(), {
      path: FILE,
      old_string: "a",
      new_string: "z",
      replace_all: true,
    });
    expect(result.replacements).toBe(3);
    expect(nativeMock.writeFile).toHaveBeenCalledWith(FILE, "z b z b z", {
      expectedMtime: 12,
      workspace: { kind: "local" },
    });
  });
});

describe("multi_edit atomicity", () => {
  it("applies edits in order against the running buffer", async () => {
    setFile("one two");
    const result = await runMultiEdit(readContext(), {
      path: FILE,
      edits: [
        { old_string: "one", new_string: "1" },
        { old_string: "two", new_string: "2" },
      ],
    });
    expect(result.replacements).toBe(2);
    expect(nativeMock.writeFile).toHaveBeenCalledWith(FILE, "1 2", {
      expectedMtime: 12,
      workspace: { kind: "local" },
    });
  });

  it("writes nothing when a later edit in the batch fails", async () => {
    setFile("one two");
    const result = await runMultiEdit(readContext(), {
      path: FILE,
      edits: [
        { old_string: "one", new_string: "1" },
        { old_string: "absent", new_string: "x" },
      ],
    });
    expect(result.error).toContain("not found");
    expect(nativeMock.writeFile).not.toHaveBeenCalled();
  });

  it("writes nothing when a later edit is non-unique", async () => {
    setFile("one dup dup");
    const result = await runMultiEdit(readContext(), {
      path: FILE,
      edits: [
        { old_string: "one", new_string: "1" },
        { old_string: "dup", new_string: "x" },
      ],
    });
    expect(result.error).toContain("not unique");
    expect(nativeMock.writeFile).not.toHaveBeenCalled();
  });
});

describe("reviewed plan snapshots", () => {
  it("uses stamps in preference to mtime", () => {
    const pin = {
      approvalId: "review",
      workspace: { kind: "local" } as const,
      planMode: true,
      isNewFile: false,
      reviewedContent: "hello",
      expectedMtime: 12,
      expectedStamp: "v1:reviewed",
    };
    const snapshot = {
      content: "hello",
      isNewFile: false,
      expectedMtime: 12,
      expectedStamp: "v1:outside",
    };
    expect(() => checkPlanSnapshot(pin, true, snapshot)).toThrow("conflict");
    expect(() =>
      checkPlanSnapshot(pin, true, {
        ...snapshot,
        expectedMtime: 13,
        expectedStamp: "v1:reviewed",
      }),
    ).not.toThrow();
  });
});

describe("reviewed edit targets", () => {
  it("uses the reviewed absolute path after the live cwd changes", async () => {
    setFile("hello", "v1:reviewed");
    const ctx = {
      ...readContext(),
      getCwd: () => "/other",
      requirePinnedApprovals: true,
    };
    pinApproval("session", toolOptions.toolCallId, {
      approvalId: "review",
      absPath: FILE,
      workspace: { kind: "local" },
      expectedMtime: 12,
      expectedStamp: "v1:reviewed",
      reviewedContent: "hello",
      planMode: false,
    });
    expect(
      await runEdit(ctx, {
        path: "a.txt",
        old_string: "hello",
        new_string: "bye",
      }),
    ).toMatchObject({ replacements: 1 });
    expect(nativeMock.writeFile).toHaveBeenCalledWith(FILE, "bye", {
      expectedMtime: 12,
      expectedStamp: "v1:reviewed",
      workspace: { kind: "local" },
    });
    expect(
      (
        await runEdit(ctx, {
          path: "a.txt",
          old_string: "hello",
          new_string: "bye",
        })
      ).error,
    ).toContain("reviewed tool target is unavailable");
  });

  it.each([
    ["v1:reviewed", "v1:outside"],
    [undefined, "v1:outside"],
    ["v1:reviewed", undefined],
  ])("refuses different stamps at the same mtime (%s, %s)", async (expectedStamp, stamp) => {
    setFile("hello", stamp);
    const ctx = { ...readContext(), requirePinnedApprovals: true };
    pinApproval("session", toolOptions.toolCallId, {
      approvalId: "review",
      absPath: FILE,
      workspace: { kind: "local" },
      expectedMtime: 12,
      expectedStamp,
      reviewedContent: "hello",
      planMode: false,
    });
    const result = await runEdit(ctx, {
      path: FILE,
      old_string: "hello",
      new_string: "bye",
    });
    expect(result.error).toContain("conflict");
    expect(nativeMock.writeFile).not.toHaveBeenCalled();
  });

  it("refuses a target with a version newer than the approval", async () => {
    setFile("hello");
    const ctx = { ...readContext(), requirePinnedApprovals: true };
    pinApproval("session", toolOptions.toolCallId, {
      approvalId: "review",
      absPath: FILE,
      workspace: { kind: "local" },
      expectedMtime: 11,
      reviewedContent: "hello",
      planMode: false,
    });
    expect(
      (
        await runEdit(ctx, {
          path: "a.txt",
          old_string: "hello",
          new_string: "bye",
        })
      ).error,
    ).toContain("conflict");
    expect(nativeMock.writeFile).not.toHaveBeenCalled();
  });
});
