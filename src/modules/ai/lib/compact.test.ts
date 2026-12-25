// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import type { ModelMessage } from "ai";
import { describe, expect, it } from "vitest";
import {
  compactModelMessages,
  compactModelMessagesDetailed,
  pendingFileMutations,
} from "@/modules/ai/lib/compact";

const BIG = "x".repeat(2000);

function readCall(id: string, path: string, offset?: number): ModelMessage {
  return {
    role: "assistant",
    content: [
      {
        type: "tool-call",
        toolCallId: id,
        toolName: "read_file",
        input: { path, offset },
      },
    ],
  } as unknown as ModelMessage;
}

function readResult(id: string, value: string, path?: string): ModelMessage {
  return {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: id,
        output: { type: "json", value: { content: value, path } },
      },
    ],
  } as unknown as ModelMessage;
}

function writeCall(id: string, path: string): ModelMessage {
  return {
    role: "assistant",
    content: [
      {
        type: "tool-call",
        toolCallId: id,
        toolName: "write_file",
        input: { path },
      },
    ],
  } as unknown as ModelMessage;
}

function mutationResult(id: string, output: unknown): ModelMessage {
  return {
    role: "tool",
    content: [
      { type: "tool-result", toolCallId: id, toolName: "write_file", output },
    ],
  } as ModelMessage;
}

function writeResult(id: string, path: string): ModelMessage {
  return mutationResult(id, { type: "json", value: { path, ok: true } });
}

function outputOf(message: ModelMessage): { __elided?: boolean } {
  const parts = message.content as Array<{ output?: { __elided?: boolean } }>;
  return parts[0].output ?? {};
}

function isElided(message: ModelMessage): boolean {
  return outputOf(message).__elided === true;
}

