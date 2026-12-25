// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { simulateReadableStream, tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { EMPTY_PROVIDER_KEYS } from "@/modules/ai/lib/keyring";
import type { ToolContext } from "@/modules/ai/tools/context";

const mocked = vi.hoisted(() => ({
  model: vi.fn<() => Promise<MockLanguageModelV3>>(),
  fs: vi.fn<(ctx: ToolContext) => object>(),
}));

vi.mock("@/modules/ai/lib/agent", () => ({
  buildConfiguredLanguageModel: mocked.model,
}));
vi.mock("@/modules/ai/tools/fs", () => ({ buildFsTools: mocked.fs }));
vi.mock("@/modules/ai/tools/search", () => ({ buildSearchTools: () => ({}) }));

import { runSubagent } from "@/modules/ai/agents/runSubagent";

const usage = {
  inputTokens: { total: 15, noCache: 12, cacheRead: 3, cacheWrite: 0 },
  outputTokens: { total: 8, text: 8, reasoning: 0 },
};

const context = { readCache: new Map() } as ToolContext;

const args = {
  type: "explore" as const,
  prompt: "Summarize the workspace",
  keys: EMPTY_PROVIDER_KEYS,
  modelId: "compat-custom",
  toolContext: context,
};

describe("streamed subagents", () => {
  it("drains with the caller's abort signal and reports usage and isolated tools", async () => {
    const model = new MockLanguageModelV3({
      doStream: {
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "summary" },
            { type: "text-delta", id: "summary", delta: "agent summary" },
            { type: "text-end", id: "summary" },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage,
            },
          ],
        }),
      },
    });
    mocked.model.mockResolvedValueOnce(model);
    mocked.fs.mockReturnValueOnce({});
    const onUsage = vi.fn();
    const controller = new AbortController();

    await expect(
      runSubagent({ ...args, abortSignal: controller.signal, onUsage }),
    ).resolves.toMatchObject({ summary: "agent summary", stepCount: 1 });
    expect(model.doStreamCalls[0].abortSignal?.aborted).toBe(false);
    expect(onUsage).toHaveBeenCalledOnce();
    expect(onUsage).toHaveBeenCalledWith({
      inputTokens: 15,
      outputTokens: 8,
      cachedInputTokens: 3,
    });
    expect(mocked.fs.mock.calls[0][0].readCache).not.toBe(context.readCache);
  });

  it("rejects a second-step provider error and keeps the first step's usage", async () => {
    const error = new Error("The provider rejected the second request");
    const model = new MockLanguageModelV3({
      doStream: async () => {
        if (model.doStreamCalls.length === 2) throw error;
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "stream-start", warnings: [] },
              {
                type: "tool-call",
                toolCallId: "read-1",
                toolName: "read_file",
                input: '{"path":"/repo/README.md"}',
              },
              {
                type: "finish",
                finishReason: { unified: "tool-calls", raw: "tool_calls" },
                usage,
              },
            ],
          }),
        };
      },
    });
    mocked.model.mockResolvedValueOnce(model);
    const execute = vi.fn(async () => "workspace contents");
    mocked.fs.mockReturnValueOnce({
      read_file: tool({ inputSchema: z.object({ path: z.string() }), execute }),
    });

    const onUsage = vi.fn();
    await expect(runSubagent({ ...args, onUsage })).rejects.toBe(error);
    expect(onUsage.mock.calls).toEqual([
      [{ inputTokens: 15, outputTokens: 8, cachedInputTokens: 3 }],
    ]);
    expect(execute).toHaveBeenCalledWith(
      { path: "/repo/README.md" },
      expect.anything(),
    );
    expect(model.doStreamCalls).toHaveLength(2);
  });
});
