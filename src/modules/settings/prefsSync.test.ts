import { beforeEach, describe, expect, it, vi } from "vitest";

type Handler = (e: { payload: unknown }) => void;

const backend = vi.hoisted(() => ({
  log: [] as string[],
  handlers: new Set<(e: { payload: unknown }) => void>(),
  entriesCalls: 0,
  gate: null as Promise<void> | null,
}));

vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: class {
    async set(key: string, value: unknown) {
      await backend.gate;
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
});

describe("preference writes", () => {
  it("updates the writing window synchronously and only once", async () => {
    const cb = vi.fn();
    const stop = await onPreferencesChange(cb);
    const done = setThemeId("nord");
    expect(cb.mock.calls).toEqual([["themeId", "nord"]]);
    await done;
    expect(cb).toHaveBeenCalledTimes(1);
    expect(backend.log).toEqual(["set themeId=nord", "emit", "save"]);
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
    expect(backend.log[backend.log.length - 1]).toBe("save");
  });

  it("keeps accepting writes after one fails", async () => {
    backend.gate = Promise.reject(new Error("store gone"));
    await expect(setThemeId("nord")).rejects.toThrow("store gone");
    backend.gate = null;
    await setThemeId("tide");
    expect(backend.log).toEqual(["set themeId=tide", "emit", "save"]);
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
