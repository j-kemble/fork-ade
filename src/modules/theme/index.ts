// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
export { ThemeProvider, useTheme, type Theme } from "./ThemeProvider";
export {
  resolveTerminalFont,
  type TerminalFont,
} from "./resolveTerminalFont";
export { useThemeFileEditing } from "./useThemeFileEditing";
export { listBuiltinThemes } from "./themes";
export { resolveEditorThemeId } from "./resolveEditorTheme";
export {
  buildOmarchyTheme,
  type OmarchyChrome,
  type OmarchyMode,
  type OmarchyPalette,
  type OmarchyThemeSnapshot,
} from "./omarchy";
export { DEFAULT_THEME_ID, OMARCHY_THEME_ID } from "./types";
