// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import type { LanguageModel } from "ai";

export const modelCache = new Map<string, LanguageModel>();
export const MODEL_CACHE_CAP = 16;
let generation = 0;

export function cacheGeneration(): number {
  return generation;
}

export function clearModelCache(): void {
  generation++;
  modelCache.clear();
}

export async function secretFingerprint(
  secret: string,
): Promise<string | null> {
  if (!secret) return "";
  if (!globalThis.crypto?.subtle) return null;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(secret),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}
