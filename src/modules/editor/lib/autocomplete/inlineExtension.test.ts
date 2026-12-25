// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { EditorState, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({ canonicalize: vi.fn(), request: vi.fn() }));
vi.mock("@/modules/ai/lib/native", () => ({ native: mock }));
const env = vi.hoisted(() => ({ current: { kind: "local" } as object }));
vi.mock("@/modules/workspace", () => ({
  currentWorkspaceEnv: () => env.current,
  workspaceScopeKey: (workspace: object) => JSON.stringify(workspace),
}));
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
    await expect(
      isCompletionPathSafe("/repo/missing.rs", async (path) => {
        if (path === "/repo") return path;
        throw "No such file or directory (os error 2)";
      }),
    ).resolves.toBe(true);
    await expect(
      isCompletionPathSafe("/repo/missing.env", async (path) => {
        if (path === "/repo") return path;
        throw "No such file or directory (os error 2)";
      }),
    ).resolves.toBe(false);
  });

  it("drops a result when an endpoint base URL changes mid-flight", async () => {
    const localPrefs: AutocompletePrefs = {
      ...prefs,
      lmstudioBaseURL: "http://localhost:1234",
    };
    let current = localPrefs;
    const context = {
      getPrefs: () => current,
      getPath: () => "/repo/main.ts",
      getLanguage: () => "typescript",
    };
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
    const driver = new CompletionDriver(view, context);
    vi.useFakeTimers();
    try {
      mock.canonicalize.mockResolvedValue("/repo/main.ts");
      let finish = (_text: string) => {};
      mock.request.mockReturnValueOnce(
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
      );
      driver.manualTrigger();
      await vi.advanceTimersByTimeAsync(0);
      current = { ...localPrefs, lmstudioBaseURL: "http://localhost:9999" };
      finish("compute();");
      await vi.advanceTimersByTimeAsync(0);
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("completion driver", () => {
  const PATH = "/repo/main.ts";
  let current = prefs;
  const context = {
    getPrefs: () => current,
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
    current = prefs;
    env.current = { kind: "local" };
    mock.canonicalize.mockImplementation(async (path: string) => path);
    mock.request.mockResolvedValue("compute();");
  });
  afterEach(() => vi.useRealTimers());

  it("checks the path every time and catches a symlink swap at once", async () => {
    const { driver, dispatch } = setup();
    await trigger(driver);
    await trigger(driver);
    expect(mock.canonicalize).toHaveBeenCalledTimes(2);
    expect(dispatch).toHaveBeenCalledTimes(2);

    mock.canonicalize.mockResolvedValue("/home/user/.ssh/id_rsa");
    await trigger(driver);
    expect(mock.canonicalize).toHaveBeenCalledTimes(3);
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(mock.request).toHaveBeenCalledOnce();
  });

  it.each([
    ["completion is turned off", () => (current = { ...prefs, enabled: false })],
    ["the workspace changes", () => (env.current = { kind: "wsl", distro: "x" })],
  ])("drops a result and caches nothing when %s", async (_label, change) => {
    const { driver, dispatch } = setup();
    let finish = (_text: string) => {};
    mock.request.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        finish = resolve;
      }),
    );
    await trigger(driver);
    change();
    finish("compute();");
    await vi.advanceTimersByTimeAsync(0);
    expect(dispatch).not.toHaveBeenCalled();

    current = prefs;
    env.current = { kind: "local" };
    await trigger(driver);
    expect(mock.request).toHaveBeenCalledTimes(2);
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
