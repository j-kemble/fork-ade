// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  state: {
    activeSessionId: "original",
    mini: { open: true },
    patchAgentMeta: vi.fn(),
  },
  busy: vi.fn(() => false),
  send: vi.fn(),
  getChat: vi.fn(),
}));

vi.mock("@/modules/ai/store/chatStore", () => ({
  useChatStore: { getState: () => mock.state },
  isChatBusy: mock.busy,
}));
vi.mock("@/modules/ai/store/chatRuntime", () => ({
  getOrCreateChat: mock.getChat,
}));

import {
  attachFile,
  type DraftItems,
  draftReducer,
  EMPTY_DRAFT,
  type FileAttachment,
  restoreField,
  restoreItems,
  sendComposerDraft,
} from "@/modules/ai/lib/composer";
import type { SlashCommandMeta } from "@/modules/ai/lib/slashCommands";
import type { Snippet } from "@/modules/ai/lib/snippets";

describe("composer draft submission", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mock.state.activeSessionId = "original";
    mock.busy.mockReturnValue(false);
    mock.getChat.mockReturnValue({ messages: [], sendMessage: mock.send });
  });

  it("keeps the draft when the active session changes while loading the runtime", async () => {
    const clearDraft = vi.fn();
    const sending = sendComposerDraft(
      "original",
      [{ type: "text", text: "draft" }],
      clearDraft,
    );
    mock.state.activeSessionId = "other";
    await sending;
    expect(clearDraft).not.toHaveBeenCalled();
    expect(mock.send).not.toHaveBeenCalled();
  });

  it("keeps the draft when an approval makes the chat busy during initialization", async () => {
    const clearDraft = vi.fn();
    mock.getChat.mockImplementationOnce(() => {
      mock.busy.mockReturnValue(true);
      return { sendMessage: mock.send };
    });
    await sendComposerDraft(
      "original",
      [{ type: "text", text: "draft" }],
      clearDraft,
    );
    expect(clearDraft).not.toHaveBeenCalled();
    expect(mock.send).not.toHaveBeenCalled();
  });

  it("clears the draft immediately before sending the same parts", async () => {
    const clearDraft = vi.fn();
    const parts = [{ type: "text" as const, text: "draft" }];
    mock.send.mockImplementationOnce(() =>
      expect(clearDraft).toHaveBeenCalledOnce(),
    );
    await sendComposerDraft("original", parts, clearDraft);
    expect(mock.send).toHaveBeenCalledWith({ role: "user", parts });
  });

  it.each([
    ["restores a draft that never reached the history", false],
    ["does not restore a draft that was already appended", true],
  ])("%s", async (_label, appended) => {
    const events: string[] = [];
    const messages: unknown[] = [{ id: "earlier" }];
    const error = new Error("send failed");
    mock.getChat.mockReturnValue({
      messages,
      sendMessage: async () => {
        events.push("send");
        if (appended) messages.push({ id: "draft" });
        throw error;
      },
    });
    await expect(
      sendComposerDraft(
        "original",
        [{ type: "text", text: "draft" }],
        () => events.push("clear"),
        () => events.push("restore"),
      ),
    ).rejects.toBe(error);
    expect(events).toEqual(
      appended ? ["clear", "send"] : ["clear", "send", "restore"],
    );
  });

  it("restores each field unless the user filled it meanwhile", () => {
    const files = [{ id: "f" }];
    expect(restoreField("", "draft")).toBe("draft");
    expect(restoreField("new", "draft")).toBe("new");
    expect(restoreField([], files)).toBe(files);
    const newer = [{ id: "g" }];
    expect(restoreField(newer, files)).toBe(newer);
    expect(restoreItems(newer, files, (item) => item.id)).toEqual([
      { id: "f" },
      { id: "g" },
    ]);
    const current = [{ id: "f" }, { id: "g" }];
    const restored = restoreItems(current, files, (item) => item.id);
    expect(restored).toEqual(current);
    expect(restored[0]).toBe(current[0]);
  });
});

