// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { useChat, type UIMessage } from "@ai-sdk/react";
import { isToolUIPart, type ToolUIPart } from "ai";
import { useEffect, useMemo, useRef } from "react";
import {
  approvalKey,
  approvalPayload,
  clearApprovals,
  pinApproval,
  useApprovalStore,
  type PendingApprovalTarget,
} from "@/modules/ai/lib/approvals";
import {
  readFileSnapshot,
  resolveWritable,
} from "@/modules/ai/lib/approvalFiles";
import { applyTextEdits, type EditOperation } from "@/modules/ai/lib/fileEdits";
import { native } from "@/modules/ai/lib/native";
import { checkShellCommand } from "@/modules/ai/lib/security";
import { getOrCreateChat } from "@/modules/ai/store/chatRuntime";
import { flushPersist, useChatStore } from "@/modules/ai/store/chatStore";
import { usePlanStore } from "@/modules/ai/store/planStore";
import { resolvePath } from "@/modules/ai/tools/context";
import { shellApprovalCwd } from "@/modules/ai/tools/shell";
import { currentWorkspaceEnv } from "@/modules/workspace";

export type DiffOpenInput = {
  path: string;
  originalContent: string;
  proposedContent: string;
  approvalId: string;
  isNewFile: boolean;
};

export type AgentRunBridgeProps = {
  openAiDiffTab: (input: DiffOpenInput) => number | null;
  closeAiDiffTab: (approvalId: string) => void;
};

export function AgentRunBridge(props: AgentRunBridgeProps) {
  const sessionId = useChatStore((s) => s.activeSessionId);
  if (!sessionId) return null;
  return <Bridge key={sessionId} sessionId={sessionId} {...props} />;
}

const FILE_TOOLS = new Set([
  "tool-write_file",
  "tool-edit",
  "tool-multi_edit",
  "tool-create_directory",
]);
const SHELL_TOOLS = new Set(["tool-bash_run", "tool-bash_background"]);

function pendingParts(messages: UIMessage[]) {
  const last = messages[messages.length - 1];
  if (last?.role !== "assistant") return [];
  return last.parts.filter(
    (part): part is PendingPart =>
      isToolUIPart(part) &&
      (part.state === "approval-requested" ||
        part.state === "approval-responded"),
  );
}

type PendingPart = Extract<
  ToolUIPart,
  { state: "approval-requested" | "approval-responded" }
>;
type ApprovalSnapshot = {
  cwd: string | null;
  workspace: PendingApprovalTarget["workspace"];
  planMode: boolean;
};

async function preflight(
  part: PendingPart,
  sessionId: string,
  snapshot: ApprovalSnapshot,
): Promise<{ target: PendingApprovalTarget; diff?: DiffOpenInput }> {
  const { cwd, workspace, planMode } = snapshot;
  const approvalId = part.approval.id;
  const input = (part.input ?? {}) as Record<string, unknown>;
  const target: PendingApprovalTarget = {
    approvalId,
    workspace,
    planMode,
    // Only `bash_run` takes a timeout. Elsewhere the tool never sees one.
    payload: approvalPayload(
      part.type === "tool-bash_run"
        ? input
        : { ...input, timeout_secs: undefined },
    ),
  };
  try {
    if (SHELL_TOOLS.has(part.type)) {
      const safety = checkShellCommand(String(input.command ?? ""));
      if (!safety.ok) throw new Error(safety.reason);
      if (planMode)
        throw new Error("Shell commands are unavailable in plan mode");
      let pinnedCwd: string | null;
      if (part.type === "tool-bash_run") {
        pinnedCwd = await shellApprovalCwd(sessionId, cwd, workspace);
      } else {
        const requested =
          typeof input.cwd === "string" ? resolvePath(input.cwd, cwd) : cwd;
        pinnedCwd = requested && (await native.canonicalize(requested, workspace));
      }
      if (!pinnedCwd)
        throw new Error("No workspace cwd is available for this command");
      target.cwd = pinnedCwd;
      return { target };
    }
    if (!FILE_TOOLS.has(part.type)) return { target };
    if (typeof input.path !== "string") throw new Error("Path is required");
    const abs = await resolveWritable(resolvePath(input.path, cwd), workspace);
    target.absPath = abs;
    if (part.type === "tool-create_directory") return { target };
    const file = await readFileSnapshot(abs, workspace, planMode);
    target.baseContent = file.baseContent;
    target.reviewedContent = file.content;
    target.expectedMtime = file.expectedMtime;
    target.expectedStamp = file.expectedStamp;
    target.isNewFile = file.isNewFile;
    let proposed: string;
    if (part.type === "tool-write_file") {
      if (typeof input.content !== "string")
        throw new Error("File content is required");
      proposed = input.content;
    } else {
      if (file.isNewFile && !planMode) throw new Error("File does not exist");
      const edits = (
        part.type === "tool-edit" ? [input] : input.edits
      ) as EditOperation[];
      if (!Array.isArray(edits) || !edits.length)
        throw new Error("No edits supplied");
      const result = applyTextEdits(file.content, edits);
      if (result.error !== undefined) throw new Error(result.error);
      proposed = result.content;
    }
    target.proposedContent = proposed;
    return { target, diff: diffForTarget(target) };
  } catch (error) {
    return { target: { ...target, preflightError: String(error) } };
  }
}

