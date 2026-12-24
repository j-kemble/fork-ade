// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { usePreferencesStore } from "@/modules/settings/preferences";
import { EDITOR_THEME_AUTO } from "@/modules/settings/store";
import { resolveEditorThemeId, useTheme } from "@/modules/theme";
import type { Extension } from "@codemirror/state";
import { useMemo } from "react";
import { buildOmarchyEditorTheme } from "./cmThemes";
import { EDITOR_THEME_EXT } from "./themes";

/** Resolves the active CodeMirror theme extension, honoring the "auto" pairing. */
export function useEditorThemeExt(): Extension {
  const pref = usePreferencesStore((s) => s.editorTheme);
  const {
    themeId,
    customThemes,
    resolvedMode,
    omarchyActive,
    omarchySnapshot,
  } = useTheme();
  return useMemo(() => {
    if (
      pref === EDITOR_THEME_AUTO &&
      omarchyActive &&
      omarchySnapshot?.palette
    ) {
      return buildOmarchyEditorTheme(
        omarchySnapshot.palette,
        omarchySnapshot.mode,
      );
    }
    const id = resolveEditorThemeId(pref, themeId, customThemes, resolvedMode);
    return EDITOR_THEME_EXT[id] ?? EDITOR_THEME_EXT.atomone;
  }, [
    pref,
    themeId,
    customThemes,
    resolvedMode,
    omarchyActive,
    omarchySnapshot,
  ]);
}
