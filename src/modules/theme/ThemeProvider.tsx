// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { IS_LINUX } from "@/lib/platform";
import {
  DEFAULT_THEME_ID,
  loadPreferences,
  onPreferencesChange,
  setTheme as persistTheme,
  setThemeId as persistThemeId,
  type ThemePref,
} from "@/modules/settings/store";
import {
  applyOmarchyChrome,
  applyTheme,
  clearOmarchyChrome,
  clearTheme,
} from "./applyTheme";
import {
  listCustomThemes,
  onCustomThemesChange,
} from "./customThemes";
import {
  buildOmarchyTheme,
  fetchOmarchySnapshot,
  onOmarchyThemeChanged,
  type OmarchyThemeSnapshot,
  readFastOmarchySnapshot,
  sameOmarchySnapshot,
  startOmarchyWatch,
  stopOmarchyWatch,
  writeFastOmarchySnapshot,
} from "./omarchy";
import { SurfaceLayer } from "./SurfaceLayer";
import { getBuiltinTheme, getDefaultTheme, listBuiltinThemes } from "./themes";
import { OMARCHY_THEME_ID, type Theme } from "./types";

export type { Theme };
export type ThemeModePref = ThemePref;

type ThemeProviderProps = {
  children: React.ReactNode;
  defaultMode?: ThemePref;
};

type ThemeProviderState = {
  mode: ThemePref;
  resolvedMode: "dark" | "light";
  themeId: string;
  defaultThemeId: string;
  activeTheme: Theme;
  builtinThemes: Theme[];
  customThemes: Theme[];
  omarchyAvailable: boolean;
  omarchyActive: boolean;
  omarchySnapshot: OmarchyThemeSnapshot | null;
  setMode: (mode: ThemePref) => void;
  setThemeId: (id: string) => void;
  /** Apply a theme transiently without persisting; null reverts to committed. */
  previewThemeId: (id: string | null) => void;
  /** Keep live Omarchy theme updates active while a surface displays its swatch. */
  retainOmarchyWatch: () => () => void;
};

const ThemeProviderContext = createContext<ThemeProviderState | null>(null);

const FAST_PATH_KEY = "runjunction-ui-theme-shadow";
const FAST_PATH_THEME_ID = "runjunction-ui-theme-id-shadow";

function readFastMode(fallback: ThemePref): ThemePref {
  if (typeof window === "undefined") return fallback;
  const v = window.localStorage.getItem(FAST_PATH_KEY);
  return v === "dark" || v === "light" || v === "system" ? v : fallback;
}

function writeFastMode(t: ThemePref): void {
  try { window.localStorage.setItem(FAST_PATH_KEY, t); } catch { /* ignore */ }
}

function readFastThemeId(fallback: string): string {
  if (typeof window === "undefined") return fallback;
  return window.localStorage.getItem(FAST_PATH_THEME_ID) ?? fallback;
}

function writeFastThemeId(id: string): void {
  try { window.localStorage.setItem(FAST_PATH_THEME_ID, id); } catch { /* ignore */ }
}

function resolveTheme(
  id: string,
  custom: Theme[],
  omarchyTheme: Theme | null,
): Theme {
  if (id === OMARCHY_THEME_ID && omarchyTheme) return omarchyTheme;
  return (
    custom.find((t) => t.id === id) ??
    getBuiltinTheme(id) ??
    omarchyTheme ??
    getDefaultTheme()
  );
}

