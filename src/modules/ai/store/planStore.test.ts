// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlanOperation } from "@/modules/ai/store/planStore";

const mock = vi.hoisted(() => ({
  writeFile: vi.fn(),
  canonicalize: vi.fn(async (path: string) => path),
}));

vi.mock("@/modules/ai/lib/native", () => ({ native: mock }));

import { composePlan, usePlanStore } from "@/modules/ai/store/planStore";

function operation(
  id: string,
  from: string,
  to: string,
  path = "/repo/notes.txt",
): PlanOperation {
  return {
    id,
    kind: "edit",
    path,
    workspace: { kind: "local" },
    baseContent: "first",
    baseMtime: 123,
    baseStamp: `v1:${path}`,
    isNewFile: false,
    edits: [{ old_string: from, new_string: to }],
  };
}

beforeEach(() => {
  usePlanStore.setState({ active: true, applying: false, queue: [] });
  mock.writeFile.mockReset();
});

describe("plan review", () => {
  it("composes changes and recomputes dependent edits after removal", () => {
    const first = operation("a", "first", "second");
    const next = operation("b", "second", "third");
    const queue = composePlan([first, next]);
    expect(queue[1]).toMatchObject({
      originalContent: "second",
      proposedContent: "third",
    });
    const store = usePlanStore.getState();
    store.enqueue(first);
    store.enqueue(next);
    store.removeOne("a");
    expect(usePlanStore.getState().queue[0].composeError).toContain(
      "not found",
    );
  });

  it("applies a composed file once and retains a conflicting file in review", async () => {
    mock.writeFile
      .mockResolvedValueOnce({ mtime: 234, stamp: "v1:saved" })
      .mockRejectedValueOnce(new Error("conflict: changed on disk"));
    const store = usePlanStore.getState();
    const readCache = new Map([
      ["/repo/notes.txt", { size: 5, hash: 0, complete: true }],
    ]);
    store.enqueue({ ...operation("a", "first", "second"), readCache });
    store.enqueue(operation("b", "second", "third"));
    store.enqueue(operation("c", "first", "else", "/repo/conflict.txt"));
    await store.applyAll();
    expect(mock.writeFile).toHaveBeenCalledTimes(2);
    expect(mock.writeFile).toHaveBeenCalledWith("/repo/notes.txt", "third", {
      workspace: { kind: "local" },
      expectedMtime: 123,
      expectedStamp: "v1:/repo/notes.txt",
      expectedNotExists: false,
    });
    expect(readCache.size).toBe(0);
    expect(usePlanStore.getState().queue).toEqual([
      expect.objectContaining({
        id: "c",
        applyError: expect.stringContaining("changed on disk"),
      }),
    ]);
  });

  it("keeps an apply error while unrelated paths are added or removed", async () => {
    const store = usePlanStore.getState();
    store.enqueue(operation("a", "first", "second"));
    mock.writeFile.mockRejectedValueOnce(new Error("conflict: file changed"));
    await store.applyAll();
    const conflict = () =>
      usePlanStore.getState().queue.find((item) => item.id === "a")?.applyError;
    expect(conflict()).toContain("conflict: file changed");
    store.enqueue(operation("b", "first", "third", "/repo/unrelated.txt"));
    expect(conflict()).toContain("conflict: file changed");
    store.removeOne("b");
    expect(conflict()).toContain("conflict: file changed");
    store.enqueue(operation("c", "second", "third"));
    expect(conflict()).toBeUndefined();
  });

  it("reports every queued item when composing the queue throws", async () => {
    const store = usePlanStore.getState();
    store.enqueue(operation("a", "first", "second"));
    usePlanStore.setState(({ queue }) => ({
      queue: queue.map((item) => ({ ...item, edits: [null as never] })),
    }));
    await expect(store.applyAll()).resolves.toEqual([
      { id: "a", ok: false, error: expect.stringContaining("TypeError") },
    ]);
    const { applying, queue } = usePlanStore.getState();
    expect(applying).toBe(false);
    expect(queue[0].applyError).toContain("TypeError");
  });
});