describe("draft items around a send", () => {
  const file = (id: string, slot?: string): FileAttachment => ({
    id,
    slot,
    name: "a.txt",
    kind: "text",
    mediaType: "text/plain",
    text: id,
    size: 1,
  });
  const snippet = (id: string) => ({ id, handle: id }) as Snippet;
  const command = (name: string) => ({ name }) as unknown as SlashCommandMeta;

  /** A composer whose send waits for the runtime and then rejects. */
  function composer(items: Partial<DraftItems>) {
    let state = { ...EMPTY_DRAFT, ...items };
    // StrictMode runs every reducer twice, with the same result.
    const dispatch = (action: Parameters<typeof draftReducer>[1]) => {
      const before = state;
      state = draftReducer(before, action);
      expect(draftReducer(before, action)).toEqual(state);
    };
    const sent: DraftItems = { ...state };
    const messages: unknown[] = [];
    const fail = async (appended: boolean, afterClear = () => {}) => {
      const onReady = () => dispatch({ type: "clear", sent });
      mock.getChat.mockReturnValue({
        messages,
        sendMessage: async () => {
          afterClear();
          if (appended) messages.push({});
          throw new Error("send failed");
        },
      });
      const sending = sendComposerDraft("original", [], onReady, () =>
        dispatch({ type: "restore", sent }),
      );
      return sending
        .catch(() => {})
        .finally(() => dispatch({ type: "forget", sent }));
    };
    return {
      edit: (edit: (items: DraftItems) => Partial<DraftItems>) =>
        dispatch({ type: "edit", edit }),
      fail,
      get state() {
        return state;
      },
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mock.state.activeSessionId = "original";
    mock.busy.mockReturnValue(false);
  });

  const lists = [
    ["files", (id: string) => file(id)],
    ["snippets", (id: string) => snippet(id)],
    ["commands", (id: string) => command(id)],
  ] as const;

  it.each(lists)("keeps removed %s removed after a failure", async (list, make) => {
    const items = [make("a"), make("b"), make("c")];
    const draft = composer({ [list]: items });
    const failing = draft.fail(false, () => expect(draft.state[list]).toEqual([]));
    // The runtime is still loading.
    draft.edit((current) => ({
      [list]: (current[list] as unknown[]).filter((item) => item !== items[1]),
    }));
    await failing;
    expect(draft.state[list]).toEqual([items[0], items[2]]);
    expect(draft.state.cleared.size).toBe(0);
  });

  it.each(lists)("prefers newer %s with the same key", async (list, make) => {
    for (const when of ["before", "after"]) {
      const [old, other, newer] = [make("a"), make("b"), make("a")];
      const draft = composer({ [list]: [old, other] });
      const replace = () =>
        draft.edit((current) => ({
          [list]: [
            ...(current[list] as unknown[]).filter((item) => item !== old),
            newer,
          ],
        }));
      const failing = draft.fail(false, () => {
        if (when === "after") replace();
        else expect(draft.state[list]).toEqual([newer]);
      });
      if (when === "before") replace();
      await failing;
      const restored = draft.state[list] as unknown[];
      expect(restored).toHaveLength(2);
      expect(restored[0]).toBe(other);
      expect(restored[1]).toBe(newer);
    }
  });

  it("matches versions of one file and keeps lookalikes apart", async () => {
    const old = file("path-1-a", "path-a");
    const newer = file("path-2-a", "path-a");
    const [picked, alike] = [file("file-1"), file("file-2")];
    const draft = composer({ files: [old, picked] });
    await draft.fail(false, () =>
      draft.edit(({ files }) => ({
        files: [...attachFile(files, newer), alike],
      })),
    );
    expect(draft.state.files).toEqual([picked, newer, alike]);
  });

  it("replaces an attached file only when it changed", () => {
    const files = [file("path-1-a", "path-a"), file("file-1")];
    expect(attachFile(files, file("path-1-a", "path-a"))).toBe(files);
    const newer = file("path-2-a", "path-a");
    expect(attachFile(files, newer)).toEqual([newer, files[1]]);
    const other = file("path-1-b", "path-b");
    expect(attachFile(files, other)).toEqual([...files, other]);
    const slotless = file("file-2");
    expect(attachFile(files, slotless)).toEqual([...files, slotless]);
    expect(attachFile(files, file("file-1"))).toBe(files);
  });

  it("restores nothing once the message is in the history", async () => {
    const draft = composer({ files: [file("a")] });
    await draft.fail(true);
    expect(draft.state.files).toEqual([]);
    expect(draft.state.cleared.size).toBe(0);
  });

  it("keeps the items when the session changes before the send", async () => {
    const files = [file("a")];
    const draft = composer({ files });
    const failing = draft.fail(false);
    mock.state.activeSessionId = "other";
    await failing;
    expect(draft.state.files).toEqual(files);
  });

  it("restores overlapping sends independently", () => {
    const [a, b] = [file("a"), file("b")];
    const first: DraftItems = { files: [a], snippets: [], commands: [] };
    const second: DraftItems = { files: [b], snippets: [], commands: [] };
    let state = draftReducer(
      { ...EMPTY_DRAFT, files: [a] },
      { type: "clear", sent: first },
    );
    state = draftReducer(state, { type: "edit", edit: () => ({ files: [b] }) });
    state = draftReducer(state, { type: "clear", sent: second });
    state = draftReducer(state, { type: "restore", sent: first });
    expect(state.files).toEqual([a]);
    state = draftReducer(state, { type: "forget", sent: second });
    expect(state.cleared.size).toBe(0);
  });
});
