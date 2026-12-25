// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { formatAiError } from "@/modules/ai/lib/errors";
import type { ReadCacheEntry } from "@/modules/ai/lib/fileEdits";
import { Chat, type UIMessage } from "@ai-sdk/react";
import {
  type ChatTransport,
  lastAssistantMessageIsCompleteWithApprovalResponses,
} from "ai";
import { firePendingReviewForSession } from "@/modules/agents/lib/review";
import { usePreferencesStore } from "@/modules/settings/preferences";
import { BUILTIN_AGENTS } from "@/modules/ai/lib/agents";
import { useAgentsStore } from "@/modules/ai/store/agentsStore";
import { usePlanStore } from "@/modules/ai/store/planStore";
import { createContextAwareTransport } from "@/modules/ai/lib/transport";
import type { ToolContext } from "@/modules/ai/tools/tools";
import {
  chats,
  chatSubscriptions,
  envBySession,
  flushPersist,
  hasKeyForModel,
  isChatBusy,
  seedMessages,
  touchChat,
  trimChats,
  useChatStore,
} from "@/modules/ai/store/chatStore";

function makeChat(sessionId: string): Chat<UIMessage> {
  const readCache = new Map<string, ReadCacheEntry>();
  const toolContext: ToolContext = {
    getCwd: () => useChatStore.getState().live.getCwd(),
    getWorkspaceRoot: () => useChatStore.getState().live.getWorkspaceRoot(),
    getTerminalContext: () => useChatStore.getState().live.getTerminalContext(),
    isActiveTerminalPrivate: () =>
      useChatStore.getState().live.isActiveTerminalPrivate(),
    injectIntoActivePty: (text) =>
      useChatStore.getState().live.injectIntoActivePty(text),
    openPreview: (url) => useChatStore.getState().live.openPreview(url),
    spawnAgent: (prompt) =>
      useChatStore.getState().live.spawnManagedAgent(prompt, sessionId),
    readAgentOutput: (leafId) =>
      useChatStore.getState().live.readLeafBuffer(leafId),
    readCache,
    requirePinnedApprovals: true,
    getSessionId: () => sessionId,
  };

  const envByUser =
    envBySession.get(sessionId) ?? new Map<string, string | null>();
  envBySession.set(sessionId, envByUser);
  const transport = createContextAwareTransport({
    envByUser,
    getKeys: () => useChatStore.getState().apiKeys,
    toolContext,
    getModelId: () => useChatStore.getState().selectedModelId,
    getCustomInstructions: () =>
      usePreferencesStore.getState().customInstructions,
    getAgentPersona: () => {
      const { activeId, customAgents } = useAgentsStore.getState();
      const all = [...BUILTIN_AGENTS, ...customAgents];
      const a = all.find((x) => x.id === activeId) ?? BUILTIN_AGENTS[0];
      return { name: a.name, instructions: a.instructions };
    },
    getLive: () => {
      const live = useChatStore.getState().live;
      return {
        cwd: live.getCwd(),
        terminalPrivate: live.isActiveTerminalPrivate(),
        workspaceRoot: live.getWorkspaceRoot(),
        activeFile: live.getActiveFile(),
      };
    },
    getPlanMode: () => usePlanStore.getState().active,
    getLmstudioBaseURL: () => usePreferencesStore.getState().lmstudioBaseURL,
    getLmstudioModelId: () => usePreferencesStore.getState().lmstudioModelId,
    getMlxBaseURL: () => usePreferencesStore.getState().mlxBaseURL,
    getMlxModelId: () => usePreferencesStore.getState().mlxModelId,
    getOllamaBaseURL: () => usePreferencesStore.getState().ollamaBaseURL,
    getOllamaModelId: () => usePreferencesStore.getState().ollamaModelId,
    getOpenaiCompatibleBaseURL: () =>
      usePreferencesStore.getState().openaiCompatibleBaseURL,
    getOpenaiCompatibleModelId: () =>
      usePreferencesStore.getState().openaiCompatibleModelId,
    getOpenaiCompatibleContextLimit: () =>
      usePreferencesStore.getState().openaiCompatibleContextLimit,
    getOpenrouterModelId: () =>
      useChatStore.getState().selectedOpenrouterModelId ??
      usePreferencesStore.getState().openrouterModelId,
    getOpenrouterModelContextLimit: () =>
      usePreferencesStore.getState().openrouterModelContextLimit,
    getOpenrouterModelSupportsTools: () =>
      usePreferencesStore.getState().openrouterModelSupportsTools,
    getCustomEndpoints: () => usePreferencesStore.getState().customEndpoints,
    getCustomEndpointKeys: () => useChatStore.getState().customEndpointKeys,
    onStep: (step) => {
      useChatStore.getState().patchSessionAgentMeta(sessionId, { step });
    },
    onCompact: (info) => {
      useChatStore.getState().patchSessionAgentMeta(sessionId, {
        compactionNotice: { droppedCount: info.droppedCount, at: Date.now() },
      });
    },
    onFinishMeta: (info) => {
      useChatStore
        .getState()
        .patchSessionAgentMeta(sessionId, { hitStepCap: info.hitStepCap });
    },
    onUsage: (delta) => {
      const cur = useChatStore.getState().agentMetaBySession[sessionId]
        ?.tokens ?? {
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
      };
      useChatStore.getState().patchSessionAgentMeta(sessionId, {
        tokens: {
          inputTokens: cur.inputTokens + delta.inputTokens,
          outputTokens: cur.outputTokens + delta.outputTokens,
          cachedInputTokens: cur.cachedInputTokens + delta.cachedInputTokens,
        },
        lastInputTokens: delta.lastInputTokens,
        lastCachedTokens: delta.lastCachedTokens,
      });
    },
  }) as unknown as ChatTransport<UIMessage>;

  const initialMessages = seedMessages.get(sessionId);
  seedMessages.delete(sessionId);

  const chat = new Chat<UIMessage>({
    id: sessionId,
    transport,
    messages: initialMessages,
    sendAutomaticallyWhen: lastAssistantMessageIsCompleteWithApprovalResponses,
    onError: (e) => {
      useChatStore.getState().patchSessionAgentMeta(sessionId, {
        status: "error",
        error: formatAiError(e),
      });
    },
  });
  const persist = () =>
    useChatStore.getState().persistMessages(sessionId, chat.messages);
  const updateStatus = () => {
    const state = useChatStore.getState();
    const latestAssistant = chat.lastMessage;
    const approvalsPending =
      latestAssistant?.role === "assistant"
        ? latestAssistant.parts.filter(
            (part) => "state" in part && part.state === "approval-requested",
          ).length
        : 0;
    const status =
      approvalsPending > 0
        ? "awaiting-approval"
        : chat.status === "submitted"
          ? "thinking"
          : chat.status === "ready"
            ? "idle"
            : chat.status;
    state.patchSessionAgentMeta(sessionId, {
      status,
      approvalsPending,
      ...(status === "idle" ? { error: null, step: null } : {}),
    });
    if (chat.status === "ready" || chat.status === "error") {
      persist();
      flushPersist(sessionId);
      if (status === "idle" || status === "error")
        queueMicrotask(() => {
          if (
            status === "idle" &&
            useChatStore.getState().activeSessionId === sessionId
          ) {
            firePendingReviewForSession(sessionId);
          }
          trimChats(sessionId);
        });
    }
  };
  const unlistenMessages = chat["~registerMessagesCallback"](() => {
    persist();
    if (
      chat.status === "ready" ||
      chat.lastMessage?.parts.some(
        (p) => "state" in p && p.state === "approval-requested",
      )
    ) {
      updateStatus();
    }
  }, 48);
  const unlistenStatus = chat["~registerStatusCallback"](updateStatus);
  chatSubscriptions.set(sessionId, () => {
    unlistenMessages();
    unlistenStatus();
  });
  if (
    chat.lastMessage?.parts.some(
      (p) => "state" in p && p.state === "approval-requested",
    )
  ) {
    queueMicrotask(updateStatus);
  }
  return chat;
}

export function getOrCreateChat(sessionId: string): Chat<UIMessage> {
  const existing = chats.get(sessionId);
  if (existing) {
    touchChat(sessionId, existing);
    return existing;
  }
  const c = makeChat(sessionId);
  touchChat(sessionId, c);
  return c;
}

export async function sendMessage(text: string): Promise<boolean> {
  const state = useChatStore.getState();
  const sessionId = state.activeSessionId;
  if (!sessionId) return false;
  if (isChatBusy(sessionId) || !hasKeyForModel(state.selectedModelId))
    return false;
  const c = getOrCreateChat(sessionId);
  await c.sendMessage({ text });
  return true;
}
