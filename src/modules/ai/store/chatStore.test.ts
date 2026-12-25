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
vi.mock("sonner", () => ({ toast: { error: disk.toast } }));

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
});
