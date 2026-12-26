// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { tool } from "ai";
import { z } from "zod";
import { approvalPayload } from "@/modules/ai/lib/approvals";
import { native } from "@/modules/ai/lib/native";
import {
  checkReadable,
  checkReadableCanonical,
} from "@/modules/ai/lib/security";
import {
  checkPlanSnapshot,
  mutationTarget,
  readFileSnapshot,
} from "@/modules/ai/lib/approvalFiles";
import { describeRead, readWindow } from "@/modules/ai/lib/fileEdits";
import { newQueuedEditId, usePlanStore } from "@/modules/ai/store/planStore";
import { currentWorkspaceEnv } from "@/modules/workspace";
import { resolvePath, type ToolContext } from "@/modules/ai/tools/context";

export function buildFsTools(ctx: ToolContext) {
  return {
    read_file: tool({
      description:
        "Read a UTF-8 text file. Defaults to the first 2000 lines (capped at 25KB). Pass `offset`/`limit` for line-based windowing of large files. Refuses binary, oversized, or sensitive files (.env, keys, credentials). If you call this on the same path twice in a session without edits in between, the second call returns `unchanged: true` instead of re-emitting the content - re-read the prior tool result.",
      inputSchema: z.object({
        path: z
          .string()
          .describe("Absolute path, or relative to the active terminal cwd."),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("0-based start line. Default 0."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(10000)
          .optional()
          .describe("Max lines to return. Default 2000."),
      }),
      execute: async ({ path, offset, limit }) => {
        let abs = path;
        try {
          const workspace = currentWorkspaceEnv();
          abs = resolvePath(path, ctx.getCwd());
          const safety = await checkReadableCanonical(abs, (target) =>
            native.canonicalize(target, workspace),
          );
          if (!safety.ok) return { error: safety.reason, path: abs };
          abs = safety.canonical;
          const r = await native.readFile(abs, workspace);
          if (r.kind === "binary")
            return { error: "binary file refused", path: abs, size: r.size };
          if (r.kind === "toolarge") {
            return {
              error: `file too large (${r.size} bytes, limit ${r.limit})`,
              path: abs,
            };
          }
          const { complete, truncated, start_line, end_line, ...window } =
            readWindow(r.content, offset, limit);
          const entry = describeRead(r.content, complete);
          const prior = ctx.readCache.get(abs);
          ctx.readCache.set(abs, entry);
          if (
            complete &&
            prior?.complete &&
            prior.size === r.size &&
            prior.hash === entry.hash
          ) {
            return { path: abs, unchanged: true, size: r.size };
          }
          return {
            path: abs,
            ...window,
            size: r.size,
            ...(offset !== undefined || limit !== undefined
              ? { start_line, end_line }
              : {}),
            ...(truncated
              ? {
                  truncated: true,
                  hint: "call read_file with offset to continue",
                }
              : {}),
          };
        } catch (error) {
          return { error: String(error), path: abs };
        }
      },
    }),

    list_directory: tool({
      description:
        "List immediate entries (files + directories) in a directory. Hidden entries are omitted.",
      inputSchema: z.object({
        path: z
          .string()
          .describe("Absolute path, or relative to the active terminal cwd."),
      }),
      execute: async ({ path }) => {
        let abs = path;
        try {
          const workspace = currentWorkspaceEnv();
          abs = resolvePath(path, ctx.getCwd());
          const safety = await checkReadableCanonical(abs, (target) =>
            native.canonicalize(target, workspace),
          );
          if (!safety.ok) return { error: safety.reason, path: abs };
          abs = safety.canonical;
          const entries = await native.readDir(abs, workspace);
          return {
            path: abs,
            entries: entries
              .filter((entry) => checkReadable(resolvePath(entry.name, abs)).ok)
              .map((entry) => ({ name: entry.name, kind: entry.kind })),
          };
        } catch (e) {
          return { error: String(e), path: abs };
        }
      },
    }),

    write_file: tool({
      description:
        "Create or overwrite a file with the given content. Always asks the user before running. Prefer `edit` / `multi_edit` for in-place changes - only use `write_file` for creating a brand-new file or fully replacing a tiny one.",
      inputSchema: z.object({
        path: z.string(),
        content: z.string(),
      }),
      needsApproval: true,
      execute: async ({ path, content }, { toolCallId }) => {
        let targetPath = path;
        try {
          const { abs, pin, workspace } = await mutationTarget(
            ctx,
            toolCallId,
            path,
            approvalPayload({ content }),
          );
          targetPath = abs;
          const plan = usePlanStore.getState();
          if (plan.active) {
            const snapshot = await readFileSnapshot(abs, workspace, true);
            checkPlanSnapshot(pin, true, snapshot);
            plan.enqueue({
              id: newQueuedEditId(),
              kind: "write_file",
              path: abs,
              workspace,
              baseContent: snapshot.baseContent,
              baseMtime: snapshot.expectedMtime,
              baseStamp: snapshot.expectedStamp,
              isNewFile: snapshot.isNewFile,
              content,
              readCache: ctx.readCache,
            });
            return { path: abs, queued_for_plan_review: true, ok: true };
          }

          checkPlanSnapshot(pin, false);
          await native.writeFile(abs, content, {
            expectedMtime: pin?.expectedMtime,
            expectedStamp: pin?.expectedStamp,
            expectedNotExists: pin?.isNewFile,
            workspace,
          });
          const entry = describeRead(content, false);
          ctx.readCache.set(abs, entry);
          return { path: abs, bytesWritten: entry.size, ok: true };
        } catch (error) {
          return { error: String(error), path: targetPath };
        }
      },
    }),

    create_directory: tool({
      description:
        "Create a directory (and any missing parents). Always asks the user before running.",
      inputSchema: z.object({
        path: z.string(),
      }),
      needsApproval: true,
      execute: async ({ path }, { toolCallId }) => {
        let targetPath = path;
        try {
          const { abs, pin, workspace } = await mutationTarget(
            ctx,
            toolCallId,
            path,
            approvalPayload({}),
          );
          targetPath = abs;
          const plan = usePlanStore.getState();
          checkPlanSnapshot(pin, plan.active);
          if (plan.active) {
            plan.enqueue({
              id: newQueuedEditId(),
              kind: "create_directory",
              path: abs,
              workspace,
              baseContent: "",
              isNewFile: true,
            });
            return { path: abs, queued_for_plan_review: true, ok: true };
          }
          await native.createDir(abs, workspace);
          return { path: abs, ok: true };
        } catch (error) {
          return { error: String(error), path: targetPath };
        }
      },
    }),
  } as const;
}
