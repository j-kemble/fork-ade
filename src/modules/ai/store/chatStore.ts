// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import type { Chat, UIMessage } from "@ai-sdk/react";
import { clearModelCache } from "@/modules/ai/lib/modelCache";
import { clearApprovals } from "@/modules/ai/lib/approvals";
import { create } from "zustand";
import { toast } from "sonner";
import {
  DEFAULT_MODEL_ID,
  endpointIdFromCompatModel,
  getModel,
  isCompatModelId,
  isKnownModelId,
  providerNeedsKey,
  type ProviderId,
} from "@/modules/ai/config";
import { useTodosStore } from "@/modules/ai/store/todoStore";
import type { AgentUsage } from "@/modules/ai/lib/agent";
import {
  EMPTY_PROVIDER_KEYS,
  type ProviderKeys,
  type CustomEndpointKeys,
} from "@/modules/ai/lib/keyring";
import {
  deleteSessionData,
  deriveTitle,
  loadAll,
  loadMessages,
  newSessionId,
  saveActiveId,
  saveMessages,
  saveSessionsList,
  type SessionMeta,
} from "@/modules/ai/lib/sessions";
import { pushRecentModel } from "@/modules/ai/lib/modelPrefs";

export type Live = {
  getCwd: () => string | null;
  getTerminalContext: () => string | null;
  isActiveTerminalPrivate: () => boolean;
  injectIntoActivePty: (text: string) => boolean;
  getWorkspaceRoot: () => string | null;
  getActiveFile: () => string | null;
  openPreview: (url: string) => boolean;
  spawnManagedAgent: (
    prompt: string,
    sessionId: string,
  ) => { tabId: number; leafId: number } | null;
  readLeafBuffer: (leafId: number) => string | null;
};

export type AgentRunStatus =
  "idle" | "thinking" | "streaming" | "awaiting-approval" | "error";

export type AgentMeta = {
  status: AgentRunStatus;
  step: string | null;
  approvalsPending: number;
  error: string | null;
  tokens: AgentUsage;
  lastInputTokens: number;
  lastCachedTokens: number;
  hitStepCap: boolean;
  compactionNotice: { droppedCount: number; at: number } | null;
};

const ZERO_USAGE: AgentUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
};

const IDLE_META: AgentMeta = {
  status: "idle",
  step: null,
  approvalsPending: 0,
  error: null,
  tokens: ZERO_USAGE,
  lastInputTokens: 0,
  lastCachedTokens: 0,
  hitStepCap: false,
  compactionNotice: null,
};

export type MiniState = {
  open: boolean;
};

export type PendingSelection = {
  id: string;
  text: string;
  source: "terminal" | "editor";
};

export type ApprovalResponder = (approvalId: string, approved: boolean) => void;

type StoreState = {
  live: Live;
  setLive: (live: Live) => void;

  /**
   * Set by AgentRunBridge each render. Lets surfaces outside the chat hook
   * tree (e.g. the AI diff tab in the editor area) resolve a pending tool
   * approval through the active session's `addToolApprovalResponse`.
   */
  approvalResponder: ApprovalResponder | null;
  setApprovalResponder: (fn: ApprovalResponder | null) => void;
  respondToApproval: (approvalId: string, approved: boolean) => void;

  apiKeys: ProviderKeys;
  setApiKeys: (keys: ProviderKeys) => void;
  setApiKey: (provider: ProviderId, key: string | null) => void;

  customEndpointKeys: CustomEndpointKeys;
  setCustomEndpointKeys: (keys: CustomEndpointKeys) => void;

  selectedModelId: string;
  selectedOpenrouterModelId: string | null;
  setSelectedModelId: (id: string, recentId?: string) => void;
  setSelectedOpenrouterModelId: (id: string | null) => void;

  mini: MiniState;
  openMini: () => void;
  closeMini: () => void;
  toggleMini: () => void;

  panelOpen: boolean;
  openPanel: () => void;
  closePanel: () => void;
  togglePanel: () => void;

  focusSignal: number;
  pendingPrefill: string | null;
  focusInput: (prefill?: string | null) => void;
  consumePrefill: () => string | null;

  pendingSelections: PendingSelection[];
  attachSelection: (text: string, source: "terminal" | "editor") => void;
  consumeSelections: () => PendingSelection[];

  agentMeta: AgentMeta;
  agentMetaBySession: Record<string, AgentMeta>;
  patchSessionAgentMeta: (id: string, patch: Partial<AgentMeta>) => void;
  patchAgentMeta: (patch: Partial<AgentMeta>) => void;
  resetAgentMeta: () => void;

  // Sessions
  sessionsHydrated: boolean;
  sessions: SessionMeta[];
  activeSessionId: string | null;
  hydrateSessions: () => Promise<void>;
  newSession: () => string;
  switchSession: (id: string) => void;
  deleteSession: (id: string) => void;
  renameSession: (id: string, title: string) => void;
  /** Persist messages of a session and bump its updatedAt + auto-title. */
  persistMessages: (id: string, messages: UIMessage[]) => void;
};

