// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import type { ModelMessage, SystemModelMessage } from "ai";
import type { ProviderId } from "@/modules/ai/config";

export type PreparedAgentPrompt = {
  system: SystemModelMessage[];
  messages: ModelMessage[];
};

export function prepareAgentPrompt(
  stableSystem: string,
  planInstructions: string | null,
  history: readonly ModelMessage[],
  provider: ProviderId,
): PreparedAgentPrompt {
  const system: SystemModelMessage[] = [
    { role: "system", content: stableSystem },
  ];
  if (planInstructions) {
    system.push({ role: "system", content: planInstructions });
  }
  const messages = history.slice();
  if (provider !== "anthropic") return { system, messages };

  system[0] = withAnthropicCacheMarker(system[0]);
  return { system, messages: rotateAnthropicCacheMarker(messages) };
}

export function rotateAnthropicCacheMarker(messages: ModelMessage[]): ModelMessage[] {
  const last = messages.length - 1;
  return messages.map((message, index) => {
    if (index === last) return withAnthropicCacheMarker(message);
    const anthropic = message.providerOptions?.anthropic;
    if (!anthropic || !("cacheControl" in anthropic)) return message;
    const { cacheControl: _marker, ...rest } = anthropic;
    return {
      ...message,
      providerOptions: { ...message.providerOptions, anthropic: rest },
    };
  });
}

function withAnthropicCacheMarker<T extends ModelMessage>(message: T): T {
  return {
    ...message,
    providerOptions: {
      ...(message.providerOptions ?? {}),
      anthropic: { ...message.providerOptions?.anthropic, cacheControl: { type: "ephemeral" } },
    },
  };
}
