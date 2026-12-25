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
  canRestoreDraft,
  type ComposerDraft,
  sendComposerDraft,
} from "@/modules/ai/lib/composer";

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

  it("restores only over a composer the user has not touched", () => {
    const empty: ComposerDraft = {
      value: "",
      files: [],
      pickedSnippets: [],
      pickedCommands: [],
    };
    const sent: ComposerDraft = {
      ...empty,
      value: "draft",
      files: [
        { id: "f", name: "f", kind: "text", mediaType: "text/plain", size: 1 },
      ],
    };
    expect(canRestoreDraft(empty, sent)).toBe(true);
    expect(canRestoreDraft(sent, sent)).toBe(true);
    expect(canRestoreDraft({ ...empty, value: "new" }, sent)).toBe(false);
    expect(canRestoreDraft({ ...empty, files: [...sent.files] }, sent)).toBe(
      false,
    );
  });
});
