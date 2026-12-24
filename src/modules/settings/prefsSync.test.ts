import { beforeEach, describe, expect, it, vi } from "vitest";

type Handler = (e: { payload: unknown }) => void;

const backend = vi.hoisted(() => ({
  log: [] as string[],
  handlers: new Set<(e: { payload: unknown }) => void>(),
  entriesCalls: 0,
  gate: null as Promise<void> | null,
  failKey: null as string | null,
}));

vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: class {
    async set(key: string, value: unknown) {
      await backend.gate;
      if (backend.failKey === key) {
        throw new Error(`failed ${key}`);
      }
      backend.log.push(`set ${key}=${value}`);
    }
    async save() {
      backend.log.push("save");
    }
    async entries() {
      backend.entriesCalls++;
      return [];
    }
  },
}));

vi.mock("@tauri-apps/api/event", () => ({
  emit: async (_event: string, payload: unknown) => {
    backend.log.push("emit");
    for (const handler of backend.handlers) handler({ payload });
  },
  listen: async (_event: string, handler: Handler) => {
    backend.handlers.add(handler);
    return () => backend.handlers.delete(handler);
  },
}));

import {
  flushPendingPreferences,
  loadPreferences,
  onPreferencesChange,
  setThemeId,
  setZoomLevel,
} from "./store";

beforeEach(() => {
  backend.log = [];
  backend.handlers.clear();
  backend.entriesCalls = 0;
  backend.gate = null;
  backend.failKey = null;
});

describe("preference writes", () => {
  it("updates the writing window synchronously and saves before cross-window emit", async () => {
    const cb = vi.fn();
    const stop = await onPreferencesChange(cb);
    const done = setThemeId("nord");
    expect(cb.mock.calls).toEqual([["themeId", "nord"]]);
    await done;
    expect(cb).toHaveBeenCalledTimes(1);
    expect(backend.log).toEqual(["set themeId=nord", "save", "emit"]);
    stop();
  });

  it("collapses a burst to the first and latest values, in order", async () => {
    let open = () => {};
    backend.gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const writes = [1.1, 1.2, 1.3, 1.4].map((v) => setZoomLevel(v));
    open();
    await Promise.all(writes);
    expect(backend.log.filter((l) => l.startsWith("set"))).toEqual([
      "set zoomLevel=1.1",
      "set zoomLevel=1.4",
    ]);
    expect(backend.log[backend.log.length - 1]).toBe("emit");
  });

  it("isolates a failing key so unrelated queued keys still flush and save", async () => {
    let open = () => {};
    backend.gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    backend.failKey = "themeId";
    const failing = setThemeId("nord");
    const succeeding = setZoomLevel(1.25);
    open();
    await expect(failing).rejects.toThrow("failed themeId");
    await succeeding;
    expect(backend.log).toEqual(["set zoomLevel=1.25", "save", "emit"]);
  });

  it("reconciles local state when a remote event interleaves before our write commits", async () => {
    const cb = vi.fn();
    const stop = await onPreferencesChange(cb);
    let open = () => {};
    backend.gate = new Promise<void>((resolve) => {
      open = resolve;
    });

    const writeB = setThemeId("nord");
    expect(cb.mock.calls).toEqual([["themeId", "nord"]]);

    // Remote window's earlier A event arrives while our B write is in flight.
    for (const handler of backend.handlers) {
      handler({ payload: { key: "themeId", value: "dracula", source: "other" } });
    }
    expect(cb.mock.calls).toEqual([
      ["themeId", "nord"],
      ["themeId", "dracula"],
    ]);

    open();
    await writeB;
    expect(cb.mock.calls).toEqual([
      ["themeId", "nord"],
      ["themeId", "dracula"],
      ["themeId", "nord"],
    ]);
    stop();
  });

  it("flushPendingPreferences waits until queued writes have drained", async () => {
    let open = () => {};
    backend.gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    void setZoomLevel(1.2);
    void setThemeId("tide");
    let drained = false;
    const drainPromise = flushPendingPreferences().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);
    open();
    await drainPromise;
    expect(drained).toBe(true);
    expect(backend.log).toContain("set themeId=tide");
    expect(backend.log).toContain("set zoomLevel=1.2");
  });

  it("applies changes from other windows until unsubscribed", async () => {
    const cb = vi.fn();
    const stop = await onPreferencesChange(cb);
    const payload = { key: "themeId", value: "dracula", source: "other" };
    for (const handler of backend.handlers) handler({ payload });
    expect(cb.mock.calls).toEqual([["themeId", "dracula"]]);
    stop();
    await setThemeId("nord");
    expect(cb).toHaveBeenCalledTimes(1);
  });
});

describe("loadPreferences", () => {
  it("shares one read between concurrent callers but not later ones", async () => {
    const [a, b] = await Promise.all([loadPreferences(), loadPreferences()]);
    expect(a).toBe(b);
    expect(backend.entriesCalls).toBe(1);
    await loadPreferences();
    expect(backend.entriesCalls).toBe(2);
  });
});
