// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { tool } from "ai";
import { z } from "zod";
import { approvalPayload } from "@/modules/ai/lib/approvals";
import { native } from "@/modules/ai/lib/native";
import {
  checkPlanSnapshot,
  matchesFileVersion,
  mutationTarget,
  readFileSnapshot,
} from "@/modules/ai/lib/approvalFiles";
import {
  applyTextEdits,
  describeRead,
  type EditOperation,
} from "@/modules/ai/lib/fileEdits";
import { newQueuedEditId, usePlanStore } from "@/modules/ai/store/planStore";
import type { ToolContext } from "@/modules/ai/tools/context";

async function applyEdits(
  ctx: ToolContext,
  toolCallId: string,
  path: string,
  edits: EditOperation[],
  kind: "edit" | "multi_edit",
) {
  let abs = path;
  try {
    const target = await mutationTarget(
      ctx,
      toolCallId,
      path,
      approvalPayload({ edits }),
    );
    abs = target.abs;
    const { pin, workspace } = target;
    const plan = usePlanStore.getState();
    if (!ctx.readCache.has(abs) && (!plan.active || !pin?.isNewFile)) {
      return {
        error:
          "must call read_file on this path first (read-before-edit invariant).",
        path: abs,
      };
    }
    const snapshot = await readFileSnapshot(abs, workspace, plan.active);
    if (snapshot.isNewFile && !plan.active)
      return { error: "file does not exist", path: abs };
    checkPlanSnapshot(pin, plan.active, snapshot);
    const result = applyTextEdits(snapshot.content, edits);
    if (result.error !== undefined) return { error: result.error, path: abs };
    const { content, replacements } = result;
    if (plan.active) {
      plan.enqueue({
        id: newQueuedEditId(),
        kind,
        path: abs,
        workspace,
        edits,
        baseContent: snapshot.baseContent,
        baseMtime: snapshot.expectedMtime,
        baseStamp: snapshot.expectedStamp,
        isNewFile: snapshot.isNewFile,
        readCache: ctx.readCache,
      });
      return {
        ok: true,
        queued_for_plan_review: true,
        replacements,
        path: abs,
      };
    }
    if (
      pin &&
      (!matchesFileVersion(pin, snapshot) ||
        pin.reviewedContent !== snapshot.content)
    ) {
      return {
        error: "conflict: file changed since it was reviewed",
        path: abs,
      };
    }
    await native.writeFile(abs, content, {
      expectedMtime: pin?.expectedMtime ?? snapshot.expectedMtime,
      expectedStamp: snapshot.expectedStamp,
      workspace,
    });
    const entry = describeRead(content, false);
    ctx.readCache.set(abs, entry);
    return { ok: true, replacements, bytesWritten: entry.size, path: abs };
  } catch (error) {
    return { error: String(error), path: abs };
  }
}

export function buildEditTools(ctx: ToolContext) {
  return {
    edit: tool({
      description:
        "Replace an exact string in a file. Requires read_file on this path first in the current session - this prevents blind edits. `old_string` must be unique in the file unless `replace_all: true`. Asks for user approval before writing.",
      inputSchema: z.object({
        path: z.string(),
        old_string: z
          .string()
          .describe(
            "Exact substring to replace. Must be unique unless replace_all.",
          ),
        new_string: z.string().describe("Replacement substring."),
        replace_all: z.boolean().optional(),
      }),
      needsApproval: true,
      execute: async (
        { path, old_string, new_string, replace_all },
        { toolCallId },
      ) =>
        applyEdits(
          ctx,
          toolCallId,
          path,
          [{ old_string, new_string, replace_all }],
          "edit",
        ),
    }),

    multi_edit: tool({
      description:
        "Apply several exact-string replacements to a single file atomically. Each edit is applied in order to the running buffer; if any edit's old_string is missing or non-unique, the whole batch aborts before writing. Requires prior read_file on the path. Asks for user approval before writing.",
      inputSchema: z.object({
        path: z.string(),
        edits: z
          .array(
            z.object({
              old_string: z.string(),
              new_string: z.string(),
              replace_all: z.boolean().optional(),
            }),
          )
          .min(1),
      }),
      needsApproval: true,
      execute: async ({ path, edits }, { toolCallId }) =>
        applyEdits(ctx, toolCallId, path, edits, "multi_edit"),
    }),
  } as const;
}
