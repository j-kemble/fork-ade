// What a package manager cannot report: code and assets copied into this
// repository, and copyright lines for packages that ship no license file.

export const vendored = [
  {
    name: "shadcn/ui",
    used: "UI primitives in src/components/ui/",
    source: "https://github.com/shadcn-ui/ui",
    license: "MIT",
    copyright: ["Copyright (c) 2023 shadcn"],
  },
  {
    name: "AI Elements",
    used: "Chat components in src/components/ai-elements/, some changed after generation",
    source: "https://github.com/vercel/ai-elements",
    license: "Apache-2.0",
    copyright: ["Copyright 2023 Vercel, Inc."],
  },
  {
    name: "Catppuccin Icons for VS Code",
    used: "File explorer icons and the name associations in src/modules/explorer/lib/fileIcons.ts and folderIcons.ts",
    source: "https://github.com/catppuccin/vscode-icons",
    license: "MIT",
    copyright: [
      "Copyright (c) 2023 Catppuccin",
      "Copyright (c) 2023 thang-nm",
    ],
  },
  {
    name: "Pi logo",
    used: "Agent mark in src/modules/agents/lib/agentIcon.tsx",
    source: "https://github.com/earendil-works/pi-website",
    license: "MIT",
    copyright: ["Copyright (c) 2026 Earendil Inc. and contributors"],
  },
  {
    name: "tweakcn",
    used: "Colors of the Caffeine theme",
    source: "https://github.com/jnsahaj/tweakcn",
    license: "Apache-2.0",
    copyright: [],
  },
  {
    name: "Catppuccin",
    used: "Catppuccin theme and editor colors",
    source: "https://github.com/catppuccin/catppuccin",
    license: "MIT",
    copyright: ["Copyright (c) 2021 Catppuccin"],
  },
  {
    name: "Dracula",
    used: "Dracula theme and editor colors",
    source: "https://github.com/dracula/dracula-theme",
    license: "MIT",
    copyright: ["Copyright (c) 2023 Dracula Theme"],
  },
  {
    name: "Everforest",
    used: "Everforest theme and editor colors",
    source: "https://github.com/sainnhe/everforest",
    license: "MIT",
    copyright: ["Copyright (c) 2019 sainnhe"],
  },
  {
    name: "Gruvbox",
    used: "Gruvbox theme colors (its README states MIT/X11 and gives no copyright line)",
    source: "https://github.com/morhetz/gruvbox",
    license: "MIT",
    copyright: [],
  },
  {
    name: "Kanagawa",
    used: "Kanagawa theme and editor colors",
    source: "https://github.com/rebelot/kanagawa.nvim",
    license: "MIT",
    copyright: ["Copyright (c) 2021 Tommaso Laurenzi"],
  },
  {
    name: "Nord",
    used: "Nord theme colors",
    source: "https://github.com/nordtheme/nord",
    license: "MIT",
    copyright: [
      "Copyright (c) 2016-present Sven Greb <development@svengreb.de> (https://www.svengreb.de)",
    ],
  },
  {
    name: "Rose Pine",
    used: "Rose Pine theme and editor colors",
    source: "https://github.com/rose-pine/rose-pine-theme",
    license: "MIT",
    copyright: ["Copyright (c) 2023 Rosé Pine"],
  },
  {
    name: "Solarized",
    used: "Solarized theme and editor colors",
    source: "https://github.com/altercation/solarized",
    license: "MIT",
    copyright: ["Copyright (c) 2011 Ethan Schoonover"],
  },
  {
    name: "Tokyo Night",
    used: "Tokyo Night theme colors",
    source: "https://github.com/enkia/tokyo-night-vscode-theme",
    license: "MIT",
    copyright: ["Copyright (c) 2018-present Enkia"],
  },
];

// Keyed by package name, or by a prefix ending in "*".
export const copyrightOverrides = {
  "@hugeicons/core-free-icons": ["Copyright (c) 2025 Hugeicons"],
  "@iconify-json/catppuccin": [
    "Copyright (c) 2023 Catppuccin",
    "Copyright (c) 2023 thang-nm",
  ],
  "@radix-ui/*": ["Copyright (c) 2022 WorkOS"],
  "@tauri-apps/*": [
    "Copyright 2019-2022, The Tauri Programme in the Commons Conservancy",
  ],
  "@uiw/*": ["Copyright (c) 2021 uiw"],
  "@xterm/addon-serialize": [
    "Copyright (c) 2017-2019, The xterm.js authors (https://github.com/xtermjs/xterm.js)",
    "Copyright (c) 2014-2016, SourceLair Private Company (https://www.sourcelair.com)",
    "Copyright (c) 2012-2013, Christopher Jeffrey (https://github.com/chjj/)",
  ],
  "react-remove-scroll-bar": [
    "Copyright (c) 2025 Anton Korzunov <thekashey@gmail.com>",
  ],
  "alloc-stdlib": ["Copyright (c) 2016 Dropbox, Inc."],
  block2: ["Copyright 2026 Mads Marquart"],
  objc2: ["Copyright 2026 Mads Marquart"],
  "objc2-*": ["Copyright 2026 Mads Marquart"],
  dispatch2: ["Copyright 2026 Mads Marquart"],
  dlopen2: [
    "Copyright (c) 2017 Szymon Wieloch",
    "Copyright (C) 2019 Ahmed Masud <ahmed.masud@saf.ai>",
    "Copyright (C) 2022 OpenByte <development.openbyte@gmail.com>",
  ],
  phf: ["Copyright (c) 2014-2022 Steven Fackler, Yuki Okushi"],
  phf_shared: ["Copyright (c) 2014-2022 Steven Fackler, Yuki Okushi"],
  "webview2-com": ["Copyright (c) 2021 Bill Avery"],
  "webview2-com-sys": ["Copyright (c) 2021 Bill Avery"],
};

// Packages that ship no license file, mapped to a sibling from the same
// repository whose non-standard text also covers them.
export const sharedTexts = { "alloc-stdlib": "alloc-no-stdlib" };

// Build tools whose own CSS or runtime helpers end up in the frontend bundle,
// which `pnpm licenses --prod` does not list.
export const bundledBuildTools = [
  "tailwindcss",
  "tw-animate-css",
  "shadcn",
  "vite",
  "vite/rolldown",
];

export const webview2Loader = `Copyright (C) Microsoft Corporation. All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are
met:

   * Redistributions of source code must retain the above copyright
notice, this list of conditions and the following disclaimer.
   * Redistributions in binary form must reproduce the above
copyright notice, this list of conditions and the following disclaimer
in the documentation and/or other materials provided with the
distribution.
   * The name of Microsoft Corporation, or the names of its contributors
may not be used to endorse or promote products derived from this
software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.`;
