// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { notifyDocumentSaved } from "@/modules/lsp";
import { usePreferencesStore } from "@/modules/settings/preferences";
import { currentWorkspaceEnv } from "@/modules/workspace";
import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { detectEol, type Eol, normalizeToLf, restoreEol } from "@/modules/editor/lib/eol";

type ReadResult =
  | { kind: "text"; content: string; size: number; mtime: number; stamp?: string }
  | { kind: "binary"; size: number }
  | { kind: "toolarge"; size: number; limit: number };

type FileStat = { size: number; mtime: number; stamp?: string; kind: string };
type WriteResult = { mtime: number; stamp: string };
type ExpectedVersion = { expectedMtime?: number; expectedStamp?: string };
type SaveQueue = { path: string; pending: Promise<boolean> };

/// Mirrors FORCE_MAX_READ_BYTES in src-tauri fs/file.rs.
export const FORCE_READ_LIMIT = 50 * 1024 * 1024;

export type DocumentState =
  | { status: "loading" }
  | { status: "ready"; content: string; size: number }
  | { status: "binary"; size: number }
  | { status: "toolarge"; size: number; limit: number }
  | { status: "error"; message: string };

type Options = {
  path: string;
  onDirtyChange?: (dirty: boolean) => void;
};

export function useDocument({ path, onDirtyChange }: Options) {
  const [doc, setDoc] = useState<DocumentState>({ status: "loading" });
  const [dirty, setDirty] = useState(false);

  const autoSave = usePreferencesStore((s) => s.editorAutoSave);
  const autoSaveDelay = usePreferencesStore((s) => s.editorAutoSaveDelay);

  // Track the saved buffer so we can detect changes cheaply.
  const savedRef = useRef<string>("");
  const bufferRef = useRef<string>("");
  const eolRef = useRef<Eol>("\n");
  const dirtyRef = useRef(false);
  useEffect(() => {
    dirtyRef.current = dirty;
  }, [dirty]);

  const autoSaveRef = useRef({ autoSave, autoSaveDelay });
  autoSaveRef.current = { autoSave, autoSaveDelay };

  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearAutoSaveTimer = useCallback(() => {
    if (timeoutRef.current) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
  }, []);

  const diskMtimeRef = useRef<number | undefined>(undefined);
  const diskStampRef = useRef<string | undefined>(undefined);

  const saveQueueRef = useRef<SaveQueue | null>(null);
  const enqueueSave = useCallback(
    (save: (queue: SaveQueue) => Promise<boolean>) => {
      const queue = saveQueueRef.current;
      if (queue?.path !== path) return Promise.resolve(false);
      const run = () => queue === saveQueueRef.current && save(queue);
      const pending = queue.pending.then(run, run);
      queue.pending = pending;
      return pending;
    },
    [path],
  );

  const writeToDisk = useCallback(
    async (queue: SaveQueue, expected?: ExpectedVersion): Promise<boolean> => {
      if (queue !== saveQueueRef.current) return false;
      const content = bufferRef.current;
      const result = await invoke<WriteResult>("fs_write_file", {
        path,
        content: restoreEol(content, eolRef.current),
        workspace: currentWorkspaceEnv(),
        source: "editor",
        ...expected,
      });
      if (queue !== saveQueueRef.current) {
        notifyDocumentSaved(path);
        return false;
      }
      diskMtimeRef.current = result.mtime;
      diskStampRef.current = result.stamp;
      savedRef.current = content;
      // Edits typed while the write was in flight must stay dirty.
      setDirty(bufferRef.current !== content);
      notifyDocumentSaved(path);
      return true;
    },
    [path],
  );

  const showSaveConflict = useCallback(
    (queue: SaveQueue) => {
      if (queue !== saveQueueRef.current) return false;
      const name = path.split(/[\\/]/).pop() ?? path;
      toast.warning("File changed on disk", {
        id: `save-conflict:${path}`,
        description: `${name} was modified or deleted by another program while you had unsaved changes. Overwrite to keep your version.`,
        action: {
          label: "Overwrite",
          onClick: () => {
            if (queue !== saveQueueRef.current) return;
            void enqueueSave(writeToDisk).catch((error) => {
              console.error("[editor] overwrite failed", path, error);
              toast.error("Failed to save file", { description: String(error) });
            });
          },
        },
      });
      return false;
    },
    [enqueueSave, path, writeToDisk],
  );

  const saveChecked = useCallback(
    async (queue: SaveQueue): Promise<boolean> => {
      if (bufferRef.current === savedRef.current) return true;
      const knownMtime = diskMtimeRef.current;
      const knownStamp = diskStampRef.current;
      if (knownMtime !== undefined) {
        const stat = await invoke<FileStat>("fs_stat", {
          path,
          workspace: currentWorkspaceEnv(),
        }).catch(() => null);
        if (
          stat &&
          (stat.stamp !== undefined && knownStamp !== undefined
            ? stat.stamp !== knownStamp
            : stat.mtime !== knownMtime)
        ) {
          return showSaveConflict(queue);
        }
      }
      try {
        return await writeToDisk(queue, {
          expectedMtime: knownMtime,
          expectedStamp: knownStamp,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!message.startsWith("conflict:")) throw error;
        return showSaveConflict(queue);
      }
    },
    [path, showSaveConflict, writeToDisk],
  );

  // Notify parent of dirty transitions.
  const onDirtyChangeRef = useRef(onDirtyChange);
  useEffect(() => {
    onDirtyChangeRef.current = onDirtyChange;
  }, [onDirtyChange]);
  useEffect(() => {
    onDirtyChangeRef.current?.(dirty);
  }, [dirty]);

  const forceRef = useRef(false);

  // Adopts a read result as the new saved baseline. `skipIfUnchanged` avoids
  // the re-render when disk already matches the buffer (self-save / duplicate
  // watcher event); initial loads must always publish a state.
  const adoptRead = useCallback((res: ReadResult, skipIfUnchanged = false) => {
    if (res.kind === "text") {
      eolRef.current = detectEol(res.content);
      diskMtimeRef.current = res.mtime;
      diskStampRef.current = res.stamp;
      const content = normalizeToLf(res.content);
      if (skipIfUnchanged && content === savedRef.current) return;
      savedRef.current = content;
      bufferRef.current = content;
      setDirty(false);
      setDoc({ status: "ready", content, size: res.size });
    } else if (res.kind === "binary") {
      setDoc({ status: "binary", size: res.size });
    } else if (res.kind === "toolarge") {
      setDoc({ status: "toolarge", size: res.size, limit: res.limit });
    }
  }, []);

  const readFromDisk = useCallback(
    (force: boolean) =>
      invoke<ReadResult>("fs_read_file", {
        path,
        workspace: currentWorkspaceEnv(),
        force,
      }),
    [path],
  );

  // Load on path change.
  useEffect(() => {
    let cancelled = false;
    saveQueueRef.current = { path, pending: Promise.resolve(true) };
    // "Open anyway" is a per-file decision; a new path starts unforced.
    forceRef.current = false;
    diskMtimeRef.current = undefined;
    diskStampRef.current = undefined;
    setDoc({ status: "loading" });
    setDirty(false);

    readFromDisk(forceRef.current)
      .then((res) => {
        if (!cancelled) adoptRead(res);
      })
      .catch((e) => {
        if (!cancelled) setDoc({ status: "error", message: String(e) });
      });

    return () => {
      cancelled = true;
      saveQueueRef.current = null;
      clearAutoSaveTimer();
    };
  }, [path, readFromDisk, adoptRead, clearAutoSaveTimer]);

  const openAnyway = useCallback(() => {
    forceRef.current = true;
    setDoc({ status: "loading" });
    readFromDisk(true)
      .then(adoptRead)
      .catch((e) => setDoc({ status: "error", message: String(e) }));
  }, [readFromDisk, adoptRead]);

  // Skipped while dirty: never clobber unsaved edits. Re-checked when the
  // read resolves, since typing can start while it is in flight.
  const reload = useCallback((): boolean => {
    if (dirtyRef.current) return false;
    void readFromDisk(forceRef.current)
      .then((res) => {
        if (!dirtyRef.current) adoptRead(res, true);
      })
      // Transient failures (e.g. ENOENT mid atomic-rename) must not replace
      // a healthy buffer with an error screen.
      .catch((e) => console.warn("[editor] reload failed", path, e));
    return true;
  }, [readFromDisk, adoptRead, path]);

  const save = useCallback(() => {
    clearAutoSaveTimer();
    return enqueueSave(saveChecked);
  }, [clearAutoSaveTimer, enqueueSave, saveChecked]);

  // Adopt externally formatted disk content as the saved baseline before the
  // matching editor dispatch lands, so the buffer never flashes dirty.
  const adoptDiskText = useCallback(
    (diskText: string, mtime: number, stamp?: string): string => {
      eolRef.current = detectEol(diskText);
      diskMtimeRef.current = mtime;
      if (stamp !== undefined) diskStampRef.current = stamp;
      const content = normalizeToLf(diskText);
      savedRef.current = content;
      setDirty(bufferRef.current !== content);
      return content;
    },
    [],
  );

  const onChange = useCallback(
    (next: string) => {
      bufferRef.current = next;
      const isDirty = next !== savedRef.current;
      setDirty(isDirty);

      clearAutoSaveTimer();

      const { autoSave: active, autoSaveDelay: delay } = autoSaveRef.current;
      if (active && isDirty) {
        timeoutRef.current = setTimeout(() => {
          save().catch((e) => console.error("[autosave]", e));
        }, delay);
      }
    },
    [clearAutoSaveTimer, save],
  );

  return { doc, dirty, onChange, save, reload, adoptDiskText, openAnyway };
}
