// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import type { ModelMessage } from "ai";

const KEEP_TAIL = 24;
const ELISION_TEXT = "[elided to save context; see prior tool call in history]";
const MUTATIONS = new Set([
  "edit",
  "multi_edit",
  "write_file",
  "create_directory",
]);
const NEEDS_APPROVAL = new Set([...MUTATIONS, "bash_run", "bash_background"]);
const encoder = new TextEncoder();
// Messages are never changed in place, so every step can reuse their sizes.
const measured = new WeakMap<ModelMessage, number>();

type ToolPart = {
  type: string;
  toolName?: string;
  toolCallId?: string;
  approvalId?: string;
  approved?: boolean;
  input?: unknown;
  output?: unknown;
};

type ReadCall = {
  path: string;
  index: number;
  window: string;
};

function payloadBytes(value: unknown): number {
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value))
    return value.byteLength;
  if (value instanceof URL) return value.href.length;
  return sizeof(
    typeof value === "string" ? value : JSON.stringify(value ?? ""),
  );
}

function sizeof(text: string): number {
  return encoder.encode(text).byteLength;
}

function messageBytes(message: ModelMessage): number {
  let bytes = measured.get(message);
  if (bytes === undefined) {
    bytes = measureMessage(message);
    measured.set(message, bytes);
  }
  return bytes;
}

function measureMessage(message: ModelMessage): number {
  if (typeof message.content === "string") return sizeof(message.content);
  return message.content.reduce((sum, part) => {
    switch (part.type) {
      case "text":
      case "reasoning":
        return sum + sizeof(part.text);
      case "image":
        return sum + payloadBytes(part.image);
      case "file":
        return sum + payloadBytes(part.data);
      case "tool-call":
        return sum + payloadBytes(part.input);
      case "tool-result":
        return sum + payloadBytes(part.output);
      default:
        return sum + 64;
    }
  }, 0);
}

function resultValue(part: ToolPart) {
  const output = part.output as { type?: string; value?: unknown } | undefined;
  if (
    output?.type !== "json" ||
    typeof output.value !== "object" ||
    !output.value
  )
    return;
  return output.value as {
    path?: unknown;
    content?: unknown;
    truncated?: boolean;
    ok?: boolean;
    error?: unknown;
    queued_for_plan_review?: boolean;
  };
}

function resultPath(part: ToolPart): string | undefined {
  const path = resultValue(part)?.path;
  return typeof path === "string" ? path : undefined;
}

function isCompleteRead(part: ToolPart): boolean {
  const value = resultValue(part);
  return typeof value?.content === "string" && !value.truncated && !value.error;
}

function fileMutationPath(part: ToolPart): string | undefined {
  if (
    part.type !== "tool-call" ||
    !part.toolName ||
    !MUTATIONS.has(part.toolName)
  )
    return;
  const path = (part.input as { path?: unknown } | undefined)?.path;
  return typeof path === "string" ? path : undefined;
}

function indexFileMutations(messages: readonly ModelMessage[]) {
  const pending = new Map<string, string>();
  const completed = new Map<string, number>();
  const approvals = new Map<string, string>();
  // Keep unclaimed calls across messages so a call and its approval request
  // split across adjacent assistant messages still pair up in order.
  const unclaimed = new Set<string>();

  for (const [index, message] of messages.entries()) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content as ToolPart[]) {
      const callId = part.toolCallId;
      if (
        part.type === "tool-call" &&
        callId &&
        NEEDS_APPROVAL.has(part.toolName ?? "")
      )
        unclaimed.add(callId);
      if (part.type === "tool-approval-request" && part.approvalId) {
        const requested = callId ?? unclaimed.values().next().value;
        if (requested) {
          approvals.set(part.approvalId, requested);
          unclaimed.delete(requested);
        }
      }
      if (part.type === "tool-approval-response") {
        const answered =
          callId ?? (part.approvalId && approvals.get(part.approvalId));
        if (answered) {
          unclaimed.delete(answered);
          // An approved call stays pending until its result arrives.
          if (part.approved === false) pending.delete(answered);
        }
      }
      if (!callId) continue;
      if (part.type === "tool-result") unclaimed.delete(callId);

      const path = fileMutationPath(part);
      if (path) pending.set(callId, path);
      if (part.type !== "tool-result" || !pending.delete(callId)) continue;
      const result = resultValue(part);
      const completedPath = resultPath(part);
      if (
        completedPath &&
        result?.ok === true &&
        !result.error &&
        !result.queued_for_plan_review
      ) {
        completed.set(completedPath, index);
      }
    }
  }
  return { pending, completed };
}

export function pendingFileMutations(
  messages: readonly ModelMessage[],
): Map<string, string> {
  return indexFileMutations(messages).pending;
}

