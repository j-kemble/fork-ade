import { expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({
  calls: [] as string[],
  settle: [] as { resolve: () => void; reject: () => void }[],
}));

vi.mock("@/lib/platform", () => ({ IS_LINUX: true }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (command: string) => {
    ipc.calls.push(command);
    return new Promise<void>((resolve, reject) => {
      ipc.settle.push({ resolve, reject: () => reject(new Error("failed")) });
    });
  },
}));

import { startOmarchyWatch, stopOmarchyWatch } from "./omarchy";

const START = "omarchy_theme_watch_start";
const STOP = "omarchy_theme_watch_stop";

it("never lets a watch command overtake the previous one, even after a failure", async () => {
  const first = startOmarchyWatch().catch(() => "failed");
  const stop = stopOmarchyWatch();
  const second = startOmarchyWatch();

  await vi.waitFor(() => expect(ipc.calls).toEqual([START]));
  ipc.settle[0].reject();
  expect(await first).toBe("failed");
  await vi.waitFor(() => expect(ipc.calls).toEqual([START, STOP]));
  ipc.settle[1].resolve();
  await stop;
  await vi.waitFor(() => expect(ipc.calls).toEqual([START, STOP, START]));
  ipc.settle[2].resolve();
  await second;
});
