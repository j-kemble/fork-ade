// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import {
  Compartment,
  EditorState,
  Transaction,
  type TransactionSpec,
} from "@codemirror/state";
import type { EditorView, ViewUpdate } from "@codemirror/view";
import { indentUnit } from "@codemirror/language";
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

  const indent = new Compartment();

  function setup() {
    const doc = "const value = ";
    let state = EditorState.create({
      doc,
      selection: { anchor: doc.length },
      extensions: [inlineCompletion(context), indent.of(indentUnit.of("  "))],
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

  const cloud: AutocompletePrefs = {
    ...prefs,
    provider: "openai",
    apiKey: "key-a",
  };
  const compatible: AutocompletePrefs = {
    ...prefs,
    provider: "openai-compatible",
    apiKey: "key-a",
    openaiCompatibleEndpointId: "a",
    openaiCompatibleBaseURL: "http://localhost:1",
  };

  it.each([
    ["an unused URL", prefs, { ollamaBaseURL: "http://other", apiKey: "k" }],
    ["a local URL", cloud, { lmstudioBaseURL: "http://other" }],
    ["another endpoint", prefs, { openaiCompatibleEndpointId: "b" }],
  ])("keeps a completion when %s changes meanwhile", async (_l, from, change) => {
    for (const during of ["check", "request"]) {
      const { driver, dispatch } = setup();
      current = from;
      let resume = () => {};
      const paused = new Promise<void>((resolve) => {
        resume = resolve;
      });
      if (during === "check")
        mock.canonicalize.mockImplementationOnce(async (path: string) => {
          await paused;
          return path;
        });
      else
        mock.request.mockImplementationOnce(async () => {
          await paused;
          return "compute();";
        });
      await trigger(driver);
      expect(dispatch).not.toHaveBeenCalled();
      current = { ...from, ...change };
      resume();
      await vi.advanceTimersByTimeAsync(0);
      expect(dispatch).toHaveBeenCalledOnce();
    }
  });

  it.each([
    ["the local URL", prefs, { lmstudioBaseURL: "http://localhost:9" }],
    ["the cloud key", cloud, { apiKey: "key-b" }],
    ["the model", cloud, { modelId: "other" }],
    ["the endpoint", compatible, { openaiCompatibleEndpointId: "b" }],
    ["the endpoint key", compatible, { apiKey: "key-b" }],
    ["the endpoint URL", compatible, { openaiCompatibleBaseURL: "http://b" }],
  ])("misses the warm cache when %s changes", async (_l, from, change) => {
    const { driver, dispatch } = setup();
    current = from;
    await trigger(driver);
    await trigger(driver);
    expect(mock.request).toHaveBeenCalledOnce();
    current = { ...from, ...change };
    await trigger(driver);
    expect(mock.request).toHaveBeenCalledTimes(2);
    expect(mock.request.mock.lastCall?.[1]).toBe(current);
    expect(dispatch).toHaveBeenCalledTimes(3);
  });

  it("misses the warm cache when the indent unit changes", async () => {
    const { driver, view } = setup();
    await trigger(driver);
    view.dispatch({ effects: indent.reconfigure(indentUnit.of("\t")) });
    await trigger(driver);
    expect(mock.request).toHaveBeenCalledTimes(2);
    expect(mock.request.mock.lastCall?.[0].indentUnit).toBe("\t");
  });

  it("aborts the request of a provider that is no longer active", async () => {
    const { driver, dispatch } = setup();
    mock.request.mockReturnValueOnce(new Promise(() => {}));
    await trigger(driver);
    const signal: AbortSignal = mock.request.mock.lastCall?.[2];
    expect(signal.aborted).toBe(false);
    current = { ...prefs, lmstudioBaseURL: "http://localhost:9" };
    await trigger(driver);
    expect(signal.aborted).toBe(true);
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it("stops an automatic run after switching to manual mode", async () => {
    const type = (driver: CompletionDriver, view: EditorView) =>
      driver.update({
        docChanged: true,
        selectionSet: true,
        transactions: [
          view.state.update({
            annotations: Transaction.userEvent.of("input.type"),
          }),
        ],
      } as unknown as ViewUpdate);

    const idle = setup();
    type(idle.driver, idle.view);
    current = { ...prefs, trigger: "manual" };
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mock.canonicalize).not.toHaveBeenCalled();
    expect(mock.request).not.toHaveBeenCalled();

    current = prefs;
    const running = setup();
    mock.request.mockImplementationOnce(async () => {
      current = { ...prefs, trigger: "manual" };
      return "compute();";
    });
    type(running.driver, running.view);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mock.request).toHaveBeenCalledOnce();
    expect(running.dispatch).not.toHaveBeenCalled();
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
