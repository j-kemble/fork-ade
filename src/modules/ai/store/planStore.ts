// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { create } from "zustand";
import { native } from "@/modules/ai/lib/native";
import {
  applyTextEdits,
  type EditOperation,
  type ReadCacheEntry,
} from "@/modules/ai/lib/fileEdits";
import { checkWritableCanonical } from "@/modules/ai/lib/security";
import { type WorkspaceEnv, workspaceScopeKey } from "@/modules/workspace";

export type PlanOperation = {
  id: string;
  kind: "write_file" | "edit" | "multi_edit" | "create_directory";
  path: string;
  workspace: WorkspaceEnv;
  baseContent: string;
  baseMtime?: number;
  baseStamp?: string;
  isNewFile: boolean;
  edits?: EditOperation[];
  content?: string;
  readCache?: Map<string, ReadCacheEntry>;
};

export type QueuedEdit = PlanOperation & {
  originalContent: string;
  proposedContent: string;
  composeError?: string;
  applyError?: string;
};

type PlanState = {
  active: boolean;
  applying: boolean;
  queue: QueuedEdit[];
  toggle: () => void;
  enable: () => void;
  disable: () => void;
  enqueue: (operation: PlanOperation) => void;
  removeOne: (id: string) => void;
  clear: () => void;
  applyAll: () => Promise<{ id: string; ok: boolean; error?: string }[]>;
};

let nextId = 1;
export function newQueuedEditId(): string {
  return `q-${Date.now().toString(36)}-${(nextId++).toString(36)}`;
}

function targetKey(
  operation: Pick<PlanOperation, "path" | "workspace">,
): string {
  return JSON.stringify([
    workspaceScopeKey(operation.workspace),
    operation.path,
  ]);
}

export function planTarget(path: string, workspace: WorkspaceEnv) {
  const key = targetKey({ path, workspace });
  const queue = usePlanStore.getState().queue;
  for (let index = queue.length - 1; index >= 0; index--) {
    const item = queue[index];
    if (
      item.kind !== "create_directory" &&
      !item.composeError &&
      targetKey(item) === key
    )
      return item;
  }
}

export function composePlan(
  operations: (PlanOperation & { applyError?: string })[],
): QueuedEdit[] {
  const buffers = new Map<string, string>();
  return operations.map((operation) => {
    const key = targetKey(operation);
    const originalContent = buffers.get(key) ?? operation.baseContent;
    if (operation.kind === "create_directory") {
      return {
        ...operation,
        composeError: undefined,
        originalContent: "",
        proposedContent: "",
      };
    }
    const result = operation.edits
      ? applyTextEdits(originalContent, operation.edits)
      : { content: operation.content ?? "", error: undefined };
    const proposedContent = result.content ?? originalContent;
    buffers.set(key, proposedContent);
    return {
      ...operation,
      originalContent,
      proposedContent,
      composeError: result.error,
    };
  });
}

function clearPathApplyErrors(
  queue: QueuedEdit[],
  changed: PlanOperation,
): QueuedEdit[] {
  const path = targetKey(changed);
  return queue.map((item) =>
    targetKey(item) === path ? { ...item, applyError: undefined } : item,
  );
}

export const usePlanStore = create<PlanState>((set, get) => ({
  active: false,
  applying: false,
  queue: [],
  toggle: () =>
    set((s) =>
      s.applying ? s : { active: !s.active, queue: s.active ? [] : s.queue },
    ),
  enable: () => set({ active: true }),
  disable: () => set((s) => (s.applying ? s : { active: false, queue: [] })),
  enqueue: (operation) => {
    if (get().applying) throw new Error("Plan review is being applied");
    set((s) => ({
      queue: composePlan([
        ...clearPathApplyErrors(s.queue, operation),
        operation,
      ]),
    }));
  },
  removeOne: (id) =>
    set((s) => {
      if (s.applying) return s;
      const removed = s.queue.find((item) => item.id === id);
      if (!removed) return s;
      const remaining = s.queue.filter((item) => item.id !== id);
      return { queue: composePlan(clearPathApplyErrors(remaining, removed)) };
    }),
  clear: () => set((s) => (s.applying ? s : { queue: [] })),
  async applyAll() {
    if (get().applying) return [];
    set((s) => ({
      applying: true,
      queue: s.queue.map((item) => ({ ...item, applyError: undefined })),
    }));
    const groups = new Map<string, QueuedEdit[]>();
    const results: { id: string; ok: boolean; error?: string }[] = [];
    const succeeded = new Set<string>();
    const failures = new Map<string, string>();
    try {
      let composed: QueuedEdit[] = [];
      try {
        composed = composePlan(get().queue);
      } catch (cause) {
        const error = String(cause);
        for (const { id } of get().queue) {
          failures.set(id, error);
          results.push({ id, ok: false, error });
        }
      }
      for (const item of composed) {
        const key = targetKey(item);
        const group = groups.get(key);
        if (group) group.push(item);
        else groups.set(key, [item]);
      }

      for (const items of groups.values()) {
        const first = items[0];
        const last = items[items.length - 1];
        const { path, workspace } = first;
        let error: string | undefined;
        try {
          const invalid = items.find(
            (item) =>
              item.composeError ||
              (item.kind !== first.kind &&
                (item.kind === "create_directory" ||
                  first.kind === "create_directory")),
          );
          if (invalid)
            throw new Error(
              invalid.composeError ?? "Conflicting operations on the same path",
            );
          const safety = await checkWritableCanonical(path, (target) =>
            native.canonicalize(target, workspace),
          );
          if (!safety.ok) throw new Error(safety.reason);
          if (safety.canonical !== path)
            throw new Error("conflict: reviewed path now resolves elsewhere");
          if (first.kind === "create_directory") {
            await native.createDir(path, workspace);
          } else {
            await native.writeFile(path, last.proposedContent, {
              expectedMtime: first.baseMtime,
              expectedStamp: first.baseStamp,
              expectedNotExists: first.isNewFile,
              workspace,
            });
          }
          for (const item of items) item.readCache?.delete(path);
        } catch (cause) {
          error = String(cause);
        }
        for (const item of items) {
          if (error) failures.set(item.id, error);
          else succeeded.add(item.id);
          results.push({ id: item.id, ok: error === undefined, error });
        }
      }
    } finally {
      set((s) => ({
        applying: false,
        queue: s.queue
          .filter((item) => !succeeded.has(item.id))
          .map((item) => ({
            ...item,
            applyError: failures.get(item.id),
          })),
      }));
    }
    return results;
  },
}));