export function ThemeProvider({ children, defaultMode = "system" }: ThemeProviderProps) {
  const [mode, setModeState] = useState<ThemePref>(() => readFastMode(defaultMode));
  const [omarchySnapshot, setOmarchySnapshot] =
    useState<OmarchyThemeSnapshot | null>(() => readFastOmarchySnapshot());
  const [themeId, setThemeIdState] = useState<string>(() => {
    const fastOmarchy = readFastOmarchySnapshot();
    const fallback = fastOmarchy?.available ? OMARCHY_THEME_ID : DEFAULT_THEME_ID;
    return readFastThemeId(fallback);
  });
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [customThemes, setCustomThemes] = useState<Theme[]>([]);
  const [watchRetainers, setWatchRetainers] = useState(0);
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    typeof window === "undefined"
      ? true
      : window.matchMedia("(prefers-color-scheme: dark)").matches,
  );

  const watchGenerationRef = useRef(0);
  const latestSnapshotRef = useRef<OmarchyThemeSnapshot | null>(omarchySnapshot);
  const userChangedModeRef = useRef(false);
  const userChangedThemeIdRef = useRef(false);

  // Snapshots cross IPC as fresh objects; keeping the old reference when the
  // content matches spares every consumer a full theme re-apply.
  const commitSnapshot = useCallback((next: OmarchyThemeSnapshot) => {
    latestSnapshotRef.current = next;
    setOmarchySnapshot((prev) => (sameOmarchySnapshot(prev, next) ? prev : next));
    writeFastOmarchySnapshot(next);
  }, []);

  useEffect(() => {
    let alive = true;
    const bootWatchGen = watchGenerationRef.current;
    void Promise.all([loadPreferences(), fetchOmarchySnapshot()]).then(
      ([p, snapshot]) => {
        if (!alive) return;
        const activeSnapshot =
          watchGenerationRef.current === bootWatchGen
            ? snapshot
            : (latestSnapshotRef.current ?? snapshot);
        if (watchGenerationRef.current === bootWatchGen) {
          commitSnapshot(snapshot);
        }
        const resolvedDefault = activeSnapshot.available
          ? OMARCHY_THEME_ID
          : DEFAULT_THEME_ID;
        const resolvedId =
          p.storedThemeId !== null
            ? p.storedThemeId === OMARCHY_THEME_ID && !activeSnapshot.available
              ? DEFAULT_THEME_ID
              : p.storedThemeId
            : resolvedDefault;
        if (!userChangedModeRef.current) {
          setModeState(p.theme);
          writeFastMode(p.theme);
        }
        if (!userChangedThemeIdRef.current) {
          setThemeIdState(resolvedId);
          writeFastThemeId(resolvedId);
        }
      },
    );
    const unlistenP = onPreferencesChange((key, value) => {
      if (key === "theme" && (value === "system" || value === "light" || value === "dark")) {
        userChangedModeRef.current = true;
        setModeState(value);
        writeFastMode(value);
      } else if (key === "themeId" && typeof value === "string") {
        userChangedThemeIdRef.current = true;
        setThemeIdState(value);
        writeFastThemeId(value);
      }
    });
    return () => {
      alive = false;
      void unlistenP.then((fn) => fn());
    };
  }, [commitSnapshot]);

  useEffect(() => {
    let alive = true;
    void listCustomThemes().then((list) => { if (alive) setCustomThemes(list); });
    const unlisten = onCustomThemesChange(() => {
      void listCustomThemes().then((list) => setCustomThemes(list));
    });
    return () => {
      alive = false;
      void unlisten.then((fn) => fn());
    };
  }, []);

  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  const omarchyAvailable = Boolean(omarchySnapshot?.available);
  const omarchyTheme = useMemo(
    () => (omarchySnapshot?.available ? buildOmarchyTheme(omarchySnapshot) : null),
    [omarchySnapshot],
  );
  const builtinThemes = useMemo(
    () => (omarchyTheme ? [omarchyTheme, ...listBuiltinThemes()] : listBuiltinThemes()),
    [omarchyTheme],
  );
  const defaultThemeId = omarchyAvailable ? OMARCHY_THEME_ID : DEFAULT_THEME_ID;

  const effectiveId = previewId ?? themeId;
  const omarchyActive = Boolean(omarchyTheme && effectiveId === OMARCHY_THEME_ID);

  const shouldWatchOmarchy =
    IS_LINUX &&
    omarchyAvailable &&
    (effectiveId === OMARCHY_THEME_ID || watchRetainers > 0);

  useEffect(() => {
    if (!shouldWatchOmarchy) return;
    let alive = true;
    const startGen = watchGenerationRef.current;
    const unlistenPromise = onOmarchyThemeChanged((next) => {
      if (!alive) return;
      watchGenerationRef.current += 1;
      commitSnapshot(next);
    });
    // Listening first means no change can fall between the snapshot and the
    // first event; an event that beats the reply is newer than it.
    void unlistenPromise
      .then(() => (alive ? startOmarchyWatch() : null))
      .then((latest) => {
        if (alive && latest && watchGenerationRef.current === startGen) {
          watchGenerationRef.current += 1;
          commitSnapshot(latest);
        }
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      void unlistenPromise.then((fn) => fn());
      void stopOmarchyWatch();
    };
  }, [shouldWatchOmarchy, commitSnapshot]);

  const resolvedMode: "dark" | "light" =
    omarchyActive && omarchySnapshot
      ? omarchySnapshot.mode
      : mode === "system"
        ? systemDark
          ? "dark"
          : "light"
        : mode;

  useEffect(() => {
    const root = document.documentElement;
    root.classList.remove("light", "dark");
    root.classList.add(resolvedMode);
  }, [resolvedMode]);

  const activeTheme = useMemo(
    () => resolveTheme(effectiveId, customThemes, omarchyTheme),
    [effectiveId, customThemes, omarchyTheme],
  );

  useEffect(() => {
    if (effectiveId === DEFAULT_THEME_ID) {
      clearTheme();
      return;
    }
    applyTheme(activeTheme, resolvedMode);
    if (omarchyActive && omarchySnapshot) {
      applyOmarchyChrome(omarchySnapshot);
    } else {
      clearOmarchyChrome();
    }
  }, [effectiveId, activeTheme, resolvedMode, omarchyActive, omarchySnapshot]);

  const setMode = useCallback((next: ThemePref) => {
    userChangedModeRef.current = true;
    setModeState(next);
    writeFastMode(next);
    void persistTheme(next);
  }, []);

  const setThemeId = useCallback((id: string) => {
    userChangedThemeIdRef.current = true;
    setPreviewId(null);
    setThemeIdState(id);
    writeFastThemeId(id);
    void persistThemeId(id);
  }, []);

  const previewThemeId = useCallback((id: string | null) => {
    setPreviewId(id);
  }, []);

  const retainOmarchyWatch = useCallback(() => {
    setWatchRetainers((n) => n + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      setWatchRetainers((n) => Math.max(0, n - 1));
    };
  }, []);

  const value = useMemo<ThemeProviderState>(
    () => ({
      mode,
      resolvedMode,
      themeId,
      defaultThemeId,
      activeTheme,
      builtinThemes,
      customThemes,
      omarchyAvailable,
      omarchyActive,
      omarchySnapshot,
      setMode,
      setThemeId,
      previewThemeId,
      retainOmarchyWatch,
    }),
    [
      mode,
      resolvedMode,
      themeId,
      defaultThemeId,
      activeTheme,
      builtinThemes,
      customThemes,
      omarchyAvailable,
      omarchyActive,
      omarchySnapshot,
      setMode,
      setThemeId,
      previewThemeId,
      retainOmarchyWatch,
    ],
  );

  return (
    <ThemeProviderContext.Provider value={value}>
      <SurfaceLayer />
      {children}
    </ThemeProviderContext.Provider>
  );
}

export function useTheme(): ThemeProviderState {
  const ctx = useContext(ThemeProviderContext);
  if (!ctx) throw new Error("useTheme must be used within a <ThemeProvider>");
  return ctx;
}
