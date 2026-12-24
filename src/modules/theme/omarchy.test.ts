import { describe, expect, it } from "vitest";
import {
  buildOmarchyTheme,
  contrastRatio,
  DEFAULT_OMARCHY_CHROME,
  FALLBACK_OMARCHY_PALETTE,
  hexWithAlpha,
  mixHex,
  type OmarchyPalette,
  type OmarchyThemeSnapshot,
  resolveOmarchyChromeVars,
  sameOmarchySnapshot,
} from "./omarchy";
import { OMARCHY_THEME_ID } from "./types";

const STARSHIP: OmarchyPalette = {
  background: "#1c1c1e",
  darkBackground: "#161618",
  darkerBackground: "#0e0e10",
  lighterBackground: "#2c2c2e",
  foreground: "#f5f5f7",
  darkForeground: "#98989d",
  lightForeground: "#fbfbfd",
  brightForeground: "#ffffff",
  accent: "#ff9f0a",
  selection: "#3a3a3c",
  selectionForeground: "#ffffff",
  muted: "#8e8e93",
  cursor: "#ffffff",
  red: "#ff5f4a",
  green: "#ff9f0a",
  yellow: "#ffc27a",
  blue: "#8fb8de",
  magenta: "#ff8fa3",
  cyan: "#a6dcef",
  orange: "#ff6a3d",
  brown: "#b8a99a",
  brightRed: "#ff8373",
  brightGreen: "#ffb340",
  brightYellow: "#ffd8a8",
  brightBlue: "#b5d0ea",
  brightMagenta: "#ffb3c1",
  brightCyan: "#cdeefa",
};

const CATPPUCCIN_LATTE: OmarchyPalette = {
  background: "#eff1f5",
  darkBackground: "#e3e4e8",
  darkerBackground: "#d7d8dc",
  lighterBackground: "#dce0e8",
  foreground: "#4c4f69",
  darkForeground: "#9ca0b0",
  lightForeground: "#5c5f77",
  brightForeground: "#4c4f69",
  accent: "#1e66f5",
  selection: "#ccd0da",
  selectionForeground: "#4c4f69",
  muted: "#acb0be",
  cursor: "#4c4f69",
  red: "#d20f39",
  green: "#40a02b",
  yellow: "#df8e1d",
  blue: "#1e66f5",
  magenta: "#ea76cb",
  cyan: "#179299",
  orange: "#d84e2b",
  brown: "#6c2715",
  brightRed: "#d20f39",
  brightGreen: "#40a02b",
  brightYellow: "#df8e1d",
  brightBlue: "#1e66f5",
  brightMagenta: "#ea76cb",
  brightCyan: "#179299",
};

const WHITE_LIGHT: OmarchyPalette = {
  background: "#ffffff",
  darkBackground: "#f5f5f5",
  darkerBackground: "#e8e8e8",
  lighterBackground: "#c0c0c0",
  foreground: "#000000",
  darkForeground: "#c0c0c0",
  lightForeground: "#000000",
  brightForeground: "#000000",
  accent: "#6e6e6e",
  selection: "#c0c0c0",
  selectionForeground: "#000000",
  muted: "#808080",
  cursor: "#000000",
  red: "#2a2a2a",
  green: "#3a3a3a",
  yellow: "#4a4a4a",
  blue: "#1a1a1a",
  magenta: "#2e2e2e",
  cyan: "#3e3e3e",
  orange: "#4a4a4a",
  brown: "#252525",
  brightRed: "#2a2a2a",
  brightGreen: "#3a3a3a",
  brightYellow: "#4a4a4a",
  brightBlue: "#1a1a1a",
  brightMagenta: "#2e2e2e",
  brightCyan: "#3e3e3e",
};

const VANTABLACK: OmarchyPalette = {
  background: "#000000",
  darkBackground: "#090909",
  darkerBackground: "#070707",
  lighterBackground: "#1a1a1a",
  foreground: "#ffffff",
  darkForeground: "#505050",
  lightForeground: "#ececec",
  brightForeground: "#ffffff",
  accent: "#8d8d8d",
  selection: "#1a1a1a",
  selectionForeground: "#ffffff",
  muted: "#7a7a7a",
  cursor: "#ffffff",
  red: "#a4a4a4",
  green: "#b6b6b6",
  yellow: "#cecece",
  blue: "#8d8d8d",
  magenta: "#9b9b9b",
  cyan: "#b0b0b0",
  orange: "#b9b9b9",
  brown: "#5c5c5c",
  brightRed: "#a4a4a4",
  brightGreen: "#b6b6b6",
  brightYellow: "#cecece",
  brightBlue: "#8d8d8d",
  brightMagenta: "#9b9b9b",
  brightCyan: "#b0b0b0",
};

function makeSnapshot(
  over: Partial<OmarchyThemeSnapshot> = {},
): OmarchyThemeSnapshot {
  return {
    available: true,
    themeName: "Starship",
    mode: "dark",
    palette: STARSHIP,
    chrome: { ...DEFAULT_OMARCHY_CHROME, radius: 0, borderSize: 2 },
    ...over,
  };
}

