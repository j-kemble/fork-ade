import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDocument } from "@/modules/editor/lib/useDocument";

const { invoke, warning } = vi.hoisted(() => ({
  invoke: vi.fn(),
  warning: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("sonner", () => ({ toast: { warning } }));
vi.mock("@/modules/lsp", () => ({ notifyDocumentSaved: vi.fn() }));
vi.mock("@/modules/workspace", () => ({
  currentWorkspaceEnv: () => ({ kind: "local" }),
}));
vi.mock("@/modules/settings/preferences", () => ({
  usePreferencesStore: (
    select: (prefs: {
      editorAutoSave: boolean;
      editorAutoSaveDelay: number;
    }) => unknown,
  ) => select({ editorAutoSave: true, editorAutoSaveDelay: 100 }),
}));
vi.mock("react", () => ({
  useCallback: <T>(callback: T) => callback,
  useEffect: (effect: () => void) => effect(),
  useRef: <T>(current: T) => ({ current }),
  useState: <T>(initial: T) => [initial, vi.fn()],
}));

const path = "/repo/note.txt";
const initial = { content: "original", mtime: 1, stamp: "v1:1" };

function mockDisk() {
  let disk: typeof initial | undefined = initial;
  let holdWrite: Promise<void> | undefined;
  let revision = 1;
  const writes = vi.fn(
    async (args: { content: string; expectedStamp?: string }) => {
      const pending = holdWrite;
      holdWrite = undefined;
      if (pending) await pending;
      if (args.expectedStamp && args.expectedStamp !== disk?.stamp) {
        throw new Error("conflict: file changed since it was reviewed");
      }
      disk = { content: args.content, mtime: 1, stamp: `v1:${++revision}` };
      return { mtime: disk.mtime, stamp: disk.stamp };
    },
  );
  invoke.mockImplementation(async (command, args) => {
    if (command === "fs_write_file") return writes(args);
    if (!disk) throw new Error("No such file or directory");
    if (command === "fs_read_file") {
      return { ...disk, kind: "text", size: disk.content.length };
    }
    if (command === "fs_stat") {
      return { mtime: disk.mtime, stamp: disk.stamp, kind: "file" };
    }
    throw new Error(`Unexpected command ${command}`);
  });
  return {
    writes,
    get content() {
      return disk?.content;
    },
    changeOutside(content: string) {
      disk = { content, mtime: 1, stamp: `v1:${++revision}` };
    },
    deleteOutside() {
      disk = undefined;
    },
    holdNextWrite(pending: Promise<void>) {
      holdWrite = pending;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  invoke.mockReset();
  warning.mockReset();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("editor save conflicts", () => {
  it("queues a manual save behind an in-flight autosave", async () => {
    const disk = mockDisk();
    const editor = useDocument({ path });
    await Promise.resolve();

    let finishAutosave = () => {};
    disk.holdNextWrite(
      new Promise<void>((resolve) => {
        finishAutosave = resolve;
      }),
    );
    editor.onChange("autosaved text");
    await vi.advanceTimersByTimeAsync(100);
    expect(disk.writes).toHaveBeenCalledTimes(1);

    editor.onChange("newest text");
    const manualSave = editor.save();
    await vi.advanceTimersByTimeAsync(0);
    expect(disk.writes).toHaveBeenCalledTimes(1);

    finishAutosave();
    await expect(manualSave).resolves.toBe(true);
    expect(disk.writes).toHaveBeenCalledTimes(2);
    expect(disk.writes).toHaveBeenLastCalledWith(
      expect.objectContaining({
        content: "newest text",
        expectedStamp: "v1:2",
      }),
    );
    expect(disk.content).toBe("newest text");
    expect(warning).not.toHaveBeenCalled();
  });

  it("preserves an outside modification at the same mtime", async () => {
    const disk = mockDisk();
    const editor = useDocument({ path });
    await Promise.resolve();
    editor.onChange("my edit");
    disk.changeOutside("outside edit");

    await expect(editor.save()).resolves.toBe(false);
    expect(disk.writes).not.toHaveBeenCalled();
    expect(disk.content).toBe("outside edit");
    expect(warning).toHaveBeenCalledWith(
      "File changed on disk",
      expect.anything(),
    );
  });

  it("reports an outside deletion without recreating the file", async () => {
    const disk = mockDisk();
    const editor = useDocument({ path });
    await Promise.resolve();
    editor.onChange("my edit");
    disk.deleteOutside();

    await expect(editor.save()).resolves.toBe(false);
    expect(disk.content).toBeUndefined();
    expect(warning).toHaveBeenCalledWith(
      "File changed on disk",
      expect.objectContaining({
        description: expect.stringContaining(
          "note.txt was modified or deleted by another program",
        ),
      }),
    );
  });
});
