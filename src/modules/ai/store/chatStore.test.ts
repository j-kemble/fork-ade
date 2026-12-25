// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import type { Chat, UIMessage } from "@ai-sdk/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionMeta } from "@/modules/ai/lib/sessions";

const disk = vi.hoisted(() => ({
  list: vi.fn(),
  saveIndex: vi.fn(),
  closeShells: vi.fn(),
  closeBackgrounds: vi.fn(),
  toast: vi.fn(),
  load: vi.fn(),
  save: vi.fn(),
  active: vi.fn(),
  remove: vi.fn(),
  recent: vi.fn(),
}));

vi.mock("@/modules/ai/lib/sessions", () => ({
  loadAll: disk.list,
  loadMessages: disk.load,
  saveMessages: disk.save,
  saveActiveId: disk.active,
  deleteSessionData: disk.remove,
  saveSessionsList: disk.saveIndex,
  deriveTitle: () => "Recovered title",
  newSessionId: () => "fresh",
}));

vi.mock("@/modules/ai/store/todoStore", () => ({
  useTodosStore: { getState: () => ({ clearSession: vi.fn() }) },
}));

vi.mock("@/modules/ai/tools/shell", () => ({
  closeSessionShells: disk.closeShells,
  closeSessionBackgrounds: disk.closeBackgrounds,
}));
vi.mock("@/modules/ai/lib/modelPrefs", () => ({
  pushRecentModel: disk.recent,
}));
vi.mock("sonner", () => ({ toast: { error: disk.toast } }));

import { DEFAULT_MODEL_ID } from "@/modules/ai/config";
import {
  chats,
  flushPersist,
  hydratedSessions,
  seedMessages,
  touchChat,
  useChatStore,
} from "@/modules/ai/store/chatStore";

function session(id: string, title = id): SessionMeta {
  return { id, title, createdAt: 0, updatedAt: 0 };
}

const messages: UIMessage[] = [
  {
    id: "user",
    role: "user",
    parts: [{ type: "text", text: "saved content" }],
  },
];

beforeEach(() => {
  vi.resetAllMocks();
  useChatStore.setState({
    sessions: [],
    sessionsHydrated: false,
    activeSessionId: null,
    agentMetaBySession: {},
  });
  hydratedSessions.clear();
  seedMessages.clear();
  chats.clear();
  disk.list.mockResolvedValue({ sessions: [] });
  disk.load.mockResolvedValue(messages);
  disk.save.mockResolvedValue(undefined);
  disk.saveIndex.mockResolvedValue(undefined);
  disk.active.mockResolvedValue(undefined);
  disk.remove.mockResolvedValue(undefined);
});

