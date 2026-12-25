// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { convertToModelMessages, type UIMessage } from "ai";
import { describe, expect, it } from "vitest";
import { repairIncompleteToolParts } from "@/modules/ai/lib/history";

const user: UIMessage = {
  id: "next",
  role: "user",
  parts: [{ type: "text", text: "Continue" }],
};

function assistant(state: string, type = "tool-read_file"): UIMessage {
  return {
    id: "assistant",
    role: "assistant",
    parts: [
      {
        type,
        toolName: "read_file",
        toolCallId: "call",
        state,
        input: { path: "/file" },
        approval: { id: "approval", approved: true },
      },
    ],
  } as UIMessage;
}

describe("interrupted tool history", () => {
  it.each([
    "input-streaming",
    "input-available",
    "approval-requested",
    "approval-responded",
  ])(
    "adds a terminal tool result for %s before the next user turn",
    async (state) => {
      const original = assistant(state);
      const fixed = repairIncompleteToolParts([original, user]);
      expect(fixed[0].parts[0]).toMatchObject({
        state: "output-error",
        errorText: "Interrupted before completion; outcome unknown.",
      });
      expect(fixed[0].parts[0]).not.toHaveProperty("approval");
      expect(original.parts[0]).toHaveProperty("state", state);
      const converted = await convertToModelMessages(fixed);
      expect(converted[1]).toMatchObject({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call",
            output: { type: "error-text" },
          },
        ],
      });
    },
  );

  it("repairs dynamic tools and preserves a live approval continuation", () => {
    const prior = assistant("input-available", "dynamic-tool");
    const tail = assistant("approval-responded");
    const fixed = repairIncompleteToolParts([prior, user, tail]);
    expect(fixed[0].parts[0]).toHaveProperty("state", "output-error");
    expect(fixed[2]).toBe(tail);
  });
});
