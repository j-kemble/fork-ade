import { IS_LINUX } from "@/lib/platform";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  OMARCHY_THEME_ID,
  type TerminalPalette,
  type Theme,
  type ThemeColors,
} from "./types";

export type OmarchyMode = "dark" | "light";

export type OmarchyPalette = {
  background: string;
  darkBackground: string;
  darkerBackground: string;
  lighterBackground: string;
  foreground: string;
  darkForeground: string;
  lightForeground: string;
  brightForeground: string;
  accent: string;
  selection: string;
  selectionForeground: string;
  muted: string;
  cursor: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  orange: string;
  brown: string;
  brightRed: string;
  brightGreen: string;
  brightYellow: string;
  brightBlue: string;
  brightMagenta: string;
  brightCyan: string;
  ansiBlack?: string;
  ansiWhite?: string;
};

export type OmarchyChrome = {
  radius: number;
  borderSize: number;
  activeBorder: string | null;
  controlBorder: string | null;
  focusBorder: string | null;
  popupBorder: string | null;
};

export type OmarchyThemeSnapshot = {
  available: boolean;
  themeName: string | null;
  mode: OmarchyMode;
  palette: OmarchyPalette | null;
  chrome: OmarchyChrome;
};

const OMARCHY_CHANGED_EVENT = "runjunction://omarchy-theme-changed";
const FAST_PATH_OMARCHY_KEY = "runjunction-omarchy-theme-shadow";

export const DEFAULT_OMARCHY_CHROME: OmarchyChrome = {
  radius: 0,
  borderSize: 1,
  activeBorder: null,
  controlBorder: null,
  focusBorder: null,
  popupBorder: null,
};

export const UNAVAILABLE_OMARCHY_SNAPSHOT: OmarchyThemeSnapshot = {
  available: false,
  themeName: null,
  mode: "dark",
  palette: null,
  chrome: DEFAULT_OMARCHY_CHROME,
};

export const FALLBACK_OMARCHY_PALETTE: OmarchyPalette = {
  background: "#0e0e10",
  darkBackground: "#0a0a0c",
  darkerBackground: "#070708",
  lighterBackground: "#1c1c20",
  foreground: "#e6e6e9",
  darkForeground: "#8e8e98",
  lightForeground: "#f2f2f5",
  brightForeground: "#ffffff",
  accent: "#ffd60a",
  selection: "#3a3a40",
  selectionForeground: "#ffffff",
  muted: "#5c5c66",
  cursor: "#ffffff",
  red: "#f7768e",
  green: "#9ece6a",
  yellow: "#e0af68",
  blue: "#7aa2f7",
  magenta: "#bb9af7",
  cyan: "#7dcfff",
  orange: "#ff9e64",
  brown: "#804f32",
  brightRed: "#f991a5",
  brightGreen: "#b1d888",
  brightYellow: "#e6bf86",
  brightBlue: "#95b5f9",
  brightMagenta: "#c9aef9",
  brightCyan: "#97d9ff",
};

type Rgb = readonly [number, number, number];

