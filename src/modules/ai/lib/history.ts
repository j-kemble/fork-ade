// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import type { UIMessage } from "ai";

const INCOMPLETE = new Set([
  "input-streaming",
  "input-available",
  "approval-requested",
  "approval-responded",
]);

export function repairIncompleteToolParts(messages: UIMessage[]): UIMessage[] {
  let lastUser = messages.length - 1;
  while (lastUser >= 0 && messages[lastUser].role !== "user") lastUser--;
  return messages.map((message, index) => {
    if (index >= lastUser || message.role !== "assistant") return message;
    let changed = false;
    const parts = message.parts.map((part) => {
      if (
        (part.type !== "dynamic-tool" && !part.type.startsWith("tool-")) ||
        !("state" in part) ||
        !INCOMPLETE.has(part.state ?? "")
      )
        return part;
      changed = true;
      const { approval: _approval, ...call } = part as typeof part & {
        approval?: unknown;
      };
      return {
        ...call,
        state: "output-error",
        errorText: "Interrupted before completion; outcome unknown.",
      } as typeof part;
    });
    return changed ? { ...message, parts } : message;
  });
}
