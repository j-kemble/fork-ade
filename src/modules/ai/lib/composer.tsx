// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { toast } from "sonner";
import { native } from "@/modules/ai/lib/native";
import { checkReadableCanonical } from "@/modules/ai/lib/security";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import { useWhisperRecording } from "@/modules/ai/hooks/useWhisperRecording";
import { expandSnippetTokens, type Snippet } from "@/modules/ai/lib/snippets";
import {
  tryRunSlashCommand,
  type SlashCommandMeta,
} from "@/modules/ai/lib/slashCommands";
import {
  getChat,
  isChatBusy,
  useChatStore,
} from "@/modules/ai/store/chatStore";
import { useSnippetsStore } from "@/modules/ai/store/snippetsStore";

export type FileAttachment = {
  id: string;
  /** The file behind the attachment, whichever version of it was read. */
  slot?: string;
  name: string;
  kind: "image" | "text" | "selection";
  mediaType: string;
  url?: string;
  text?: string;
  size: number;
  /** For kind === "selection": which surface it came from. */
  source?: "terminal" | "editor";
};

type MessagePart =
  | { type: "text"; text: string }
  | { type: "file"; mediaType: string; url: string; filename?: string };

/** A failed send gives a field back unless the user filled it meanwhile. */
export function restoreField<T extends string | readonly unknown[]>(
  current: T,
  sent: T,
): T {
  return current.length ? current : sent;
}

/** Puts cleared items back ahead of the current ones, which win by key. */
export function restoreItems<T>(
  current: readonly T[],
  cleared: readonly T[],
  key: (item: T) => string,
): T[] {
  const present = new Set(current.map(key));
  return [...cleared.filter((item) => !present.has(key(item))), ...current];
}

export type DraftItems = {
  files: FileAttachment[];
  snippets: Snippet[];
  commands: SlashCommandMeta[];
};

type DraftState = DraftItems & {
  /** What each unfinished send took out of the draft. */
  cleared: ReadonlyMap<DraftItems, DraftItems>;
};

type DraftAction =
  | { type: "edit"; edit: (items: DraftItems) => Partial<DraftItems> }
  | { type: "clear" | "restore" | "forget"; sent: DraftItems };

export const EMPTY_DRAFT: DraftState = {
  files: [],
  snippets: [],
  commands: [],
  cleared: new Map(),
};

/**
 * Only the item instances that were sent leave the draft, and only what left it
 * comes back, so edits made while a send starts are kept.
 */
export function draftReducer(
  state: DraftState,
  action: DraftAction,
): DraftState {
  if (action.type === "edit") return { ...state, ...action.edit(state) };
  const { sent } = action;
  const cleared = new Map(state.cleared);
  if (action.type === "clear") {
    const split = <T,>(current: T[], items: T[]) => {
      const submitted = new Set(items);
      return {
        taken: current.filter((item) => submitted.has(item)),
        kept: current.filter((item) => !submitted.has(item)),
      };
    };
    const files = split(state.files, sent.files);
    const snippets = split(state.snippets, sent.snippets);
    const commands = split(state.commands, sent.commands);
    cleared.set(sent, {
      files: files.taken,
      snippets: snippets.taken,
      commands: commands.taken,
    });
    return {
      files: files.kept,
      snippets: snippets.kept,
      commands: commands.kept,
      cleared,
    };
  }
  const taken = cleared.get(sent);
  if (!taken) return state;
  cleared.delete(sent);
  if (action.type === "forget") return { ...state, cleared };
  return {
    files: restoreItems(
      state.files,
      taken.files,
      (file) => file.slot ?? file.id,
    ),
    snippets: restoreItems(state.snippets, taken.snippets, ({ id }) => id),
    commands: restoreItems(state.commands, taken.commands, ({ name }) => name),
    cleared,
  };
}

export async function sendComposerDraft(
  sessionId: string,
  parts: MessagePart[],
  onReady: () => void,
  onUnsent?: () => void,
): Promise<void> {
  const { getOrCreateChat } = await import("@/modules/ai/store/chatRuntime");
  if (
    useChatStore.getState().activeSessionId !== sessionId ||
    isChatBusy(sessionId)
  )
    return;
  const chat = getOrCreateChat(sessionId);
  const current = useChatStore.getState();
  if (current.activeSessionId !== sessionId || isChatBusy(sessionId)) return;
  current.patchAgentMeta({ hitStepCap: false, compactionNotice: null });
  if (!current.mini.open) current.openMini();
  const sentBefore = chat.messages.length;
  onReady();
  try {
    await chat.sendMessage({ role: "user", parts });
  } catch (error) {
    // Once the message is in the history, restoring would duplicate it.
    if (chat.messages.length <= sentBefore) onUnsent?.();
    throw error;
  }
}