const NOOP_LIVE: Live = {
  getCwd: () => null,
  getTerminalContext: () => null,
  isActiveTerminalPrivate: () => false,
  injectIntoActivePty: () => false,
  getWorkspaceRoot: () => null,
  getActiveFile: () => null,
  openPreview: () => false,
  spawnManagedAgent: () => null,
  readLeafBuffer: () => null,
};

const CHATS_LRU_CAP = 8;
export const chats = new Map<string, Chat<UIMessage>>();

export const hydratedSessions = new Set<string>();
export const seedMessages = new Map<string, UIMessage[]>();
export const envBySession = new Map<string, Map<string, string | null>>();
export const chatSubscriptions = new Map<string, () => void>();
let switchGeneration = 0;
let requestedSessionId: string | null = null;
let hydration: Promise<void> | undefined;

export function isChatBusy(id: string): boolean {
  const status = chats.get(id)?.status;
  return (
    status === "submitted" ||
    status === "streaming" ||
    useChatStore.getState().agentMetaBySession[id]?.status ===
      "awaiting-approval"
  );
}

function releaseChat(id: string): void {
  const chat = chats.get(id);
  if (chat?.status === "submitted" || chat?.status === "streaming")
    void chat.stop();
  chatSubscriptions.get(id)?.();
  chatSubscriptions.delete(id);
  chats.delete(id);
  clearApprovals(id);
  void import("@/modules/ai/tools/shell").then(({ closeSessionShells }) =>
    closeSessionShells(id),
  );
}

export function touchChat(id: string, chat: Chat<UIMessage>) {
  chats.delete(id);
  chats.set(id, chat);
  trimChats(id);
}

export function trimChats(keepId: string): void {
  const activeId = useChatStore.getState().activeSessionId;
  for (const candidate of chats.keys()) {
    if (chats.size <= CHATS_LRU_CAP) break;
    if (candidate === keepId || candidate === activeId || isChatBusy(candidate))
      continue;
    // Its history exists only in memory until a write succeeds. A failed
    // write retries on its own schedule, so do not force another one here.
    if (pendingPersist.get(candidate)?.attempts) continue;
    const checkpoint = flushPersistEntry(candidate);
    if (checkpoint) {
      void checkpoint.then(() => trimChats(keepId));
      continue;
    }
    releaseChat(candidate);
    hydratedSessions.delete(candidate);
  }
}

const PERSIST_DEBOUNCE_MS = 500;
const PERSIST_MAX_WAIT_MS = 2000;
const PERSIST_MAX_ATTEMPTS = 3;
type PendingPersist = {
  latest: UIMessage[];
  firstAt: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  attempts: number;
};
const pendingPersist = new Map<string, PendingPersist>();
const activeSaves = new Map<string, Promise<void>>();

function reportStorageError(error: unknown): void {
  console.error("AI session storage failed", error);
}

function flushPersistEntry(id: string): Promise<void> | undefined {
  const active = activeSaves.get(id);
  const entry = pendingPersist.get(id);
  if (!entry) return active;
  clearTimeout(entry.timer);
  // One write at a time, so a failed older one cannot replace a newer one.
  if (active) return active.then(() => flushPersistEntry(id));
  pendingPersist.delete(id);
  if (!hydratedSessions.has(id)) return;
  const save = saveMessages(id, entry.latest)
    .catch((error) => requeueFailedSave(id, entry, error))
    .finally(() => activeSaves.delete(id));
  activeSaves.set(id, save);
  return save;
}

