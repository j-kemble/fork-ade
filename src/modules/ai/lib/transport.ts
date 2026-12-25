// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { currentWorkspaceEnv, workspaceScopeKey } from "@/modules/workspace";
import {
  checkReadable,
  checkReadableCanonical,
} from "@/modules/ai/lib/security";
import { clipUtf8 } from "@/modules/ai/lib/fileEdits";
import type { UIMessage } from "@ai-sdk/react";
import type { CustomEndpoint } from "@/modules/ai/config";
import { runAgentStream, type AgentUsageDelta } from "@/modules/ai/lib/agent";
import type {
  ProviderKeys,
  CustomEndpointKeys,
} from "@/modules/ai/lib/keyring";
import { formatAiError } from "@/modules/ai/lib/errors";
import { markOpenRouterModelBatchOnly } from "@/modules/ai/lib/openrouterModels";
import { native } from "@/modules/ai/lib/native";
import type { ToolContext } from "@/modules/ai/tools/tools";

const FORK_ADE_MD_MAX_BYTES = 32 * 1024;
type MemoryCacheEntry = { content: string | null; mtime: number };
const projectMemoryCache = new Map<string, MemoryCacheEntry>();

export async function readForkAdeMd(
  workspaceRoot: string | null,
): Promise<string | null> {
  if (!workspaceRoot) return null;
  const workspace = currentWorkspaceEnv();
  const key = `${workspaceScopeKey(workspace)}:${workspaceRoot}`;
  const cached = projectMemoryCache.get(key);
  if (cached && Date.now() - cached.mtime < 30_000) return cached.content;
  let content: string | null = null;
  try {
    const canonicalize = (path: string) => native.canonicalize(path, workspace);
    const root = await canonicalize(workspaceRoot);
    const path = `${workspaceRoot.replace(/[\\/]$/, "")}/FORK-ADE.md`;
    const safety = await checkReadableCanonical(path, canonicalize);
    if (safety.ok) {
      const canonical = await canonicalize(safety.canonical);
      const comparable = (value: string) => {
        const normalized = value.replace(/\\/g, "/").replace(/\/$/, "");
        return workspace.kind === "local" &&
          /^(?:[a-z]:|\/\/)/i.test(normalized)
          ? normalized.toLowerCase()
          : normalized;
      };
      if (
        checkReadable(canonical).ok &&
        comparable(canonical).startsWith(`${comparable(root)}/`)
      ) {
        const file = await native.readFile(canonical, workspace);
        if (file.kind === "text")
          content = clipUtf8(file.content, FORK_ADE_MD_MAX_BYTES);
      }
    }
  } catch {
    content = null;
  }
  projectMemoryCache.delete(key);
  projectMemoryCache.set(key, { content, mtime: Date.now() });
  const oldest = projectMemoryCache.keys().next().value;
  if (projectMemoryCache.size > 16 && oldest !== undefined)
    projectMemoryCache.delete(oldest);
  return content;
}

type LiveSnapshot = {
  cwd: string | null;
  terminalPrivate: boolean;
  workspaceRoot: string | null;
  activeFile: string | null;
};

type Deps = {
  getKeys: () => ProviderKeys;
  envByUser?: Map<string, string | null>;
  toolContext: ToolContext;
  getModelId: () => string;
  getCustomInstructions: () => string;
  getAgentPersona: () => { name: string; instructions: string } | null;
  getLive: () => LiveSnapshot;
  getLmstudioBaseURL?: () => string | undefined;
  getLmstudioModelId?: () => string | undefined;
  getMlxBaseURL?: () => string | undefined;
  getMlxModelId?: () => string | undefined;
  getOllamaBaseURL?: () => string | undefined;
  getOllamaModelId?: () => string | undefined;
  getOpenaiCompatibleBaseURL?: () => string | undefined;
  getOpenaiCompatibleModelId?: () => string | undefined;
  getOpenaiCompatibleContextLimit?: () => number | undefined;
  getOpenrouterModelId?: () => string | undefined;
  getOpenrouterModelContextLimit?: () => number | null | undefined;
  getOpenrouterModelSupportsTools?: () => boolean | null | undefined;
  getCustomEndpoints?: () => readonly CustomEndpoint[];
  getCustomEndpointKeys?: () => CustomEndpointKeys;
  onStep?: (step: string | null) => void;
  onUsage?: (delta: AgentUsageDelta) => void;
  onCompact?: (info: { droppedCount: number }) => void;
  onFinishMeta?: (info: { hitStepCap: boolean; finishReason: string }) => void;
  getPlanMode?: () => boolean;
};

type SendOptions = {
  messages: UIMessage[];
  abortSignal?: AbortSignal;
  [k: string]: unknown;
};