export function parseHex(hex: string): Rgb | null {
  const m = /^#?([0-9a-fA-F]{6})$/.exec(hex.trim());
  if (!m) return null;
  const n = Number.parseInt(m[1], 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

function toHex(r: number, g: number, b: number): string {
  const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  const h = (v: number) => clamp(v).toString(16).padStart(2, "0");
  return `#${h(r)}${h(g)}${h(b)}`;
}

export function mixHex(base: string, target: string, ratio: number): string {
  const a = parseHex(base);
  const b = parseHex(target);
  if (!a || !b) return base;
  const t = Math.max(0, Math.min(1, ratio));
  return toHex(
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  );
}

export function hexWithAlpha(hex: string, alpha: number): string {
  const rgb = parseHex(hex);
  if (!rgb) return hex;
  const a = Math.max(0, Math.min(1, alpha));
  return `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${Number(a.toFixed(3))})`;
}

export function relativeLuminance(hex: string): number {
  const rgb = parseHex(hex);
  if (!rgb) return 0;
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
}

export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

export function pickContrastingColor(
  bg: string,
  candidates: readonly string[],
): string {
  let best = candidates[0] ?? "#ffffff";
  let bestRatio = -1;
  for (const c of candidates) {
    if (!parseHex(c)) continue;
    const ratio = contrastRatio(bg, c);
    if (ratio > bestRatio) {
      bestRatio = ratio;
      best = c;
    }
  }
  return best;
}

export function pickReadableMutedForeground(
  bg: string,
  fg: string,
  darkFg: string,
  muted: string,
): string {
  const MIN_CONTRAST = 4.5;
  if (parseHex(darkFg) && contrastRatio(bg, darkFg) >= MIN_CONTRAST) {
    return darkFg;
  }
  if (parseHex(muted) && contrastRatio(bg, muted) >= MIN_CONTRAST) {
    return muted;
  }
  for (const ratio of [0.35, 0.25, 0.15, 0.08, 0]) {
    const candidate = mixHex(fg, bg, ratio);
    if (contrastRatio(bg, candidate) >= MIN_CONTRAST) {
      return candidate;
    }
  }
  return fg;
}

function sameHex(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

export function resolveOmarchyChromeVars(
  snapshot: OmarchyThemeSnapshot,
): Record<string, string> {
  const p = snapshot.palette ?? FALLBACK_OMARCHY_PALETTE;
  const radius = Math.max(0, Math.min(24, Math.round(snapshot.chrome.radius)));
  const borderWidth = Math.max(
    1,
    Math.min(2, Math.round(snapshot.chrome.borderSize || 1)),
  );
  const outline =
    snapshot.chrome.controlBorder ??
    mixHex(p.background, p.foreground, snapshot.mode === "light" ? 0.24 : 0.28);
  const popupBorder =
    snapshot.chrome.popupBorder ?? snapshot.chrome.activeBorder ?? p.accent;
  const focusOutline = snapshot.chrome.focusBorder ?? p.accent;

  return {
    "--window-radius": `${radius}px`,
    "--omarchy-outline": outline,
    "--omarchy-popup-border": popupBorder,
    "--omarchy-popup-border-width": `${borderWidth}px`,
    "--omarchy-focus-outline": focusOutline,
  };
}

export function buildOmarchyTheme(snapshot: OmarchyThemeSnapshot): Theme {
  const p = snapshot.palette ?? FALLBACK_OMARCHY_PALETTE;
  const isLight = snapshot.mode === "light";
  const radius = Math.max(0, Math.min(24, Math.round(snapshot.chrome.radius)));

  const secondarySurface = isLight
    ? mixHex(p.background, p.foreground, 0.07)
    : !sameHex(p.lighterBackground, p.background)
      ? p.lighterBackground
      : mixHex(p.background, p.foreground, 0.08);

  const accentSurface = !sameHex(p.selection, p.background)
    ? p.selection
    : mixHex(p.background, p.foreground, isLight ? 0.12 : 0.1);

  const primaryForeground = pickContrastingColor(p.accent, [
    p.background,
    p.foreground,
    "#000000",
    "#ffffff",
  ]);

  const accentForeground = pickContrastingColor(accentSurface, [
    p.brightForeground,
    p.foreground,
    "#000000",
    "#ffffff",
  ]);

  const mutedForeground = pickReadableMutedForeground(
    p.background,
    p.foreground,
    p.darkForeground,
    p.muted,
  );

  const border = hexWithAlpha(p.foreground, isLight ? 0.14 : 0.12);
  const input =
    snapshot.chrome.controlBorder ??
    hexWithAlpha(p.foreground, isLight ? 0.22 : 0.2);

  const colors: ThemeColors = {
    background: p.background,
    foreground: p.foreground,
    card: p.darkBackground,
    cardForeground: p.foreground,
    popover: p.darkBackground,
    popoverForeground: p.foreground,
    primary: p.accent,
    primaryForeground,
    secondary: secondarySurface,
    secondaryForeground: p.foreground,
    muted: secondarySurface,
    mutedForeground,
    accent: accentSurface,
    accentForeground,
    destructive: p.red,
    border,
    input,
    ring: p.accent,
    sidebar: p.darkBackground,
    sidebarForeground: p.foreground,
    sidebarPrimary: p.accent,
    sidebarPrimaryForeground: primaryForeground,
    sidebarAccent: accentSurface,
    sidebarAccentForeground: accentForeground,
    sidebarBorder: border,
    sidebarRing: p.accent,
    radius: `${radius}px`,
  };

  const terminal: TerminalPalette = {
    background: p.background,
    foreground: p.foreground,
    cursor: p.cursor,
    cursorAccent: p.background,
    selection: hexWithAlpha(p.selection, 0.65),
    ansi: [
      p.ansiBlack ?? p.background,
      p.red,
      p.green,
      p.yellow,
      p.blue,
      p.magenta,
      p.cyan,
      p.ansiWhite ?? p.foreground,
      p.muted,
      p.brightRed,
      p.brightGreen,
      p.brightYellow,
      p.brightBlue,
      p.brightMagenta,
      p.brightCyan,
      p.brightForeground,
    ],
  };

  const description = snapshot.themeName
    ? `Follows Omarchy (${snapshot.themeName})`
    : "Follows your active Omarchy theme";

  return {
    id: OMARCHY_THEME_ID,
    name: "Omarchy",
    description,
    variants: {
      [snapshot.mode]: { colors, terminal },
    },
  };
}

function isValidSnapshot(v: unknown): v is OmarchyThemeSnapshot {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  if (typeof o.available !== "boolean") return false;
  if (o.mode !== "dark" && o.mode !== "light") return false;
  if (o.themeName !== null && typeof o.themeName !== "string") return false;
  if (typeof o.chrome !== "object" || o.chrome === null) return false;
  const c = o.chrome as Record<string, unknown>;
  if (typeof c.radius !== "number" || typeof c.borderSize !== "number") {
    return false;
  }
  return true;
}

// Both sides come from the same Rust serializer, so key order is stable; a
// mismatch would only cost one redundant apply.
export function sameOmarchySnapshot(
  a: OmarchyThemeSnapshot | null,
  b: OmarchyThemeSnapshot | null,
): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

export function readFastOmarchySnapshot(): OmarchyThemeSnapshot | null {
  if (!IS_LINUX || typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(FAST_PATH_OMARCHY_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return isValidSnapshot(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function writeFastOmarchySnapshot(snapshot: OmarchyThemeSnapshot): void {
  if (typeof window === "undefined") return;
  try {
    if (!snapshot.available) {
      window.localStorage.removeItem(FAST_PATH_OMARCHY_KEY);
      return;
    }
    window.localStorage.setItem(
      FAST_PATH_OMARCHY_KEY,
      JSON.stringify(snapshot),
    );
  } catch {
    /* ignore */
  }
}

export async function fetchOmarchySnapshot(): Promise<OmarchyThemeSnapshot> {
  if (!IS_LINUX) return UNAVAILABLE_OMARCHY_SNAPSHOT;
  try {
    return await invoke<OmarchyThemeSnapshot>("omarchy_theme_snapshot");
  } catch {
    return UNAVAILABLE_OMARCHY_SNAPSHOT;
  }
}

let watchQueue: Promise<unknown> = Promise.resolve();

// The start command runs off the UI thread, so an overlapping stop could
// otherwise overtake it and leave the window unsubscribed or leaked.
function enqueueWatchCommand<T>(command: string): Promise<T> {
  const run = watchQueue.then(() => invoke<T>(command));
  watchQueue = run.catch(() => undefined);
  return run;
}

export async function startOmarchyWatch(): Promise<OmarchyThemeSnapshot> {
  if (!IS_LINUX) return UNAVAILABLE_OMARCHY_SNAPSHOT;
  return enqueueWatchCommand("omarchy_theme_watch_start");
}

export async function stopOmarchyWatch(): Promise<void> {
  if (!IS_LINUX) return;
  await enqueueWatchCommand("omarchy_theme_watch_stop").catch(() => undefined);
}

export async function onOmarchyThemeChanged(
  cb: (snapshot: OmarchyThemeSnapshot) => void,
): Promise<UnlistenFn> {
  if (!IS_LINUX) return () => undefined;
  return listen<OmarchyThemeSnapshot>(OMARCHY_CHANGED_EVENT, (e) => {
    cb(e.payload);
  });
}
