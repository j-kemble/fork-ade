// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { create } from "zustand";
import type { WorkspaceEnv } from "@/modules/workspace";
import type { ToolContext } from "@/modules/ai/tools/context";

export type PendingApprovalTarget = {
  approvalId: string;
  workspace: WorkspaceEnv;
  absPath?: string;
  cwd?: string;
  expectedMtime?: number;
  expectedStamp?: string;
  isNewFile?: boolean;
  baseContent?: string;
  reviewedContent?: string;
  proposedContent?: string;
  planMode?: boolean;
  preflightError?: string;
  /** What the user reviewed, from `approvalPayload`. */
  payload?: string;
};

type ApprovalState = {
  pendingApprovals: Map<string, PendingApprovalTarget>;
};

export const useApprovalStore = create<ApprovalState>(() => ({
  pendingApprovals: new Map(),
}));

type ToolPayload = {
  command?: unknown;
  timeout_secs?: unknown;
  content?: unknown;
  edits?: unknown;
  old_string?: unknown;
  new_string?: unknown;
  replace_all?: unknown;
};

/** Canonical form of the input fields that decide what an approved tool does. */
export function approvalPayload(input: ToolPayload): string {
  const edits = input.old_string === undefined ? input.edits : [input];
  return JSON.stringify([
    input.command,
    input.timeout_secs ?? null,
    input.content,
    Array.isArray(edits)
      ? edits.map((edit: ToolPayload | null) => [
          edit?.old_string,
          edit?.new_string,
          edit?.replace_all === true,
        ])
      : null,
  ]);
}

export function approvalKey(sessionId: string, toolCallId: string): string {
  return JSON.stringify([sessionId, toolCallId]);
}

export function pinApproval(
  sessionId: string,
  toolCallId: string,
  target: PendingApprovalTarget,
): void {
  useApprovalStore.setState(({ pendingApprovals }) => ({
    pendingApprovals: new Map(pendingApprovals).set(
      approvalKey(sessionId, toolCallId),
      target,
    ),
  }));
}

export function clearApprovals(
  sessionId: string,
  keep?: ReadonlySet<string>,
): void {
  useApprovalStore.setState(({ pendingApprovals }) => {
    const next = new Map(pendingApprovals);
    for (const key of next.keys()) {
      const [id, toolCallId] = JSON.parse(key) as [string, string];
      if (id === sessionId && !keep?.has(toolCallId)) next.delete(key);
    }
    return next.size === pendingApprovals.size
      ? { pendingApprovals }
      : { pendingApprovals: next };
  });
}

export function consumeApproval(
  ctx: ToolContext,
  toolCallId: string,
  payload: string,
): PendingApprovalTarget | undefined {
  const id = ctx.getSessionId();
  if (!id || !ctx.requirePinnedApprovals) return undefined;
  const key = approvalKey(id, toolCallId);
  const { pendingApprovals } = useApprovalStore.getState();
  const target = pendingApprovals.get(key);
  if (!target)
    throw new Error(
      "The reviewed tool target is unavailable. Request approval again.",
    );
  const next = new Map(pendingApprovals);
  next.delete(key);
  useApprovalStore.setState({ pendingApprovals: next });
  if (target.preflightError) throw new Error(target.preflightError);
  if (target.payload !== undefined && target.payload !== payload)
    throw new Error(
      "conflict: the tool input changed after it was reviewed. Request approval again.",
    );
  return target;
}
