import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDocument } from "@/modules/editor/lib/useDocument";

const { invoke, warning, toastError, notifyDocumentSaved, hooks } = vi.hoisted(
  () => ({
    invoke: vi.fn(),
    warning:
      vi.fn<
        (title: string, options: { action: { onClick: () => void } }) => void
      >(),
    toastError: vi.fn(),
    notifyDocumentSaved: vi.fn(),
    hooks: {
      refs: [] as { current: unknown }[],
      cleanups: [] as (() => void)[],
      refIndex: 0,
    },
  }),
);

vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("sonner", () => ({ toast: { warning, error: toastError } }));
vi.mock("@/modules/lsp", () => ({ notifyDocumentSaved }));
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
  useEffect: (effect: () => undefined | (() => void)) => {
    const cleanup = effect();
    if (cleanup) hooks.cleanups.push(cleanup);
  },
  useRef: <T>(current: T) => {
    const index = hooks.refIndex++;
    hooks.refs[index] ??= { current };
    return hooks.refs[index] as { current: T };
  },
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
    holdNextWrite() {
      let finish = () => {};
      holdWrite = new Promise<void>((resolve) => {
        finish = resolve;
      });
      return finish;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  invoke.mockReset();
  warning.mockReset();
  toastError.mockReset();
  notifyDocumentSaved.mockReset();
});

function cleanUpEffects() {
  for (const cleanup of hooks.cleanups.splice(0)) cleanup();
  hooks.refIndex = 0;
}

afterEach(() => {
  cleanUpEffects();
  hooks.refs.length = 0;
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("editor save conflicts", () => {
  it("queues a manual save behind an in-flight autosave", async () => {
    const disk = mockDisk();
    const editor = useDocument({ path });
    await Promise.resolve();

    const finishAutosave = disk.holdNextWrite();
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

  it("reports a failed explicit overwrite", async () => {
    const disk = mockDisk();
    const editor = useDocument({ path });
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    await Promise.resolve();
    editor.onChange("my edit");
    disk.changeOutside("outside edit");

    await expect(editor.save()).resolves.toBe(false);
    const action = warning.mock.calls[0]?.[1].action;
    if (!action) throw new Error("Missing overwrite action");
    const error = new Error("Permission denied");
    disk.writes.mockRejectedValueOnce(error);
    action.onClick();
    await vi.advanceTimersByTimeAsync(0);

    expect(consoleError).toHaveBeenCalledWith(
      "[editor] overwrite failed",
      path,
      error,
    );
    expect(toastError).toHaveBeenCalledWith("Failed to save file", {
      description: String(error),
    });
    expect(disk.content).toBe("outside edit");
  });

  it("notifies LSP for a completed write after the path changes", async () => {
    const disk = mockDisk();
    const editor = useDocument({ path });
    await Promise.resolve();
    const finishWrite = disk.holdNextWrite();
    editor.onChange("my edit");
    const save = editor.save();
    await vi.advanceTimersByTimeAsync(0);
    expect(disk.writes).toHaveBeenCalledTimes(1);

    cleanUpEffects();
    useDocument({ path: "/repo/renamed.txt" });
    await Promise.resolve();
    finishWrite();

    await expect(save).resolves.toBe(false);
    expect(disk.content).toBe("my edit");
    expect(notifyDocumentSaved).toHaveBeenCalledExactlyOnceWith(path);
  });

  it("keeps the known stamp when formatted text has no stamp", async () => {
    const disk = mockDisk();
    const editor = useDocument({ path });
    await Promise.resolve();
    editor.adoptDiskText("formatted", initial.mtime, undefined);
    editor.onChange("my edit");

    await expect(editor.save()).resolves.toBe(true);
    expect(disk.writes).toHaveBeenCalledWith(
      expect.objectContaining({ expectedStamp: initial.stamp }),
    );
  });
});