export function createContextAwareTransport(deps: Deps) {
  const envByUser = deps.envByUser ?? new Map<string, string | null>();
  const run = async (options: SendOptions) => {
    const live = deps.getLive();
    const modelId = deps.getModelId();
    const openrouterModelId = deps.getOpenrouterModelId?.();
    const keys = deps.getKeys();
    const messagesForRun = injectStableEnv(
      options.messages,
      envByUser,
      formatEnvBlock(live),
    );
    const projectMemory = await readForkAdeMd(live.workspaceRoot);
    const result = await runAgentStream({
      keys,
      modelId,
      customInstructions: deps.getCustomInstructions(),
      agentPersona: deps.getAgentPersona(),
      toolContext: deps.toolContext,
      onStep: deps.onStep,
      onUsage: deps.onUsage,
      onCompact: deps.onCompact,
      onFinishMeta: deps.onFinishMeta,
      lmstudioBaseURL: deps.getLmstudioBaseURL?.(),
      lmstudioModelId: deps.getLmstudioModelId?.(),
      mlxBaseURL: deps.getMlxBaseURL?.(),
      mlxModelId: deps.getMlxModelId?.(),
      ollamaBaseURL: deps.getOllamaBaseURL?.(),
      ollamaModelId: deps.getOllamaModelId?.(),
      openaiCompatibleBaseURL: deps.getOpenaiCompatibleBaseURL?.(),
      openaiCompatibleModelId: deps.getOpenaiCompatibleModelId?.(),
      openaiCompatibleContextLimit: deps.getOpenaiCompatibleContextLimit?.(),
      openrouterModelId,
      openrouterModelContextLimit: deps.getOpenrouterModelContextLimit?.(),
      openrouterModelSupportsTools: deps.getOpenrouterModelSupportsTools?.(),
      customEndpoints: deps.getCustomEndpoints?.(),
      customEndpointKeys: deps.getCustomEndpointKeys?.(),
      planMode: deps.getPlanMode?.(),
      projectMemory,
      uiMessages: messagesForRun,
      abortSignal: options.abortSignal,
    });
    return result.toUIMessageStream({
      originalMessages: options.messages,
      onError: (error) => {
        const message = formatAiError(error);
        if (
          modelId === "openrouter-custom" &&
          deps.getKeys().openrouter === keys.openrouter &&
          /batch-only model|only available through the batch api/i.test(message)
        ) {
          if (openrouterModelId)
            markOpenRouterModelBatchOnly(openrouterModelId);
        }
        return message;
      },
    });
  };

  return {
    sendMessages: run,
    async reconnectToStream(): Promise<null> {
      return null;
    },
  };
}

export function injectStableEnv(
  messages: UIMessage[],
  envByUser: Map<string, string | null>,
  env: string | null,
): UIMessage[] {
  let lastUser = messages.length - 1;
  while (lastUser >= 0 && messages[lastUser].role !== "user") lastUser--;
  const ids = new Set<string>();
  const updated = messages.map((message, index): UIMessage => {
    if (message.role !== "user") return message;
    ids.add(message.id);
    const textIndex = message.parts.findIndex((part) => part.type === "text");
    const text = message.parts[textIndex];
    if (text?.type === "text" && ENV_BLOCK_RE.test(text.text)) return message;
    if (!envByUser.has(message.id))
      envByUser.set(message.id, index === lastUser ? env : null);
    const captured = envByUser.get(message.id);
    if (!captured) return message;
    const parts: UIMessage["parts"] =
      text?.type === "text"
        ? message.parts.map((part, current) =>
            current === textIndex
              ? { ...text, text: `${captured}\n\n${text.text}` }
              : part,
          )
        : [{ type: "text", text: captured }, ...message.parts];
    return { ...message, parts };
  });
  for (const id of envByUser.keys()) if (!ids.has(id)) envByUser.delete(id);
  return updated;
}

const ENV_BLOCK_RE = /^<env>\n[\s\S]*?<\/env>\n*/;

export function stripEnvBlock(text: string): string {
  return text.replace(ENV_BLOCK_RE, "");
}

function formatEnvBlock(live: LiveSnapshot): string | null {
  const lines: string[] = [];
  if (live.workspaceRoot) lines.push(`workspace_root: ${live.workspaceRoot}`);
  if (live.cwd) lines.push(`active_terminal_cwd: ${live.cwd}`);
  if (live.activeFile) lines.push(`active_file: ${live.activeFile}`);
  if (live.terminalPrivate) lines.push("active_terminal_mode: private");
  if (lines.length === 0) return null;
  return `<env>\n${lines.join("\n")}\n</env>`;
}

export const CONTEXT_BLOCK_RE =
  /^<terminal-context[^>]*>[\s\S]*?<\/terminal-context>\n*/;

export function stripContextBlock(text: string): string {
  return text.replace(CONTEXT_BLOCK_RE, "");
}
