// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { tool } from "ai";
import { z } from "zod";
import { runSubagent } from "@/modules/ai/agents/runSubagent";
import { SUBAGENTS, type SubagentType } from "@/modules/ai/agents/registry";
import { useChatStore } from "@/modules/ai/store/chatStore";
import type { ToolContext } from "@/modules/ai/tools/context";

const TYPE_KEYS = Object.keys(SUBAGENTS) as [SubagentType, ...SubagentType[]];

export function buildSubagentTools(ctx: ToolContext) {
  return {
    run_subagent: tool({
      description: `Spawn an isolated subagent with its own restricted toolset and a fresh message history. Use when you need to delegate a self-contained read-only investigation (large search, code review, security audit) without polluting your own context. The subagent returns a single text summary; pick a 'type' that matches its job.

Types:
${TYPE_KEYS.map((k) => `- ${k}: ${SUBAGENTS[k].description}`).join("\n")}

Auto-executes (no approval) - subagents are read-only by design.`,
      inputSchema: z.object({
        type: z.enum(TYPE_KEYS),
        prompt: z
          .string()
          .describe(
            "Self-contained instruction. The subagent has no memory of prior conversation - include all relevant context.",
          ),
        description: z
          .string()
          .optional()
          .describe("Short label shown in the chat UI for the spawn card."),
      }),
      execute: async ({ type, prompt, description }, { abortSignal }) => {
        const state = useChatStore.getState();
        const sessionId = ctx.getSessionId();
        const model = ctx.subagentModel ?? {
          keys: state.apiKeys,
          modelId: state.selectedModelId,
        };
        try {
          const r = await runSubagent({
            type,
            prompt,
            ...model,
            abortSignal,
            toolContext: ctx,
            onStep: (label) => {
              if (sessionId)
                useChatStore
                  .getState()
                  .patchSessionAgentMeta(sessionId, { step: label });
            },
            onUsage: (delta) => {
              if (!sessionId) return;
              const current = useChatStore.getState();
              const usage = current.agentMetaBySession[sessionId]?.tokens;
              current.patchSessionAgentMeta(sessionId, {
                tokens: {
                  inputTokens: (usage?.inputTokens ?? 0) + delta.inputTokens,
                  outputTokens: (usage?.outputTokens ?? 0) + delta.outputTokens,
                  cachedInputTokens:
                    (usage?.cachedInputTokens ?? 0) + delta.cachedInputTokens,
                },
              });
            },
          });
          return {
            type,
            description,
            summary: r.summary,
            stepCount: r.stepCount,
            durationMs: r.durationMs,
          };
        } catch (e) {
          return { error: String(e), type };
        }
      },
    }),
  } as const;
}