function diffForTarget(
  target: PendingApprovalTarget,
): DiffOpenInput | undefined {
  if (
    !target.absPath ||
    target.proposedContent === undefined ||
    target.preflightError
  )
    return undefined;
  return {
    approvalId: target.approvalId,
    path: target.absPath,
    originalContent: target.reviewedContent ?? "",
    proposedContent: target.proposedContent,
    isNewFile: target.isNewFile ?? false,
  };
}

function Bridge({
  sessionId,
  openAiDiffTab,
  closeAiDiffTab,
}: AgentRunBridgeProps & { sessionId: string }) {
  const chat = useMemo(() => getOrCreateChat(sessionId), [sessionId]);
  const { messages, addToolApprovalResponse } = useChat<UIMessage>({
    chat,
    experimental_throttle: 48,
  });
  const openMini = useChatStore((s) => s.openMini);
  const approvalsPending = useChatStore((s) => s.agentMeta.approvalsPending);
  const setApprovalResponder = useChatStore((s) => s.setApprovalResponder);
  const openedRef = useRef(new Set<string>());
  const snapshotsRef = useRef(new Map<string, ApprovalSnapshot>());
  const inFlightPreflightRef = useRef(new Set<string>());
  const mountedRef = useRef(false);
  const messagesRef = useRef(messages);
  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  useEffect(() => {
    setApprovalResponder((id, approved) => {
      const part = pendingParts(chat.messages).find(
        (part) => part.approval.id === id,
      );
      if (part?.state !== "approval-requested") return;
      const target = useApprovalStore
        .getState()
        .pendingApprovals.get(approvalKey(chat.id, part.toolCallId));
      if (approved && (!target || target.preflightError)) return;
      void addToolApprovalResponse({ id, approved });
    });
    return () => setApprovalResponder(null);
  }, [chat, setApprovalResponder, addToolApprovalResponse]);

  useEffect(() => {
    if (approvalsPending > 0) openMini();
  }, [approvalsPending, openMini]);

  useEffect(() => () => flushPersist(sessionId), [sessionId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const fileMutationFingerprint = useMemo(
    () =>
      pendingParts(messages)
        .map((part) => `${part.toolCallId}:${part.state}`)
        .join("|"),
    [messages],
  );

  useEffect(() => {
    const parts = fileMutationFingerprint
      ? pendingParts(messagesRef.current)
      : [];
    const pendingIds = new Set(
      parts
        .filter((part) => part.state === "approval-requested")
        .map((part) => part.approval.id),
    );
    for (const id of openedRef.current) {
      if (!pendingIds.has(id)) {
        openedRef.current.delete(id);
        closeAiDiffTab(id);
      }
    }
    const keep = new Set(parts.map((part) => part.toolCallId));
    clearApprovals(sessionId, keep);
    for (const id of snapshotsRef.current.keys()) {
      if (!keep.has(id)) snapshotsRef.current.delete(id);
    }
    const cwd =
      useChatStore.getState().live.getCwd() ??
      useChatStore.getState().live.getWorkspaceRoot();
    const workspace = currentWorkspaceEnv();
    const planMode = usePlanStore.getState().active;
    const inFlight = inFlightPreflightRef.current;
    for (const part of parts) {
      if (
        part.state !== "approval-requested" ||
        openedRef.current.has(part.approval.id)
      )
        continue;
      const prior = useApprovalStore
        .getState()
        .pendingApprovals.get(approvalKey(sessionId, part.toolCallId));
      if (prior) {
        const diff = diffForTarget(prior);
        openedRef.current.add(part.approval.id);
        if (diff) openAiDiffTab(diff);
        continue;
      }
      if (inFlight.has(part.toolCallId)) continue;
      inFlight.add(part.toolCallId);
      const snapshot = snapshotsRef.current.get(part.toolCallId) ?? {
        cwd,
        workspace,
        planMode,
      };
      snapshotsRef.current.set(part.toolCallId, snapshot);
      void preflight(part, sessionId, snapshot)
        .then(({ target, diff }) => {
          // A run outlives the effect that started it, so check that this
          // exact approval is still waiting instead of cancelling on re-run.
          const waiting = pendingParts(chat.messages).some(
            (pending) =>
              pending.state === "approval-requested" &&
              pending.approval.id === part.approval.id,
          );
          if (
            !waiting ||
            !mountedRef.current ||
            useChatStore.getState().activeSessionId !== sessionId
          )
            return;
          pinApproval(sessionId, part.toolCallId, target);
          openedRef.current.add(part.approval.id);
          if (diff) openAiDiffTab(diff);
        })
        .finally(() => inFlight.delete(part.toolCallId));
    }
  }, [chat, sessionId, fileMutationFingerprint, openAiDiffTab, closeAiDiffTab]);

  useEffect(() => {
    const opened = openedRef.current;
    return () => {
      for (const id of opened) closeAiDiffTab(id);
      opened.clear();
    };
  }, [closeAiDiffTab]);

  return null;
}