/** Adds a file from a known path, or replaces an older version of it. */
export function attachFile(
  files: FileAttachment[],
  attachment: FileAttachment,
): FileAttachment[] {
  if (!attachment.slot) {
    return files.some((file) => file.id === attachment.id)
      ? files
      : [...files, attachment];
  }
  const older = files.find((file) => file.slot === attachment.slot);
  if (!older) return [...files, attachment];
  if (older.id === attachment.id) return files;
  return files.map((file) => (file === older ? attachment : file));
}

export const MAX_TEXT_INLINE = 200_000;
export const ACCEPTED_FILES =
  "image/*,.txt,.md,.json,.yaml,.yml,.toml,.sh,.zsh,.bash,.py,.js,.jsx,.ts,.tsx,.rs,.go,.java,.c,.cpp,.h,.hpp,.html,.css,.csv,.log,.env,.config,.conf,.ini,Dockerfile,.dockerfile";

type Voice = ReturnType<typeof useWhisperRecording>;

type ComposerCtx = {
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  value: string;
  setValue: React.Dispatch<React.SetStateAction<string>>;
  files: FileAttachment[];
  addFiles: (list: FileList | null) => Promise<void>;
  /** Attach a file by absolute path - used by the file explorer's "Attach to Agent". */
  attachFileByPath: (path: string) => Promise<void>;
  removeFile: (id: string) => void;
  pickedSnippets: Snippet[];
  addSnippet: (s: Snippet) => void;
  removeSnippet: (id: string) => void;
  pickedCommands: SlashCommandMeta[];
  addCommand: (c: SlashCommandMeta) => void;
  removeCommand: (name: string) => void;
  isBusy: boolean;
  submit: () => void;
  stop: () => void;
  voice: Voice;
  canSend: boolean;
};

const Ctx = createContext<ComposerCtx | null>(null);

export function useComposer(): ComposerCtx {
  const ctx = useContext(Ctx);
  if (!ctx)
    throw new Error("useComposer must be used inside <AiComposerProvider>");
  return ctx;
}

type ProviderProps = {
  children: React.ReactNode;
};

