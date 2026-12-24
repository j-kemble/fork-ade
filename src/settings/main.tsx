// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import "../styles/globals.css";

import { USE_CUSTOM_WINDOW_CONTROLS } from "@/lib/platform";
import { ThemeProvider } from "@/modules/theme";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { flushSync } from "react-dom";
import ReactDOM from "react-dom/client";
import { SettingsApp } from "./SettingsApp";

if (USE_CUSTOM_WINDOW_CONTROLS) {
  document.documentElement.dataset.chrome = "borderless";
}

const root = ReactDOM.createRoot(
  document.getElementById("settings-root") as HTMLElement,
);
flushSync(() =>
  root.render(
    <ThemeProvider>
      <SettingsApp />
    </ThemeProvider>,
  ),
);

const showWindow = () => {
  getCurrentWindow()
    .show()
    .catch((e) => console.error("settings show failed:", e));
};
// The synchronous commit above means there is content to show right away.
showWindow();
// Safety net: if the first show somehow fails to take effect, force again.
setTimeout(showWindow, 500);
