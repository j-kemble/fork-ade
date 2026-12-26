// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { Terminal } from "@xterm/xterm";
import { describe, expect, it, vi } from "vitest";
import { pasteIntoTerminal } from "./terminalPaste";

describe("pasteIntoTerminal", () => {
  it("pastes and focuses the resolved terminal", () => {
    const terminal = { paste: vi.fn(), focus: vi.fn() };

    expect(pasteIntoTerminal(terminal, "/repo/file.ts ")).toBe(true);
    expect(terminal.paste).toHaveBeenCalledWith("/repo/file.ts ");
    expect(terminal.focus).toHaveBeenCalledOnce();
  });

  it.each([true, false])(
    "lets xterm frame AI input for bracketed mode %s",
    async (bracketed) => {
      const terminal = new Terminal();
      // The browser renderer normally supplies this field when the pane opens.
      const core = (
        terminal as unknown as { _core: { textarea?: { value: string } } }
      )._core;
      core.textarea = { value: "" };
      const onData = vi.fn();
      const subscription = terminal.onData(onData);
      try {
        await new Promise<void>((resolve) =>
          terminal.write(bracketed ? "\x1b[?2004h" : "\x1b[?2004l", resolve),
        );
        const focused = vi.fn();
        expect(
          pasteIntoTerminal(
            { paste: (text) => terminal.paste(text), focus: focused },
            "echo ok",
          ),
        ).toBe(true);
        expect(onData).toHaveBeenCalledWith(
          bracketed ? "\x1b[200~echo ok\x1b[201~" : "echo ok",
        );
        expect(focused).toHaveBeenCalledOnce();
      } finally {
        subscription.dispose();
        terminal.dispose();
      }
    },
  );

  it("reports that a Blocks prompt with disabled stdin cannot accept xterm paste", () => {
    const terminal = {
      paste: vi.fn(),
      focus: vi.fn(),
      options: { disableStdin: true },
    };
    expect(pasteIntoTerminal(terminal, "echo ok")).toBe(false);
    expect(terminal.paste).not.toHaveBeenCalled();
    expect(terminal.focus).not.toHaveBeenCalled();
  });

  it("returns false when no terminal is resolved", () => {
    expect(pasteIntoTerminal(null, "/repo/file.ts ")).toBe(false);
  });
});
