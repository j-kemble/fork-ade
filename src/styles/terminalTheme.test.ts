import { describe, expect, it } from "vitest";
import { sameTerminalTheme } from "./terminalTheme";

describe("sameTerminalTheme", () => {
  const theme = { background: "rgb(0, 0, 0)", red: "rgb(255, 0, 0)" };

  it("matches equal colors across distinct objects", () => {
    expect(sameTerminalTheme({ ...theme }, theme)).toBe(true);
  });

  it("detects a changed color and a missing previous theme", () => {
    expect(sameTerminalTheme({ ...theme, red: "rgb(1, 0, 0)" }, theme)).toBe(
      false,
    );
    expect(sameTerminalTheme(undefined, theme)).toBe(false);
  });
});