describe("compactModelMessagesDetailed", () => {
  it("returns the input untouched when it fits the context budget", () => {
    const messages = [{ role: "user", content: "hi" }] as ModelMessage[];
    const result = compactModelMessagesDetailed(messages, 1000);
    expect(result.compacted).toBe(false);
    expect(result.messages).toBe(messages);
  });

  it("elides a read result once its file has been written", () => {
    const messages = [
      readCall("c1", "/a.txt"),
      readResult("c1", BIG),
      writeCall("c2", "/a.txt"),
      writeResult("c2", "/a.txt"),
      { role: "user", content: BIG } as ModelMessage,
    ];
    const result = compactModelMessagesDetailed(messages, 1000);
    expect(result.compacted).toBe(true);
    expect(isElided(result.messages[1])).toBe(true);
  });

  it("keeps the latest read of a path and elides the superseded one", () => {
    const messages = [
      readCall("c1", "/a.txt"),
      readResult("c1", BIG),
      readCall("c2", "/a.txt"),
      readResult("c2", BIG),
      { role: "user", content: BIG } as ModelMessage,
    ];
    const result = compactModelMessagesDetailed(messages, 1100);
    expect(isElided(result.messages[1])).toBe(true);
    expect(isElided(result.messages[3])).toBe(false);
  });

  it("preserves fresh reads after mutations and distinct read windows", () => {
    const history = [
      readCall("old", "/sample"),
      readResult("old", BIG),
      writeCall("mutation", "/sample"),
      writeResult("mutation", "/sample"),
      readCall("fresh", "/sample", 0),
      readResult("fresh", BIG),
      readCall("other-window", "/sample", 50),
      readResult("other-window", BIG),
    ];
    const result = compactModelMessagesDetailed(history, 1200);
    expect(result.elidedReadPaths).toEqual([]);
    expect(isElided(result.messages[1])).toBe(true);
    expect(isElided(result.messages[5])).toBe(false);
    expect(isElided(result.messages[7])).toBe(false);
  });

  it.each([
    ["pending approved", undefined],
    [
      "failed",
      { type: "json", value: { path: "/repo/a.txt", error: "conflict" } },
    ],
    ["denied", { type: "error-text", value: "Tool call execution denied." }],
    [
      "queued",
      {
        type: "json",
        value: { path: "/repo/a.txt", ok: true, queued_for_plan_review: true },
      },
    ],
  ])("retains the read and its cache entry for a %s edit", (kind, output) => {
    const approved: ModelMessage = {
      role: "tool",
      content: [
        {
          type: "tool-approval-response",
          approvalId: "approval",
          approved: true,
        },
      ],
    };
    const fillers: ModelMessage[] = Array.from({ length: 25 }, () => ({
      role: "user",
      content: "next",
    }));
    const result = compactModelMessagesDetailed(
      [
        readCall("read", "a.txt"),
        readResult("read", BIG, "/repo/a.txt"),
        ...fillers,
        writeCall("write", "a.txt"),
        ...(kind === "pending approved"
          ? [approved]
          : [mutationResult("write", output)]),
      ],
      kind === "pending approved" ? 700 : 1650,
      BIG,
      new Map([["write", "/repo/a.txt"]]),
    );
    expect(isElided(result.messages[1])).toBe(false);
    expect(result.elidedReadPaths).toEqual([]);
  });

  it.each([
    ["/repo/target.ts", undefined],
    ["../target.ts", new Map([["pending", "/repo/target.ts"]])],
  ])(
    "compacts unrelated large reads while an edit of %s awaits execution",
    (path, pinned) => {
      const target = "/repo/target.ts";
      const content = "x".repeat(25 * 1024);
      const messages = [
        readCall("target", target),
        readResult("target", content, target),
      ];
      for (let index = 0; index < 40; index++) {
        const id = `read-${index}`;
        const path = `/repo/unrelated-${index}.ts`;
        messages.push(readCall(id, path), readResult(id, content, path));
      }
      messages.push(writeCall("pending", path), {
        role: "tool",
        content: [
          {
            type: "tool-approval-response",
            approvalId: "approval",
            approved: true,
          },
        ],
      });
      const budget = 128_000;
      const result = compactModelMessagesDetailed(messages, budget, "", pinned);

      expect(pendingFileMutations(messages)).toEqual(
        new Map([["pending", path]]),
      );
      expect(
        new TextEncoder().encode(JSON.stringify(result.messages)).length / 4,
      ).toBeLessThanOrEqual(budget);
      expect(result.messages[1]).toBe(messages[1]);
      expect(result.elidedReadPaths).not.toContain(target);
      expect(result.elidedReadPaths).toContain("/repo/unrelated-0.ts");
      expect(isElided(result.messages[3])).toBe(true);
    },
  );

  it("does not protect a denied approval with no tool result yet", () => {
    const pending = writeCall("denied", "/repo/target");
    if (pending.role !== "assistant" || !Array.isArray(pending.content))
      throw new Error("Expected a tool call");
    pending.content.push({
      type: "tool-approval-request",
      approvalId: "denial",
      toolCallId: "denied",
    });
    const messages: ModelMessage[] = [
      pending,
      {
        role: "tool",
        content: [
          {
            type: "tool-approval-response",
            approvalId: "denial",
            approved: false,
          },
        ],
      },
    ];
    expect(pendingFileMutations(messages).size).toBe(0);
  });

  it("compacts recent unrelated reads when the tail alone exceeds the budget", () => {
    const content = "x".repeat(25 * 1024);
    const messages = [
      readCall("target", "/repo/target"),
      readResult("target", content, "/repo/target"),
      readCall("unrelated", "/repo/other"),
      readResult("unrelated", content, "/repo/other"),
      writeCall("pending", "/repo/target"),
    ];
    const result = compactModelMessagesDetailed(messages, 8000);
    expect(result.messages[1]).toBe(messages[1]);
    expect(result.elidedReadPaths).toEqual(["/repo/other"]);
  });

  it("matches relative calls using canonical result paths", () => {
    const result = compactModelMessagesDetailed(
      [
        readCall("read", "../a.txt"),
        readResult("read", BIG, "/repo/a.txt"),
        writeCall("write", "./a.txt"),
        writeResult("write", "/repo/a.txt"),
      ],
      1500,
      BIG,
    );
    expect(isElided(result.messages[1])).toBe(true);
    expect(result.elidedReadPaths).toEqual(["/repo/a.txt"]);
  });

  it("does not elide superseded reads while under the budget", () => {
    const messages = [
      readCall("c1", "/a.txt"),
      readResult("c1", "tiny"),
      readCall("c2", "/a.txt"),
      readResult("c2", "tiny"),
    ];
    const result = compactModelMessagesDetailed(messages, 100_000);
    expect(result.compacted).toBe(false);
    expect(isElided(result.messages[1])).toBe(false);
  });

  it("is idempotent: re-running does not re-elide an already-elided result", () => {
    const messages = [
      readCall("c1", "/a.txt"),
      readResult("c1", BIG),
      writeCall("c2", "/a.txt"),
      writeResult("c2", "/a.txt"),
      { role: "user", content: BIG } as ModelMessage,
    ];
    const once = compactModelMessagesDetailed(messages, 1000);
    const twice = compactModelMessagesDetailed(once.messages, 1000);
    expect(twice.compacted).toBe(false);
    expect(isElided(twice.messages[1])).toBe(true);
  });
});

describe("compactModelMessages", () => {
  it("returns the messages array from the detailed result", () => {
    const messages = [{ role: "user", content: "hi" }] as ModelMessage[];
    expect(compactModelMessages(messages, 1000)).toBe(messages);
  });
});
