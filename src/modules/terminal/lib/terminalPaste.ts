// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
export type TerminalPasteTarget = {
  paste: (text: string) => void;
  focus: () => void;
  options?: { disableStdin?: boolean };
};

export function pasteIntoTerminal(
  terminal: TerminalPasteTarget | null,
  text: string,
): boolean {
  if (!terminal || terminal.options?.disableStdin) return false;
  terminal.paste(text);
  terminal.focus();
  return true;
}
