// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { streamText, type ToolSet } from "ai";

export async function collectStreamText<TOOLS extends ToolSet>(
  options: Parameters<typeof streamText<TOOLS>>[0] & { onError?: never },
) {
  options.abortSignal?.throwIfAborted();
  let failure: { error: unknown } | undefined;
  const result = streamText<TOOLS>({
    ...options,
    onError: (event) => {
      failure ??= event;
    },
  });
  await result.consumeStream({
    onError: (error) => {
      failure ??= { error };
    },
  });
  if (failure) throw failure.error;
  options.abortSignal?.throwIfAborted();
  if ((await result.finishReason) === "error") {
    throw new Error("The AI provider ended the stream with an error.");
  }
  const [text, steps, totalUsage] = await Promise.all([
    result.text,
    result.steps,
    result.totalUsage,
  ]);
  return { text, steps, totalUsage };
}