export function AiComposerProvider({ children }: ProviderProps) {
  const sessionId = useChatStore((s) => s.activeSessionId);
  const status = useChatStore((s) => s.agentMeta.status);
  const isBusy =
    status === "thinking" ||
    status === "streaming" ||
    status === "awaiting-approval";

  const [value, setValue] = useState("");
  const [draft, dispatchDraft] = useReducer(draftReducer, EMPTY_DRAFT);
  const { files, snippets: pickedSnippets, commands: pickedCommands } = draft;
  const editDraft = useCallback(
    (edit: (items: DraftItems) => Partial<DraftItems>) =>
      dispatchDraft({ type: "edit", edit }),
    [],
  );
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const focusSignal = useChatStore((s) => s.focusSignal);
  const pendingPrefill = useChatStore((s) => s.pendingPrefill);
  const consumePrefill = useChatStore((s) => s.consumePrefill);
  const pendingSelections = useChatStore((s) => s.pendingSelections);
  const consumeSelections = useChatStore((s) => s.consumeSelections);

  useEffect(() => {
    if (focusSignal === 0) return;
    textareaRef.current?.focus();
    if (pendingPrefill != null) {
      const text = consumePrefill();
      if (text) setValue((v) => (v ? `${text}${v}` : text));
    }
  }, [focusSignal, pendingPrefill, consumePrefill]);

  // Re-focus the textarea whenever the agent finishes a response
  const prevIsBusyRef = useRef(false);
  useEffect(() => {
    if (prevIsBusyRef.current && !isBusy) {
      requestAnimationFrame(() => textareaRef.current?.focus());
    }
    prevIsBusyRef.current = isBusy;
  }, [isBusy]);

  useEffect(() => {
    if (pendingSelections.length === 0) return;
    const drained = consumeSelections();
    if (drained.length === 0) return;
    editDraft(({ files: prev }) => {
      const existing = new Set(prev.map((f) => f.id));
      const next: FileAttachment[] = [];
      for (const sel of drained) {
        if (existing.has(sel.id)) continue;
        next.push({
          id: sel.id,
          name:
            sel.source === "editor" ? "Editor selection" : "Terminal selection",
          kind: "selection",
          mediaType: "text/plain",
          text: sel.text,
          size: sel.text.length,
          source: sel.source,
        });
      }
      return { files: next.length ? [...prev, ...next] : prev };
    });
  }, [pendingSelections, consumeSelections, editDraft]);

  const voice = useWhisperRecording({
    onResult: (transcript: string) => {
      setValue((v) => (v ? `${v} ${transcript}` : transcript));
      requestAnimationFrame(() => textareaRef.current?.focus());
    },
  });

  const addFiles = async (list: FileList | null) => {
    if (!list) return;
    const next: FileAttachment[] = [];
    for (const f of Array.from(list)) {
      const att = await readAttachment(f);
      if (att) next.push(att);
    }
    if (next.length)
      editDraft((items) => ({ files: [...items.files, ...next] }));
  };

  const removeFile = (id: string) =>
    editDraft((items) => ({ files: items.files.filter((f) => f.id !== id) }));

  const addSnippet = (s: Snippet) =>
    editDraft(({ snippets }) => ({
      snippets: snippets.some((p) => p.id === s.id)
        ? snippets
        : [...snippets, s],
    }));
  const removeSnippet = (id: string) =>
    editDraft(({ snippets }) => ({
      snippets: snippets.filter((s) => s.id !== id),
    }));

  const addCommand = (cmd: SlashCommandMeta) =>
    editDraft(({ commands }) => ({
      commands: commands.some((p) => p.name === cmd.name)
        ? commands
        : [...commands, cmd],
    }));
  const removeCommand = (name: string) =>
    editDraft(({ commands }) => ({
      commands: commands.filter((c) => c.name !== name),
    }));

  const attachFileByPath = useCallback(async (path: string) => {
    try {
      const safety = await checkReadableCanonical(path, native.canonicalize);
      if (!safety.ok) {
        toast.error(safety.reason);
        return;
      }
      const result = await native.readFile(safety.canonical);
      if (result.kind !== "text" || result.size > MAX_TEXT_INLINE) {
        toast.error("Attach a text file of 200 KB or less.");
        return;
      }
      const name = path.split(/[\\/]/).pop() || path;
      const attachment: FileAttachment = {
        id: `path-${result.mtime}-${result.size}-${safety.canonical}`,
        slot: `path-${safety.canonical}`,
        name,
        kind: "text",
        mediaType: "text/plain",
        text: result.content,
        size: result.size,
      };
      editDraft((items) => ({ files: attachFile(items.files, attachment) }));
      // Open the AI panel & focus the input so the user sees the chip.
      useChatStore.getState().focusInput();
    } catch (e) {
      toast.error(`Could not attach file: ${String(e)}`);
    }
  }, [editDraft]);

  // Listen for explorer's "Attach to Agent" event.
  useEffect(() => {
    const onAttach = (e: Event) => {
      const path = (e as CustomEvent<string>).detail;
      if (typeof path === "string" && path.length > 0) {
        void attachFileByPath(path);
      }
    };
    window.addEventListener("fork-ade:ai-attach-file", onAttach);
    return () =>
      window.removeEventListener("fork-ade:ai-attach-file", onAttach);
  }, [attachFileByPath]);

  const submit = () => {
    if (isBusy) return;
    const trimmed = value.trim();
    if (
      !trimmed &&
      files.length === 0 &&
      pickedSnippets.length === 0 &&
      pickedCommands.length === 0
    )
      return;

    // Slash-command interception. `/plan` toggles plan mode; `/init` rewrites
    // the prompt to the FORK-ADE.md scan template before sending.
    let effectiveText = trimmed;
    let commandMarker: string | null = null;
    let commandSource = trimmed;
    if (
      pickedCommands.length > 0 &&
      !trimmed.startsWith("/") &&
      !trimmed.startsWith("#")
    ) {
      commandSource = `#${pickedCommands[0].name} ${trimmed}`.trim();
    }
    if (commandSource.startsWith("/") || commandSource.startsWith("#")) {
      const outcome = tryRunSlashCommand(commandSource);
      if (outcome.kind === "handled") {
        setValue("");
        editDraft(() => ({ commands: [], snippets: [] }));
        if (outcome.toast) console.info(outcome.toast);
        return;
      }
      if (outcome.kind === "send-prompt") {
        effectiveText = outcome.prompt;
        if (outcome.commandName) {
          commandMarker = `<fork-ade-command name="${outcome.commandName}" />`;
        }
      }
    }

    const parts: MessagePart[] = [];
    const fileBlocks = files
      .filter((f) => f.kind === "text")
      .map(
        (f) =>
          `<file name="${f.name}" mediaType="${f.mediaType}">\n${f.text ?? ""}\n</file>`,
      );
    const selectionBlocks = files
      .filter((f) => f.kind === "selection")
      .map(
        (f) =>
          `<selection source="${f.source ?? "terminal"}">\n${f.text ?? ""}\n</selection>`,
      );
    const { body: bodyAfterTokens, blocks: snippetBlocks } =
      expandSnippetTokens(effectiveText, useSnippetsStore.getState().snippets);
    const seenHandles = new Set<string>();
    const allSnippetBlocks: string[] = [];
    for (const s of pickedSnippets) {
      if (seenHandles.has(s.handle)) continue;
      seenHandles.add(s.handle);
      allSnippetBlocks.push(
        `<snippet name="${s.handle}">\n${s.content}\n</snippet>`,
      );
    }
    for (const block of snippetBlocks) {
      const m = block.match(/^<snippet name="([^"]+)"/);
      if (m && seenHandles.has(m[1])) continue;
      if (m) seenHandles.add(m[1]);
      allSnippetBlocks.push(block);
    }
    const composed = [
      commandMarker ?? "",
      allSnippetBlocks.join("\n\n"),
      selectionBlocks.join("\n\n"),
      fileBlocks.join("\n\n"),
      bodyAfterTokens,
    ]
      .filter(Boolean)
      .join("\n\n");
    if (composed) parts.push({ type: "text", text: composed });

    for (const f of files) {
      if (f.kind === "image" && f.url) {
        parts.push({
          type: "file",
          mediaType: f.mediaType,
          url: f.url,
          filename: f.name,
        });
      }
    }

    if (!sessionId || isChatBusy(sessionId)) return;
    const sent: DraftItems = {
      files,
      snippets: pickedSnippets,
      commands: pickedCommands,
    };
    const clearDraft = () => {
      setValue((text) => (text === value ? "" : text));
      dispatchDraft({ type: "clear", sent });
      requestAnimationFrame(() => textareaRef.current?.focus());
    };
    const restoreDraft = () => {
      setValue((text) => restoreField(text, value));
      dispatchDraft({ type: "restore", sent });
    };
    void sendComposerDraft(sessionId, parts, clearDraft, restoreDraft)
      .catch(() => toast.error("Could not send the message."))
      .finally(() => dispatchDraft({ type: "forget", sent }));
  };

  const stop = () => {
    if (!sessionId) return;
    void getChat(sessionId)?.stop();
  };

  const canSend =
    !isBusy &&
    (value.trim().length > 0 ||
      files.length > 0 ||
      pickedSnippets.length > 0 ||
      pickedCommands.length > 0);

  const ctx: ComposerCtx = {
    textareaRef,
    value,
    setValue,
    files,
    addFiles,
    attachFileByPath,
    removeFile,
    pickedSnippets,
    addSnippet,
    removeSnippet,
    pickedCommands,
    addCommand,
    removeCommand,
    isBusy,
    submit,
    stop,
    voice,
    canSend,
  };

  return <Ctx.Provider value={ctx}>{children}</Ctx.Provider>;
}

async function readAttachment(file: File): Promise<FileAttachment | null> {
  // The browser hides the path, so files that merely look alike stay apart.
  const id = `file-${crypto.randomUUID()}`;
  if (file.type.startsWith("image/")) {
    const url = await readAsDataURL(file);
    return {
      id,
      name: file.name,
      kind: "image",
      mediaType: file.type || "image/png",
      url,
      size: file.size,
    };
  }
  if (file.size > MAX_TEXT_INLINE) return null;
  const text = await file.text();
  return {
    id,
    name: file.name,
    kind: "text",
    mediaType: file.type || "text/plain",
    text,
    size: file.size,
  };
}

function readAsDataURL(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}