describe("omarchy theme builder", () => {
  it("mixes hex colors and formats rgba alpha strings", () => {
    expect(mixHex("#000000", "#ffffff", 0.5)).toBe("#808080");
    expect(hexWithAlpha("#ff9f0a", 0.5)).toBe("rgba(255,159,10,0.5)");
  });

  it("maps a dark Omarchy palette to UI colors, radius, and 16-color ANSI palette", () => {
    const theme = buildOmarchyTheme(makeSnapshot());
    expect(theme.id).toBe(OMARCHY_THEME_ID);
    expect(theme.name).toBe("Omarchy");
    expect(theme.description).toBe("Follows Omarchy (Starship)");

    const dark = theme.variants.dark;
    expect(dark).toBeDefined();
    expect(theme.variants.light).toBeUndefined();
    expect(dark?.colors?.background).toBe("#1c1c1e");
    expect(dark?.colors?.card).toBe("#161618");
    expect(dark?.colors?.primary).toBe("#ff9f0a");
    expect(dark?.colors?.radius).toBe("0px");
    expect(
      contrastRatio(
        dark?.colors?.primary ?? "#000000",
        dark?.colors?.primaryForeground ?? "#000000",
      ),
    ).toBeGreaterThanOrEqual(4.5);

    expect(dark?.terminal?.ansi).toHaveLength(16);
    expect(dark?.terminal?.ansi?.[0]).toBe(STARSHIP.background);
    expect(dark?.terminal?.ansi?.[7]).toBe(STARSHIP.foreground);
    expect(dark?.terminal?.ansi?.[8]).toBe(STARSHIP.muted);
    expect(dark?.terminal?.ansi?.[15]).toBe(STARSHIP.brightForeground);
    expect(dark?.terminal?.cursor).toBe(STARSHIP.cursor);
  });

  it("maps a light Omarchy palette cleanly with readable muted foreground and primary contrast", () => {
    const theme = buildOmarchyTheme(
      makeSnapshot({
        themeName: "Catppuccin Latte",
        mode: "light",
        palette: CATPPUCCIN_LATTE,
        chrome: { ...DEFAULT_OMARCHY_CHROME, radius: 8, borderSize: 2 },
      }),
    );

    const light = theme.variants.light;
    expect(light).toBeDefined();
    expect(theme.variants.dark).toBeUndefined();
    expect(light?.colors?.background).toBe("#eff1f5");
    expect(light?.colors?.radius).toBe("8px");
    expect(
      contrastRatio(
        light?.colors?.primary ?? "#ffffff",
        light?.colors?.primaryForeground ?? "#ffffff",
      ),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(
        light?.colors?.background ?? "#ffffff",
        light?.colors?.mutedForeground ?? "#ffffff",
      ),
    ).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps mutedForeground legible on extreme monochrome themes (white and vantablack)", () => {
    for (const [name, mode, palette] of [
      ["White", "light", WHITE_LIGHT],
      ["Vantablack", "dark", VANTABLACK],
    ] as const) {
      const theme = buildOmarchyTheme(
        makeSnapshot({ themeName: name, mode, palette }),
      );
      const colors = theme.variants[mode]?.colors;
      expect(colors?.mutedForeground).toBeDefined();
      expect(
        contrastRatio(palette.background, colors?.mutedForeground ?? "#000000"),
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(palette.accent, colors?.primaryForeground ?? "#000000"),
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("falls back gracefully when palette and themeName are null", () => {
    const theme = buildOmarchyTheme(
      makeSnapshot({ themeName: null, palette: null }),
    );
    expect(theme.description).toBe("Follows your active Omarchy theme");
    expect(theme.variants.dark?.colors?.background).toBe(
      FALLBACK_OMARCHY_PALETTE.background,
    );
    expect(theme.variants.dark?.colors?.primary).toBe(
      FALLBACK_OMARCHY_PALETTE.accent,
    );
  });

  it("resolves chrome CSS variables from Hyprland rounding and shell.toml borders", () => {
    const vars = resolveOmarchyChromeVars(
      makeSnapshot({
        chrome: {
          radius: 6,
          borderSize: 2,
          activeBorder: "rgba(138,133,136,0.933)",
          controlBorder: "rgba(250,252,251,0.4)",
          focusBorder: "rgba(250,252,251,0.25)",
          popupBorder: "rgba(138,133,136,0.933)",
        },
      }),
    );
    expect(vars["--window-radius"]).toBe("6px");
    expect(vars["--omarchy-popup-border-width"]).toBe("2px");
    expect(vars["--omarchy-popup-border"]).toBe("rgba(138,133,136,0.933)");
    expect(vars["--omarchy-outline"]).toBe("rgba(250,252,251,0.4)");
    expect(vars["--omarchy-focus-outline"]).toBe("rgba(250,252,251,0.25)");
  });

  it("treats a snapshot that crossed IPC unchanged as the same", () => {
    const snapshot = makeSnapshot();
    const copy = JSON.parse(JSON.stringify(snapshot)) as OmarchyThemeSnapshot;
    expect(sameOmarchySnapshot(snapshot, copy)).toBe(true);
    copy.chrome.radius += 1;
    expect(sameOmarchySnapshot(snapshot, copy)).toBe(false);
    expect(sameOmarchySnapshot(null, snapshot)).toBe(false);
  });

  it("preserves explicit legacy ANSI color0 and color7 when supplied", () => {
    const theme = buildOmarchyTheme(
      makeSnapshot({
        palette: {
          ...STARSHIP,
          ansiBlack: "#202020",
          ansiWhite: "#ebdbb2",
        },
      }),
    );
    expect(theme.variants.dark?.terminal?.ansi?.[0]).toBe("#202020");
    expect(theme.variants.dark?.terminal?.ansi?.[7]).toBe("#ebdbb2");
  });
});
