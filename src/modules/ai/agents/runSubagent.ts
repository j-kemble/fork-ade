// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { stepCountIs, type ToolSet } from "ai";
import { collectStreamText } from "@/modules/ai/lib/collectStreamText";
import { DEFAULT_MODEL_ID, type ModelId } from "@/modules/ai/config";
import {
  buildConfiguredLanguageModel,
  type AgentUsage,
  type LocalProviderConfig,
} from "@/modules/ai/lib/agent";
import type { ProviderKeys } from "@/modules/ai/lib/keyring";
import type { ToolContext } from "@/modules/ai/tools/context";
import { buildFsTools } from "@/modules/ai/tools/fs";
import { buildSearchTools } from "@/modules/ai/tools/search";
import { SUBAGENTS, type SubagentType } from "@/modules/ai/agents/registry";

const SUBAGENT_MAX_STEPS = 12;

type Args = {
  type: SubagentType;
  prompt: string;
  keys: ProviderKeys;
  modelId: string;
  toolContext: ToolContext;
  local?: LocalProviderConfig;
  abortSignal?: AbortSignal;
  onUsage?: (usage: AgentUsage) => void;
  onStep?: (label: string) => void;
};

type RunResult = {
  summary: string;
  stepCount: number;
  durationMs: number;
};

export async function runSubagent({
  type,
  prompt,
  keys,
  modelId,
  toolContext,
  local,
  abortSignal,
  onUsage,
  onStep,
}: Args): Promise<RunResult> {
  const def = SUBAGENTS[type];
  if (!def) throw new Error(`unknown subagent type: ${type}`);

  const context = { ...toolContext, readCache: new Map() };
  const readOnly: Record<string, unknown> = {
    ...buildFsTools(context),
    ...buildSearchTools(context),
  };
  const tools: Record<string, unknown> = {};
  for (const t of def.tools) {
    if (t in readOnly) tools[t] = readOnly[t];
  }

  const model = await buildConfiguredLanguageModel(modelId, keys, local);

  const start = Date.now();
  abortSignal?.throwIfAborted();
  const { text, steps } = await collectStreamText({
    model,
    system: def.systemPrompt,
    prompt,
    tools: tools as ToolSet,
    abortSignal,
    stopWhen: stepCountIs(SUBAGENT_MAX_STEPS),
    onStepFinish: ({ toolCalls, usage }) => {
      const last = toolCalls?.[toolCalls.length - 1];
      if (last) onStep?.(`${type}: ${last.toolName}`);
      // Per step, so a later failure cannot lose tokens already spent.
      if (!usage) return;
      onUsage?.({
        inputTokens: usage.inputTokens ?? 0,
        outputTokens: usage.outputTokens ?? 0,
        cachedInputTokens: usage.inputTokenDetails?.cacheReadTokens ?? 0,
      });
    },
  });

  return {
    summary: text || "(no output)",
    stepCount: steps.length,
    durationMs: Date.now() - start,
  };
}

export const DEFAULT_SUBAGENT_MODEL: ModelId = DEFAULT_MODEL_ID;
