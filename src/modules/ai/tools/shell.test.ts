// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { describe, expect, it, vi } from "vitest";
import type { ToolContext } from "@/modules/ai/tools/context";

const native = vi.hoisted(() => ({
  shellBgSpawn: vi.fn(),
  shellBgKill: vi.fn(async () => {}),
  shellBgLogs: vi.fn(),
}));
vi.mock("@/modules/ai/lib/native", () => ({ native }));

import {
  buildShellTools,
  closeSessionBackgrounds,
  closeSessionShells,
} from "@/modules/ai/tools/shell";

function toolsFor(sessionId: string) {
  return buildShellTools({
    getCwd: () => "/repo",
    getSessionId: () => sessionId,
  } as ToolContext);
}

const options = { toolCallId: "run", messages: [] };

describe("shell process ownership", () => {
  it("keeps background jobs on eviction and terminates only the deleted session's jobs", async () => {
    const first = toolsFor("first");
    const second = toolsFor("second");
    native.shellBgSpawn.mockResolvedValueOnce(41).mockResolvedValueOnce(42);
    await first.bash_background.execute?.({ command: "echo first" }, options);
    await second.bash_background.execute?.({ command: "echo second" }, options);
    closeSessionShells("first");
    expect(native.shellBgKill).not.toHaveBeenCalled();

    await closeSessionBackgrounds("first");
    expect(native.shellBgKill.mock.calls).toEqual([[41]]);
    expect(
      await first.bash_logs.execute?.({ handle: 41 }, options),
    ).toHaveProperty("error");
    expect(native.shellBgLogs).not.toHaveBeenCalled();
    await closeSessionBackgrounds("second");
    expect(native.shellBgKill.mock.calls).toEqual([[41], [42]]);
  });

  it("cleans up a process that spawns after its session was deleted", async () => {
    let finishSpawn = (_handle: number) => {};
    native.shellBgSpawn.mockReturnValueOnce(
      new Promise<number>((resolve) => {
        finishSpawn = resolve;
      }),
    );
    const tools = toolsFor("late");
    const starting = tools.bash_background.execute?.(
      { command: "echo late" },
      options,
    );
    await closeSessionBackgrounds("late");
    finishSpawn(43);
    expect(await starting).toHaveProperty(
      "error",
      expect.stringContaining("session deleted"),
    );
    expect(native.shellBgKill).toHaveBeenCalledWith(43);
  });
});
