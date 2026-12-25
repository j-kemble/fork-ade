// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import type { UIMessage } from "ai";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  files: new Map<string, Map<string, unknown>>(),
  save: vi.fn(),
  get: vi.fn(),
  remove: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (command: string, args: { sessionId: string }) => {
    expect(command).toBe("ai_session_file_delete");
    mock.files.delete(`fork-ade-ai-session-${args.sessionId}.json`);
  },
}));

vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: class {
    constructor(private readonly path: string) {}
    private get data() {
      if (!mock.files.has(this.path)) mock.files.set(this.path, new Map());
      return mock.files.get(this.path);
    }
    async get(key: string) {
      mock.get(this.path, key);
      return this.data?.get(key);
    }
    async set(key: string, value: unknown) {
      this.data?.set(key, value);
    }
    async save() {
      await mock.save(this.path);
    }
    async delete(key: string) {
      mock.remove(this.path, key);
      this.data?.delete(key);
    }
    async clear() {
      this.data?.clear();
    }
    async close() {}
  },
}));

import {
  deleteSessionData,
  deriveTitle,
  loadAll,
  loadMessages,
} from "@/modules/ai/lib/sessions";

const index = "fork-ade-ai-sessions.json";
const session = "fork-ade-ai-session-session.json";
const history: UIMessage[] = [
  {
    role: "user",
    id: "message",
    parts: [{ type: "text", text: "hello" }],
  },
];

beforeEach(() => {
  mock.files.clear();
  mock.get.mockClear();
  mock.save.mockReset();
  mock.remove.mockClear();
});

describe("session disk format", () => {
  it("loads only index keys at cold boot and migrates on demand", async () => {
    mock.files.set(
      index,
      new Map<string, unknown>([
        ["activeId", "session"],
        ["messages:session", history],
      ]),
    );
    await expect(loadAll()).resolves.toEqual({
      activeId: "session",
      sessions: [],
    });
    expect(mock.get.mock.calls).toEqual([
      [index, "sessions"],
      [index, "activeId"],
    ]);
    await expect(loadMessages("session")).resolves.toEqual(history);
    expect(mock.save).toHaveBeenCalledWith(session);
    expect(mock.files.get(index)?.has("messages:session")).toBe(false);
    expect(mock.files.get(session)?.get("messages")).toEqual(history);
    await deleteSessionData("session");
    expect(mock.files.has(session)).toBe(false);
  });

  it("retains legacy history when the destination save fails", async () => {
    mock.files.set(index, new Map([["messages:session", history]]));
    mock.save.mockRejectedValueOnce(new Error("disk full"));
    await expect(loadMessages("session")).rejects.toThrow("disk full");
    expect(mock.remove).not.toHaveBeenCalled();
  });
});

describe("session titles", () => {
  it.each([
    [
      { type: "text", text: '<selection source="editor">source</selection>' },
      "Editor selection",
    ],
    [
      { type: "text", text: '<selection source="terminal">source</selection>' },
      "Terminal selection",
    ],
    [{ type: "text", text: '<file name="notes.md">source</file>' }, "notes.md"],
    [
      {
        type: "file",
        mediaType: "image/png",
        url: "data:image/png;base64,AA==",
      },
      "Image attachment",
    ],
  ])("titles attachment-only messages", (part, title) => {
    expect(
      deriveTitle([
        {
          id: "attachment",
          role: "user",
          parts: [part as UIMessage["parts"][number]],
        },
      ]),
    ).toBe(title);
  });
});
