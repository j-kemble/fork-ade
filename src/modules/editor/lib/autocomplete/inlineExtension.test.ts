// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { EditorState, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({ canonicalize: vi.fn(), request: vi.fn() }));
vi.mock("@/modules/ai/lib/native", () => ({ native: mock }));
vi.mock("@/modules/editor/lib/autocomplete/provider", () => ({
  requestCompletion: mock.request,
}));

import {
  CompletionDriver,
  hasProviderKey,
  inlineCompletion,
  isCompletionPathSafe,
  type AutocompletePrefs,
} from "@/modules/editor/lib/autocomplete/inlineExtension";

const prefs: AutocompletePrefs = {
  enabled: true,
  trigger: "auto",
  provider: "lmstudio",
  modelId: "coding-model",
  apiKey: null,
  lmstudioBaseURL: "http://localhost:1234",
};

describe("autocomplete guards", () => {
  it("accepts configured local providers without keys and rejects empty endpoints", () => {
    expect(
      hasProviderKey({
        ...prefs,
        provider: "mlx",
        mlxBaseURL: "http://localhost:8080",
      }),
    ).toBe(true);
    expect(
      hasProviderKey({
        ...prefs,
        provider: "ollama",
        ollamaBaseURL: "http://localhost:11434",
      }),
    ).toBe(true);
    expect(
      hasProviderKey({
        ...prefs,
        provider: "openai-compatible",
        openaiCompatibleBaseURL: " ",
      }),
    ).toBe(false);
  });

  it("refuses sensitive paths and symlink destinations before requesting completion", async () => {
    const canonicalize = vi.fn(async () => "/home/user/.ssh/config");
    await expect(
      isCompletionPathSafe("/repo/.env", canonicalize),
    ).resolves.toBe(false);
    expect(canonicalize).not.toHaveBeenCalled();
    await expect(
      isCompletionPathSafe("/repo/link", canonicalize),
    ).resolves.toBe(false);
    await expect(
      isCompletionPathSafe("/repo/main.rs", async () => "/repo/main.rs"),
    ).resolves.toBe(true);
  });
});

describe("completion driver", () => {
  const PATH = "/repo/main.ts";
  const context = {
    getPrefs: () => prefs,
    getPath: () => PATH,
    getLanguage: () => "typescript",
  };

  function setup() {
    const doc = "const value = ";
    let state = EditorState.create({
      doc,
      selection: { anchor: doc.length },
      extensions: [inlineCompletion(context)],
    });
    const dispatch = vi.fn((spec: TransactionSpec) => {
      state = state.update(spec).state;
    });
    const view = {
      get state() {
        return state;
      },
      dispatch,
    } as unknown as EditorView;
    return { view, dispatch, driver: new CompletionDriver(view, context) };
  }

  async function trigger(driver: CompletionDriver) {
    driver.manualTrigger();
    await vi.advanceTimersByTimeAsync(0);
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    mock.canonicalize.mockImplementation(async (path: string) => path);
    mock.request.mockResolvedValue("compute();");
  });
  afterEach(() => vi.useRealTimers());

  it("reuses a recent path check and catches a later symlink swap", async () => {
    const { driver, dispatch } = setup();
    await trigger(driver);
    await trigger(driver);
    expect(mock.canonicalize).toHaveBeenCalledOnce();
    expect(dispatch).toHaveBeenCalledTimes(2);

    mock.canonicalize.mockResolvedValue("/home/user/.ssh/id_rsa");
    await vi.advanceTimersByTimeAsync(5_000);
    await trigger(driver);
    expect(mock.canonicalize).toHaveBeenCalledTimes(2);
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(mock.request).toHaveBeenCalledOnce();
  });

  it("drops a result when the document changed after the cursor", async () => {
    const { driver, dispatch, view } = setup();
    let finish = (_text: string) => {};
    mock.request.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        finish = resolve;
      }),
    );
    await trigger(driver);
    const cursor = view.state.selection.main.from;
    view.dispatch({ changes: { from: cursor, insert: "\nother();" } });
    expect(view.state.selection.main.from).toBe(cursor);
    dispatch.mockClear();
    finish("compute();");
    await vi.advanceTimersByTimeAsync(0);
    expect(dispatch).not.toHaveBeenCalled();
  });
});
