// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { APICallError, simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it } from "vitest";
import { collectStreamText } from "@/modules/ai/lib/collectStreamText";

describe("collectStreamText", () => {
  it("preserves an initial provider rejection instead of replacing it with a no-output error", async () => {
    const error = new APICallError({
      url: "https://example.test/ai",
      requestBodyValues: {},
      statusCode: 401,
      message: "The provider rejected the current credentials",
    });
    const model = new MockLanguageModelV3({
      doStream: async () => {
        throw error;
      },
    });

    await expect(collectStreamText({ model, prompt: "Hello" })).rejects.toBe(
      error,
    );
  });

  it("rejects a provider error emitted after partial text", async () => {
    const error = new Error("The connection failed while generating text");
    const model = new MockLanguageModelV3({
      doStream: {
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "message" },
            { type: "text-delta", id: "message", delta: "Partial commit" },
            { type: "error", error },
          ],
        }),
      },
    });

    await expect(
      collectStreamText({ model, prompt: "Write a commit message" }),
    ).rejects.toBe(error);
  });

  it("rejects a provider finish reason of error even without a separate error event", async () => {
    const model = new MockLanguageModelV3({
      doStream: {
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "message" },
            { type: "text-delta", id: "message", delta: "Partial commit" },
            { type: "text-end", id: "message" },
            {
              type: "finish",
              finishReason: { unified: "error", raw: "error" },
              usage: {
                inputTokens: {
                  total: 1,
                  noCache: 1,
                  cacheRead: 0,
                  cacheWrite: 0,
                },
                outputTokens: { total: 2, text: 2, reasoning: 0 },
              },
            },
          ],
        }),
      },
    });

    await expect(
      collectStreamText({ model, prompt: "Write a commit message" }),
    ).rejects.toThrow("The AI provider ended the stream with an error.");
  });
});