function requeueFailedSave(
  id: string,
  entry: PendingPersist,
  error: unknown,
): void {
  reportStorageError(error);
  if (!hydratedSessions.has(id) || pendingPersist.has(id)) return;
  const attempts = entry.attempts + 1;
  const retry = attempts < PERSIST_MAX_ATTEMPTS;
  // The last draft stays queued without a timer: the next message, session
  // switch, or explicit flush tries it again.
  pendingPersist.set(id, {
    latest: entry.latest,
    firstAt: Date.now(),
    attempts,
    timer: retry
      ? setTimeout(
          () => void flushPersistEntry(id),
          PERSIST_MAX_WAIT_MS * attempts,
        )
      : undefined,
  });
  if (!retry)
    toast.error("Could not save the chat. Recent messages may be lost.", {
      id: "ai-session-save",
    });
}

export function flushPersist(id?: string): void {
  if (id) {
    void flushPersistEntry(id);
    return;
  }
  for (const key of pendingPersist.keys()) void flushPersistEntry(key);
}

function freshSession(): SessionMeta {
  const now = Date.now();
  const id = newSessionId();
  hydratedSessions.add(id);
  return { id, title: "New chat", createdAt: now, updatedAt: now };
}

async function activateSession(id: string): Promise<void> {
  const generation = ++switchGeneration;
  requestedSessionId = id;
  const outgoing = useChatStore.getState().activeSessionId;
  const checkpoint =
    outgoing && outgoing !== id ? flushPersistEntry(outgoing) : undefined;
  if (checkpoint) await checkpoint;
  if (generation !== switchGeneration) return;
  let messages: UIMessage[] | null = null;
  if (!hydratedSessions.has(id) && !chats.has(id)) {
    try {
      messages = await loadMessages(id);
    } catch (error) {
      if (generation !== switchGeneration) return;
      requestedSessionId = null;
      throw error;
    }
  }
  const state = useChatStore.getState();
  if (
    generation !== switchGeneration ||
    !state.sessions.some((session) => session.id === id)
  )
    return;
  if (messages?.length) seedMessages.set(id, messages);
  hydratedSessions.add(id);
  requestedSessionId = null;
  useChatStore.setState({
    activeSessionId: id,
    agentMeta: state.agentMetaBySession[id] ?? IDLE_META,
  });
  void saveActiveId(id).catch(reportStorageError);
}

async function activateSessionWithRecovery(
  id: string,
  saveFallbackIndex = true,
): Promise<void> {
  try {
    await activateSession(id);
  } catch (error) {
    reportStorageError(error);
    const state = useChatStore.getState();
    if (state.activeSessionId || requestedSessionId) {
      toast.error("Could not load the saved chat.");
      return;
    }
    const fallback = freshSession();
    const sessions = [fallback, ...state.sessions];
    useChatStore.setState({ sessions });
    await activateSession(fallback.id);
    if (saveFallbackIndex)
      void saveSessionsList(useChatStore.getState().sessions).catch(
        reportStorageError,
      );
    toast.error("Could not load the saved chat. A new chat is available.");
  }
}