function indexReads(
  messages: ModelMessage[],
  pendingCanonicalPaths: ReadonlyMap<string, string> | undefined,
) {
  const calls = new Map<string, ReadCall>();
  const { pending, completed } = indexFileMutations(messages);
  const latestByWindow = new Map<string, number>();
  const fullReads = new Map<string, number>();

  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content as ToolPart[]) {
      if (part.type !== "tool-call" || !part.toolCallId) continue;
      const input = part.input as
        | { path?: unknown; offset?: unknown; limit?: unknown }
        | undefined;
      if (typeof input?.path !== "string") continue;
      const path = input.path;
      if (part.toolName === "read_file") {
        calls.set(part.toolCallId, {
          path,
          index,
          window: JSON.stringify([input.offset, input.limit]),
        });
      }
    }
  }

  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content as ToolPart[]) {
      if (part.type !== "tool-result" || !part.toolCallId) continue;
      const call = calls.get(part.toolCallId);
      if (!call) continue;
      const path = resultPath(part);
      if (path) call.path = path;
      if (!isCompleteRead(part)) continue;
      latestByWindow.set(JSON.stringify([call.path, call.window]), call.index);
      if (call.window === "[null,null]") fullReads.set(call.path, call.index);
    }
  }

  const protectedPaths = new Set<string>();
  for (const [callId, path] of pending) {
    protectedPaths.add(pendingCanonicalPaths?.get(callId) ?? path);
  }
  return {
    calls,
    protectedPaths,
    stale(call: ReadCall, resultIndex: number) {
      const latestMatch =
        latestByWindow.get(JSON.stringify([call.path, call.window])) ?? -1;
      return (
        (!protectedPaths.has(call.path) &&
          (completed.get(call.path) ?? -1) > resultIndex) ||
        (fullReads.get(call.path) ?? -1) > call.index ||
        latestMatch > call.index
      );
    },
  };
}

export type CompactResult = {
  messages: ModelMessage[];
  compacted: boolean;
  droppedCount: number;
  elidedReadPaths: string[];
};

export function compactModelMessages(
  messages: ModelMessage[],
  contextLimit: number,
): ModelMessage[] {
  return compactModelMessagesDetailed(messages, contextLimit).messages;
}

export function compactModelMessagesDetailed(
  messages: ModelMessage[],
  contextLimit: number,
  systemPrompt = "",
  pendingCanonicalPaths?: ReadonlyMap<string, string>,
): CompactResult {
  const sizes = messages.map(messageBytes);
  let bytes = sizes.reduce((total, size) => total + size, sizeof(systemPrompt));
  const budget = contextLimit * 4;
  if (bytes < 0.55 * budget) {
    return { messages, compacted: false, droppedCount: 0, elidedReadPaths: [] };
  }

  const { calls, stale, protectedPaths } = indexReads(
    messages,
    pendingCanonicalPaths,
  );
  const elided = new Set<string>();
  const out = messages.slice();
  let droppedCount = 0;

  function elide(index: number, staleOnly: boolean): void {
    const message = out[index];
    if (!Array.isArray(message.content)) return;
    let changed = false;
    const content = (message.content as ToolPart[]).map((part) => {
      if (
        part.type !== "tool-result" ||
        (part.output as { __elided?: boolean } | undefined)?.__elided
      )
        return part;
      const call = part.toolCallId ? calls.get(part.toolCallId) : undefined;
      if (staleOnly && (!call || !stale(call, index))) return part;
      if (call && !staleOnly && protectedPaths.has(call.path)) return part;
      if (call) elided.add(call.path);
      changed = true;
      return {
        ...part,
        output: { type: "text", value: ELISION_TEXT, __elided: true },
      };
    });
    if (!changed) return;
    out[index] = { ...message, content } as ModelMessage;
    const nextSize = messageBytes(out[index]);
    bytes += nextSize - sizes[index];
    sizes[index] = nextSize;
    droppedCount++;
  }

  for (let index = 0; index < out.length; index++) elide(index, true);
  if (bytes >= 0.7 * budget) {
    const tailStart = Math.max(0, out.length - KEEP_TAIL);
    for (let index = 0; index < tailStart && bytes >= 0.6 * budget; index++) {
      elide(index, false);
    }
    for (let index = tailStart; index < out.length && bytes > budget; index++) {
      elide(index, false);
    }
  }
  if (elided.size) {
    for (const message of out) {
      if (!Array.isArray(message.content)) continue;
      for (const part of message.content as ToolPart[]) {
        if (
          part.type !== "tool-result" ||
          !part.toolCallId ||
          !isCompleteRead(part)
        )
          continue;
        const call = calls.get(part.toolCallId);
        if (call) elided.delete(call.path);
      }
    }
  }
  return {
    messages: out,
    compacted: droppedCount > 0,
    droppedCount,
    elidedReadPaths: [...elided],
  };
}
