// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { invoke } from "@tauri-apps/api/core";
import type { UIMessage } from "@ai-sdk/react";
import { LazyStore } from "@tauri-apps/plugin-store";

export type SessionMeta = {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
};

const STORE_PATH = "fork-ade-ai-sessions.json";
const KEY_SESSIONS = "sessions";
const KEY_ACTIVE = "activeId";
const messagesKey = (id: string) => `messages:${id}`;

const store = new LazyStore(STORE_PATH, { defaults: {}, autoSave: 200 });

export type LoadedSessions = {
  sessions: SessionMeta[];
  activeId: string | null;
};

const KEY_MESSAGES = "messages";
const operations = new Map<string, Promise<unknown>>();

function sessionStore(id: string): LazyStore {
  if (id.length > 128 || !/^[a-zA-Z0-9_-]+$/.test(id))
    throw new Error("Invalid session ID");
  return new LazyStore(`fork-ade-ai-session-${id}.json`, {
    defaults: {},
    autoSave: false,
  });
}

function serialize<T>(id: string, operation: () => Promise<T>): Promise<T> {
  const next = (operations.get(id) ?? Promise.resolve())
    .catch(() => undefined)
    .then(operation);
  operations.set(id, next);
  const release = () => {
    if (operations.get(id) === next) operations.delete(id);
  };
  void next.then(release, release);
  return next;
}

function withSessionStore<T>(
  id: string,
  operation: (store: LazyStore) => Promise<T>,
): Promise<T> {
  return serialize(id, async () => {
    const session = sessionStore(id);
    try {
      return await operation(session);
    } finally {
      await session.close();
    }
  });
}

export async function loadAll(): Promise<LoadedSessions> {
  const [sessions, activeId] = await Promise.all([
    store.get<SessionMeta[]>(KEY_SESSIONS),
    store.get<string | null>(KEY_ACTIVE),
  ]);
  return { sessions: sessions ?? [], activeId: activeId ?? null };
}

export function loadMessages(id: string): Promise<UIMessage[] | null> {
  return withSessionStore(id, async (session) => {
    const messages = await session.get<UIMessage[]>(KEY_MESSAGES);
    if (messages != null) return messages;
    const legacy = await store.get<UIMessage[]>(messagesKey(id));
    if (legacy == null) return null;
    await session.set(KEY_MESSAGES, legacy);
    await session.save();
    await store.delete(messagesKey(id));
    await store.save();
    return legacy;
  });
}

export function saveSessionsList(sessions: SessionMeta[]): Promise<void> {
  return serialize(":index", () => store.set(KEY_SESSIONS, sessions));
}

export function saveActiveId(id: string | null): Promise<void> {
  return serialize(":index", () => store.set(KEY_ACTIVE, id));
}

export function saveMessages(id: string, messages: UIMessage[]): Promise<void> {
  return withSessionStore(id, async (session) => {
    await session.set(KEY_MESSAGES, messages);
    await session.save();
  });
}

export function deleteSessionData(id: string): Promise<void> {
  return serialize(id, async () => {
    await invoke("ai_session_file_delete", { sessionId: id });
    await store.delete(messagesKey(id));
    await store.save();
  });
}

export function newSessionId(): string {
  return `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function deriveTitle(messages: UIMessage[]): string {
  for (const m of messages) {
    if (m.role !== "user") continue;
    let attachmentTitle: string | undefined;
    for (const part of m.parts) {
      if (part.type === "file") {
        attachmentTitle ??=
          part.filename ??
          (part.mediaType.startsWith("image/")
            ? "Image attachment"
            : "File attachment");
      }
      if (part.type !== "text") continue;
      const selection = /<selection[^>]*source="(editor|terminal)"/.exec(
        part.text,
      );
      const filename = /<file[^>]*(?:name|path)="([^"]+)"/.exec(part.text)?.[1];
      if (selection) {
        attachmentTitle ??=
          selection[1] === "editor" ? "Editor selection" : "Terminal selection";
      }
      if (filename) attachmentTitle ??= filename.split(/[\\/]/).pop();
      const text = part.text
        .replace(/<terminal-context[\s\S]*?<\/terminal-context>\s*/g, "")
        .replace(/<env[\s\S]*?<\/env>\s*/g, "")
        .replace(/<selection[\s\S]*?<\/selection>\s*/g, "")
        .replace(/<file[\s\S]*?<\/file>\s*/g, "")
        .trim();
      if (text) return truncateTitle(text.split("\n")[0].trim());
    }
    if (attachmentTitle) return truncateTitle(attachmentTitle);
  }
  return "New chat";
}

function truncateTitle(title: string): string {
  return title.length > 40 ? `${title.slice(0, 40)}…` : title;
}