export const useChatStore = create<StoreState>((set, get) => ({
  live: NOOP_LIVE,
  setLive: (live) => set({ live }),

  approvalResponder: null,
  setApprovalResponder: (fn) => set({ approvalResponder: fn }),
  respondToApproval: (approvalId, approved) => {
    const fn = get().approvalResponder;
    if (fn) fn(approvalId, approved);
  },

  apiKeys: { ...EMPTY_PROVIDER_KEYS },
  setApiKeys: (keys) => {
    clearModelCache();
    set({ apiKeys: keys });
  },
  setApiKey: (provider, key) => {
    clearModelCache();
    set({ apiKeys: { ...get().apiKeys, [provider]: key } });
  },

  customEndpointKeys: {},
  setCustomEndpointKeys: (keys) => {
    clearModelCache();
    set({ customEndpointKeys: keys });
  },

  selectedModelId: DEFAULT_MODEL_ID,
  selectedOpenrouterModelId: null,
  setSelectedModelId: (id, recentId) => {
    if (!isCompatModelId(id) && !isKnownModelId(id)) {
      id = DEFAULT_MODEL_ID;
      recentId = undefined;
    }
    set({
      selectedModelId: id,
      ...(id === "openrouter-custom"
        ? {}
        : { selectedOpenrouterModelId: null }),
    });
    void pushRecentModel(recentId ?? id);
  },
  setSelectedOpenrouterModelId: (id) => set({ selectedOpenrouterModelId: id }),

  mini: { open: false },
  openMini: () => set({ mini: { open: true } }),
  closeMini: () => set({ mini: { open: false } }),
  toggleMini: () => set((s) => ({ mini: { open: !s.mini.open } })),

  panelOpen: false,
  openPanel: () => set({ panelOpen: true }),
  closePanel: () => set({ panelOpen: false }),
  togglePanel: () => set((s) => ({ panelOpen: !s.panelOpen })),

  focusSignal: 0,
  pendingPrefill: null,
  focusInput: (prefill = null) =>
    set((s) => ({
      panelOpen: true,
      focusSignal: s.focusSignal + 1,
      pendingPrefill: prefill ?? null,
    })),
  consumePrefill: () => {
    const v = get().pendingPrefill;
    if (v != null) set({ pendingPrefill: null });
    return v;
  },

  pendingSelections: [],
  attachSelection: (text, source) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const id = `sel-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    set((s) => ({
      panelOpen: true,
      focusSignal: s.focusSignal + 1,
      pendingSelections: [
        ...s.pendingSelections,
        { id, text: trimmed, source },
      ],
    }));
  },
  consumeSelections: () => {
    const v = get().pendingSelections;
    if (v.length > 0) set({ pendingSelections: [] });
    return v;
  },

  agentMeta: IDLE_META,
  agentMetaBySession: {},
  patchSessionAgentMeta: (id, patch) => {
    if (!hydratedSessions.has(id)) return;
    set((s) => {
      const meta = { ...(s.agentMetaBySession[id] ?? IDLE_META), ...patch };
      return {
        agentMetaBySession: { ...s.agentMetaBySession, [id]: meta },
        ...(s.activeSessionId === id ? { agentMeta: meta } : {}),
      };
    });
  },
  patchAgentMeta: (patch) => {
    const id = get().activeSessionId;
    if (id) get().patchSessionAgentMeta(id, patch);
  },
  resetAgentMeta: () => get().patchAgentMeta(IDLE_META),

  sessionsHydrated: false,
  sessions: [],
  activeSessionId: null,

  hydrateSessions: () => {
    if (get().sessionsHydrated) return Promise.resolve();
    hydration ??= (async () => {
      let sessions: SessionMeta[] = [];
      let indexAvailable = false;
      try {
        ({ sessions } = await loadAll());
        indexAvailable = true;
      } catch (error) {
        reportStorageError(error);
        toast.error(
          "Could not load the chat session list. A new chat is available.",
        );
      }
      const reusable = sessions[0]?.title === "New chat" ? sessions[0] : null;
      const target = reusable ?? freshSession();
      set({ sessions: reusable ? sessions : [target, ...sessions] });
      await activateSessionWithRecovery(target.id, false);
      if (indexAvailable && get().sessions[0]?.id !== reusable?.id) {
        void saveSessionsList(get().sessions).catch(reportStorageError);
      }
      set({ sessionsHydrated: true });
    })().finally(() => {
      hydration = undefined;
    });
    return hydration;
  },

  newSession: () => {
    const fresh = freshSession();
    const sessions = [fresh, ...get().sessions];
    set({ sessions });
    void saveSessionsList(sessions).catch(reportStorageError);
    void activateSession(fresh.id).catch(reportStorageError);
    return fresh.id;
  },

  switchSession: (id) => {
    if (!get().sessions.some((s) => s.id === id)) return;
    void activateSessionWithRecovery(id).catch(reportStorageError);
  },

  deleteSession: (id) => {
    const state = get();
    if (!state.sessions.some((session) => session.id === id)) return;
    const remaining = state.sessions.filter((session) => session.id !== id);
    const wasActive = state.activeSessionId === id;
    const pendingId = remaining.some(
      (session) => session.id === requestedSessionId,
    )
      ? requestedSessionId
      : null;
    const shouldActivate = wasActive || requestedSessionId === id;
    const nextId =
      wasActive || !state.activeSessionId
        ? (pendingId ?? remaining[0]?.id)
        : null;
    if (shouldActivate) {
      ++switchGeneration;
      requestedSessionId = null;
    }
    hydratedSessions.delete(id);
    envBySession.delete(id);
    releaseChat(id);
    void import("@/modules/ai/tools/shell")
      .then(({ closeSessionBackgrounds }) => closeSessionBackgrounds(id))
      .catch((error) =>
        console.error("Could not stop session background processes", error),
      );
    seedMessages.delete(id);
    void flushPersistEntry(id);
    const agentMetaBySession = { ...state.agentMetaBySession };
    delete agentMetaBySession[id];
    void deleteSessionData(id).catch(reportStorageError);
    void useTodosStore.getState().clearSession(id);

    if (!remaining.length) remaining.push(freshSession());
    set({
      sessions: remaining,
      agentMetaBySession,
      ...(wasActive ? { activeSessionId: null, agentMeta: IDLE_META } : {}),
    });
    void saveSessionsList(remaining).catch(reportStorageError);
    if (shouldActivate && (nextId || !get().activeSessionId)) {
      void activateSessionWithRecovery(nextId ?? remaining[0].id).catch(
        reportStorageError,
      );
    }
  },

  renameSession: (id, title) => {
    const next = get().sessions.map((s) =>
      s.id === id ? { ...s, title, updatedAt: Date.now() } : s,
    );
    set({ sessions: next });
    void saveSessionsList(next).catch(reportStorageError);
  },

  persistMessages: (id, messages) => {
    if (!hydratedSessions.has(id)) return;
    const existing = pendingPersist.get(id);
    if (existing) clearTimeout(existing.timer);
    const firstAt = existing?.firstAt ?? Date.now();
    const delay = Math.max(
      0,
      Math.min(
        PERSIST_DEBOUNCE_MS,
        PERSIST_MAX_WAIT_MS - (Date.now() - firstAt),
      ),
    );
    const timer = setTimeout(() => void flushPersistEntry(id), delay);
    pendingPersist.set(id, {
      latest: messages,
      firstAt,
      timer,
      // Earlier failures must not use up the retries of a newer draft.
      attempts: 0,
    });

    const sessions = get().sessions;
    const meta = sessions.find((s) => s.id === id);
    if (!meta) return;
    const isUntitled = !meta.title || meta.title === "New chat";
    if (!isUntitled) return;
    const nextTitle = deriveTitle(messages);
    if (nextTitle === meta.title) return;
    const next = sessions.map((s) =>
      s.id === id ? { ...s, title: nextTitle, updatedAt: Date.now() } : s,
    );
    set({ sessions: next });
    void saveSessionsList(next).catch(reportStorageError);
  },
}));

export function getAgentMeta(): AgentMeta {
  return useChatStore.getState().agentMeta;
}

export function getActiveProviderKey(): string | null {
  const { selectedModelId, apiKeys, customEndpointKeys } =
    useChatStore.getState();
  if (isCompatModelId(selectedModelId)) {
    const eid = endpointIdFromCompatModel(selectedModelId);
    return customEndpointKeys[eid] ?? null;
  }
  return (
    apiKeys[
      getModel(
        isKnownModelId(selectedModelId) ? selectedModelId : DEFAULT_MODEL_ID,
      ).provider
    ] ?? null
  );
}

export function hasKeyForModel(modelId: string): boolean {
  const { apiKeys } = useChatStore.getState();
  if (isCompatModelId(modelId)) {
    return true;
  }
  const provider = getModel(
    isKnownModelId(modelId) ? modelId : DEFAULT_MODEL_ID,
  ).provider;
  return providerNeedsKey(provider) ? !!apiKeys[provider] : true;
}

export function getChat(sessionId?: string): Chat<UIMessage> | undefined {
  if (sessionId) return chats.get(sessionId);
  const id = useChatStore.getState().activeSessionId;
  return id ? chats.get(id) : undefined;
}

export function stop(): void {
  const id = useChatStore.getState().activeSessionId;
  if (!id) return;
  void chats.get(id)?.stop();
}
