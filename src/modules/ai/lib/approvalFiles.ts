// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { native } from "@/modules/ai/lib/native";
import {
  checkReadableCanonical,
  checkWritableCanonical,
} from "@/modules/ai/lib/security";
import { planTarget } from "@/modules/ai/store/planStore";
import { currentWorkspaceEnv, type WorkspaceEnv } from "@/modules/workspace";
import {
  approvalKey,
  consumeApproval,
  useApprovalStore,
  type PendingApprovalTarget,
} from "@/modules/ai/lib/approvals";
import { resolvePath, type ToolContext } from "@/modules/ai/tools/context";

export async function resolvePendingEditPaths(
  calls: ReadonlyMap<string, string>,
  ctx: ToolContext,
): Promise<ReadonlyMap<string, string>> {
  if (!calls.size) return calls;
  const sessionId = ctx.getSessionId();
  const { pendingApprovals } = useApprovalStore.getState();
  const cwd = ctx.getCwd();
  const workspace = currentWorkspaceEnv();
  const resolved = new Map<string, string>();
  await Promise.all(
    Array.from(calls, async ([id, path]) => {
      const pin = sessionId
        ? pendingApprovals.get(approvalKey(sessionId, id))
        : undefined;
      if (pin?.absPath) {
        resolved.set(id, pin.absPath);
        return;
      }
      try {
        resolved.set(
          id,
          await resolveWritable(
            resolvePath(path, cwd),
            pin?.workspace ?? workspace,
          ),
        );
      } catch {
        // A refused or unresolved path cannot authorize a write.
      }
    }),
  );
  return resolved;
}

/**
 * Adds paths for mutations that appeared after the last resolution. A pinned
 * approval replaces an earlier guess, because the tool writes to the pin.
 */
export async function resolveNewPendingEditPaths(
  known: Map<string, string>,
  calls: ReadonlyMap<string, string>,
  ctx: ToolContext,
): Promise<void> {
  const sessionId = ctx.getSessionId();
  const { pendingApprovals } = useApprovalStore.getState();
  const added = new Map<string, string>();
  for (const [id, path] of calls) {
    const pinned =
      sessionId && pendingApprovals.get(approvalKey(sessionId, id))?.absPath;
    if (pinned) known.set(id, pinned);
    else if (!known.has(id)) added.set(id, path);
  }
  if (!added.size) return;
  for (const [id, path] of await resolvePendingEditPaths(added, ctx))
    known.set(id, path);
}

export async function resolveWritable(
  path: string,
  workspace: WorkspaceEnv,
): Promise<string> {
  const safety = await checkWritableCanonical(path, (target) =>
    native.canonicalize(target, workspace),
  );
  if (!safety.ok) throw new Error(safety.reason);
  return safety.canonical;
}

function missingFile(error: unknown): boolean {
  return /no such file|not found|os error (?:2|3)\b/i.test(String(error));
}

export async function readFileSnapshot(
  path: string,
  workspace: WorkspaceEnv,
  planMode: boolean,
) {
  const queued = planMode ? planTarget(path, workspace) : undefined;
  if (queued) {
    return {
      content: queued.proposedContent,
      baseContent: queued.baseContent,
      expectedMtime: queued.baseMtime,
      expectedStamp: queued.baseStamp,
      isNewFile: queued.isNewFile,
    };
  }
  const safety = await checkReadableCanonical(path, (target) =>
    native.canonicalize(target, workspace),
  );
  if (!safety.ok) throw new Error(safety.reason);
  if (safety.canonical !== path)
    throw new Error("conflict: file path changed during review");
  try {
    const file = await native.readFile(safety.canonical, workspace);
    if (file.kind === "binary") throw new Error("binary file refused");
    if (file.kind === "toolarge")
      throw new Error(`file too large (${file.size} bytes)`);
    return {
      content: file.content,
      baseContent: file.content,
      expectedMtime: file.mtime,
      expectedStamp: file.stamp,
      isNewFile: false,
    };
  } catch (error) {
    if (!missingFile(error)) throw error;
    return {
      content: "",
      baseContent: "",
      expectedMtime: undefined,
      expectedStamp: undefined,
      isNewFile: true,
    };
  }
}

export async function mutationTarget(
  ctx: ToolContext,
  toolCallId: string,
  path: string,
  payload: string,
) {
  const pin = consumeApproval(ctx, toolCallId, payload);
  const workspace = pin?.workspace ?? currentWorkspaceEnv();
  const requested = pin?.absPath ?? resolvePath(path, ctx.getCwd());
  const abs = await resolveWritable(requested, workspace);
  if (pin && abs !== pin.absPath)
    throw new Error("conflict: reviewed path now resolves elsewhere");
  return { abs, workspace, pin };
}

type FileVersion = Pick<PendingApprovalTarget, "expectedMtime" | "expectedStamp">;

export function matchesFileVersion(
  reviewed: FileVersion,
  snapshot: FileVersion | undefined,
): boolean {
  if (reviewed.expectedStamp !== undefined || snapshot?.expectedStamp !== undefined)
    return reviewed.expectedStamp === snapshot?.expectedStamp;
  return reviewed.expectedMtime === snapshot?.expectedMtime;
}

export function checkPlanSnapshot(
  pin: PendingApprovalTarget | undefined,
  planMode: boolean,
  snapshot?: FileVersion & { content: string; isNewFile: boolean },
): void {
  if (
    pin &&
    (pin.planMode !== planMode ||
      (planMode &&
        (pin.reviewedContent !== snapshot?.content ||
          !matchesFileVersion(pin, snapshot) ||
          pin.isNewFile !== snapshot?.isNewFile)))
  ) {
    throw new Error(
      "conflict: the reviewed plan changed. Request approval again.",
    );
  }
}
