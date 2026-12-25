// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { describe, expect, it, vi } from "vitest";
import {
  hasProviderKey,
  isCompletionPathSafe,
  type AutocompletePrefs,
} from "@/modules/editor/lib/autocomplete/inlineExtension";

const prefs: AutocompletePrefs = {
  enabled: true,
  trigger: "auto",
  provider: "lmstudio",
  modelId: "coding-model",
  apiKey: null,
  lmstudioBaseURL: "http://localhost:1234",
};

describe("autocomplete guards", () => {
  it("accepts configured local providers without keys and rejects empty endpoints", () => {
    expect(
      hasProviderKey({
        ...prefs,
        provider: "mlx",
        mlxBaseURL: "http://localhost:8080",
      }),
    ).toBe(true);
    expect(
      hasProviderKey({
        ...prefs,
        provider: "ollama",
        ollamaBaseURL: "http://localhost:11434",
      }),
    ).toBe(true);
    expect(
      hasProviderKey({
        ...prefs,
        provider: "openai-compatible",
        openaiCompatibleBaseURL: " ",
      }),
    ).toBe(false);
  });

  it("refuses sensitive paths and symlink destinations before requesting completion", async () => {
    const canonicalize = vi.fn(async () => "/home/user/.ssh/config");
    await expect(
      isCompletionPathSafe("/repo/.env", canonicalize),
    ).resolves.toBe(false);
    expect(canonicalize).not.toHaveBeenCalled();
    await expect(
      isCompletionPathSafe("/repo/link", canonicalize),
    ).resolves.toBe(false);
    await expect(
      isCompletionPathSafe("/repo/main.rs", async () => "/repo/main.rs"),
    ).resolves.toBe(true);
  });
});