afterEach(() => {
  flushPersist();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("session hydration and persistence", () => {
  it("loads an existing placeholder before activating it", async () => {
    disk.list.mockResolvedValue({
      sessions: [session("existing", "New chat")],
    });
    await useChatStore.getState().hydrateSessions();
    expect(useChatStore.getState().activeSessionId).toBe("existing");
    expect(seedMessages.get("existing")).toEqual(messages);
    expect(hydratedSessions.has("existing")).toBe(true);
  });

  it("activates a fresh chat when index writes fail", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    disk.saveIndex.mockRejectedValueOnce(new Error("index read-only"));
    disk.active.mockRejectedValueOnce(new Error("active ID read-only"));
    await useChatStore.getState().hydrateSessions();
    expect(useChatStore.getState()).toMatchObject({
      activeSessionId: "fresh",
      sessionsHydrated: true,
    });
    expect(hydratedSessions.has("fresh")).toBe(true);
    expect(disk.saveIndex).toHaveBeenCalledOnce();
  });

  it("preserves unreadable history and opens a fresh chat with feedback", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    disk.list.mockResolvedValue({
      sessions: [session("existing", "New chat")],
    });
    disk.load.mockRejectedValueOnce(new Error("history could not be loaded"));
    await useChatStore.getState().hydrateSessions();
    useChatStore.getState().persistMessages("existing", []);
    flushPersist();
    expect(useChatStore.getState()).toMatchObject({
      activeSessionId: "fresh",
      sessionsHydrated: true,
    });
    expect(useChatStore.getState().sessions.map((item) => item.id)).toEqual([
      "fresh",
      "existing",
    ]);
    expect([...hydratedSessions]).toEqual(["fresh"]);
    expect(disk.save).not.toHaveBeenCalled();
    expect(disk.toast).toHaveBeenCalledWith(
      expect.stringContaining("saved chat"),
    );
  });

  it("loads the remaining chat after deletion without saving unloaded messages", async () => {
    useChatStore.setState({
      sessions: [session("first"), session("second")],
      activeSessionId: "first",
    });
    hydratedSessions.add("first");
    const state = useChatStore.getState();
    state.deleteSession("first");
    state.persistMessages("second", []);
    await vi.waitFor(() =>
      expect(useChatStore.getState().activeSessionId).toBe("second"),
    );
    expect(seedMessages.get("second")).toEqual(messages);
    expect(disk.save).not.toHaveBeenCalled();
    expect(disk.remove).toHaveBeenCalledWith("first");
    await vi.waitFor(() =>
      expect(disk.closeBackgrounds).toHaveBeenCalledWith("first"),
    );
  });

  it("clears a failed switch so deleting the active chat can load a readable neighbor", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    useChatStore.setState({
      sessions: [session("active"), session("neighbor"), session("unreadable")],
      activeSessionId: "active",
    });
    hydratedSessions.add("active");
    disk.load.mockRejectedValueOnce(new Error("history unavailable"));
    const state = useChatStore.getState();

    state.switchSession("unreadable");
    await vi.waitFor(() =>
      expect(disk.toast).toHaveBeenCalledWith("Could not load the saved chat."),
    );
    expect(useChatStore.getState().activeSessionId).toBe("active");

    state.deleteSession("active");
    await vi.waitFor(() =>
      expect(useChatStore.getState().activeSessionId).toBe("neighbor"),
    );
    expect(disk.load.mock.calls).toEqual([["unreadable"], ["neighbor"]]);
    expect(seedMessages.get("neighbor")).toEqual(messages);
    expect(hydratedSessions.has("unreadable")).toBe(false);
  });

  it("opens a writable fresh chat when deleting the active chat leaves an unreadable neighbor", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    useChatStore.setState({
      sessions: [session("active"), session("unreadable")],
      activeSessionId: "active",
    });
    hydratedSessions.add("active");
    disk.load.mockRejectedValue(new Error("history unavailable"));
    const state = useChatStore.getState();

    state.switchSession("unreadable");
    await vi.waitFor(() => expect(disk.toast).toHaveBeenCalledOnce());
    state.deleteSession("active");
    await vi.waitFor(() =>
      expect(useChatStore.getState().activeSessionId).toBe("fresh"),
    );

    expect(disk.toast).toHaveBeenLastCalledWith(
      "Could not load the saved chat. A new chat is available.",
    );
    expect(useChatStore.getState().sessions.map((item) => item.id)).toEqual([
      "fresh",
      "unreadable",
    ]);
    expect([...hydratedSessions]).toEqual(["fresh"]);
    state.persistMessages("unreadable", []);
    state.persistMessages("fresh", messages);
    flushPersist();
    expect(disk.save.mock.calls).toEqual([["fresh", messages]]);
  });

  it("handles rejected index writes for explicit renames and automatic titles", async () => {
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    useChatStore.setState({
      sessions: [session("rename"), session("auto", "New chat")],
      activeSessionId: "rename",
    });
    hydratedSessions.add("auto");
    disk.saveIndex.mockRejectedValue(new Error("index read-only"));
    const state = useChatStore.getState();
    state.renameSession("rename", "Renamed");
    state.persistMessages("auto", messages);
    await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(2));
    expect(useChatStore.getState().sessions.map((item) => item.title)).toEqual([
      "Renamed",
      "Recovered title",
    ]);
  });

  it("ignores a late result after a newer switch", async () => {
    let finish = (_messages: UIMessage[]) => {};
    disk.load.mockReturnValueOnce(
      new Promise<UIMessage[]>((resolve) => {
        finish = resolve;
      }),
    );
    useChatStore.setState({
      sessions: [session("first"), session("slow"), session("fast")],
      activeSessionId: "first",
    });
    const state = useChatStore.getState();
    state.switchSession("slow");
    state.switchSession("fast");
    await vi.waitFor(() =>
      expect(useChatStore.getState().activeSessionId).toBe("fast"),
    );
    finish(messages);
    await Promise.resolve();
    expect(useChatStore.getState().activeSessionId).toBe("fast");
    expect(hydratedSessions.has("slow")).toBe(false);
  });

  it("checkpoints a background session while updates keep resetting the debounce", async () => {
    vi.useFakeTimers();
    useChatStore.setState({
      sessions: [session("active"), session("background")],
      activeSessionId: "active",
    });
    hydratedSessions.add("background");
    for (let i = 0; i < 21; i++) {
      useChatStore.getState().persistMessages("background", messages);
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(disk.save).toHaveBeenCalledWith("background", messages);
  });

  it("isolates usage and status and skips protected LRU candidates", async () => {
    useChatStore.setState({
      sessions: [session("active"), session("busy")],
      activeSessionId: "active",
    });
    hydratedSessions.add("active");
    hydratedSessions.add("busy");
    const state = useChatStore.getState();
    state.patchSessionAgentMeta("active", { status: "idle" });
    state.patchSessionAgentMeta("busy", {
      status: "awaiting-approval",
      lastInputTokens: 7,
    });
    expect(useChatStore.getState().agentMeta.status).toBe("idle");
    expect(useChatStore.getState().agentMeta.lastInputTokens).toBe(0);
    const chat = { status: "ready" } as Chat<UIMessage>;
    for (const id of ["active", "busy", "a", "b", "c", "d", "e", "f", "g"])
      touchChat(id, chat);
    expect([...chats.keys()]).toEqual([
      "active",
      "busy",
      "b",
      "c",
      "d",
      "e",
      "f",
      "g",
    ]);
    await vi.waitFor(() => expect(disk.closeShells).toHaveBeenCalledWith("a"));
    expect(disk.closeBackgrounds).not.toHaveBeenCalled();
  });

  describe("failed and overlapping message writes", () => {
    const draft = (id: string): UIMessage[] => [{ ...messages[0], id }];
    const open = (...ids: string[]) => {
      useChatStore.setState({
        sessions: ids.map((id) => session(id)),
        activeSessionId: ids[0],
      });
      for (const id of ids) hydratedSessions.add(id);
    };

    beforeEach(() => {
      vi.useFakeTimers();
      vi.spyOn(console, "error").mockImplementation(() => {});
    });

    it("writes one draft at a time and skips superseded drafts", async () => {
      open("a");
      let finish = () => {};
      disk.save.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
      );
      const state = useChatStore.getState();
      for (const id of ["1", "2", "3"]) {
        state.persistMessages("a", draft(id));
        flushPersist("a");
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(disk.save).toHaveBeenCalledOnce();
      finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(disk.save.mock.calls).toEqual([
        ["a", draft("1")],
        ["a", draft("3")],
      ]);
    });

    it("retries a failed write until it succeeds", async () => {
      open("a");
      disk.save.mockRejectedValueOnce(new Error("disk full"));
      useChatStore.getState().persistMessages("a", draft("1"));
      flushPersist("a");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(disk.save.mock.calls).toEqual([
        ["a", draft("1")],
        ["a", draft("1")],
      ]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(disk.save).toHaveBeenCalledTimes(2);
      expect(disk.toast).not.toHaveBeenCalled();
    });

    it("gives a newer draft its own retries", async () => {
      open("a");
      disk.save.mockRejectedValue(new Error("disk full"));
      const state = useChatStore.getState();
      state.persistMessages("a", draft("1"));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(disk.save).toHaveBeenCalledTimes(3);
      state.persistMessages("a", draft("2"));
      await vi.advanceTimersByTimeAsync(500);
      expect(disk.save).toHaveBeenCalledTimes(4);
      disk.save.mockResolvedValue(undefined);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(disk.save).toHaveBeenCalledTimes(5);
      expect(disk.save).toHaveBeenLastCalledWith("a", draft("2"));
    });

    it("does not let a failed write replace a newer draft", async () => {
      open("a");
      let fail = (_error: Error) => {};
      disk.save.mockReturnValueOnce(
        new Promise<void>((_resolve, reject) => {
          fail = reject;
        }),
      );
      const state = useChatStore.getState();
      state.persistMessages("a", draft("1"));
      flushPersist("a");
      state.persistMessages("a", draft("2"));
      fail(new Error("disk full"));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(disk.save.mock.calls).toEqual([
        ["a", draft("1")],
        ["a", draft("2")],
      ]);
    });

    it("reports a persistent failure and keeps the draft for the next flush", async () => {
      open("a");
      disk.save.mockRejectedValue(new Error("disk full"));
      useChatStore.getState().persistMessages("a", draft("1"));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(disk.save).toHaveBeenCalledTimes(3);
      expect(disk.toast).toHaveBeenCalledOnce();
      disk.save.mockResolvedValue(undefined);
      flushPersist("a");
      await vi.advanceTimersByTimeAsync(0);
      expect(disk.save).toHaveBeenLastCalledWith("a", draft("1"));
      expect(disk.save).toHaveBeenCalledTimes(4);
    });

    it("drops queued writes for a deleted session", async () => {
      open("a", "b");
      let fail = (_error: Error) => {};
      disk.save.mockReturnValueOnce(
        new Promise<void>((_resolve, reject) => {
          fail = reject;
        }),
      );
      const state = useChatStore.getState();
      state.persistMessages("b", draft("1"));
      flushPersist("b");
      state.persistMessages("b", draft("2"));
      state.deleteSession("b");
      fail(new Error("disk full"));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(disk.save).toHaveBeenCalledOnce();
    });

    it("evicts a chat only after its messages are saved", async () => {
      open("active", "dirty");
      disk.save.mockRejectedValueOnce(new Error("disk full"));
      const chat = { status: "ready" } as Chat<UIMessage>;
      for (const id of ["dirty", "active"]) touchChat(id, chat);
      for (const id of ["a", "b", "c", "d", "e", "f"]) {
        hydratedSessions.add(id);
        chats.set(id, chat);
        useChatStore.getState().patchSessionAgentMeta(id, {
          status: "awaiting-approval",
        });
      }
      useChatStore.getState().persistMessages("dirty", draft("1"));
      touchChat("g", chat);
      await vi.advanceTimersByTimeAsync(0);
      expect(chats.has("dirty") && hydratedSessions.has("dirty")).toBe(true);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(disk.save).toHaveBeenCalledTimes(2);
      touchChat("g", chat);
      expect(chats.has("dirty") || hydratedSessions.has("dirty")).toBe(false);
    });
  });
});

describe("model selection", () => {
  it("never records an unknown model as recent", () => {
    const { setSelectedModelId } = useChatStore.getState();
    setSelectedModelId("removed-model");
    setSelectedModelId("removed-model", "removed-alias");
    expect(useChatStore.getState().selectedModelId).toBe(DEFAULT_MODEL_ID);
    setSelectedModelId("openrouter-custom", "openrouter:vendor/model");
    expect(disk.recent.mock.calls).toEqual([
      [DEFAULT_MODEL_ID],
      [DEFAULT_MODEL_ID],
      ["openrouter:vendor/model"],
    ]);
  });
});
