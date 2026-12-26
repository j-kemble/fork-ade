// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/platform", () => ({ IS_WINDOWS: true }));

import {
  checkReadable,
  checkReadableCanonical,
  checkWritable,
} from "@/modules/ai/lib/security";

describe("path guards on Windows", () => {
  it.each([
    "repo\\.ssh\\config",
    "/repo\\..\\..\\etc\\passwd",
    "\\etc\\passwd",
  ])("splits %s at its backslashes", (path) => {
    expect(checkReadable(path).ok).toBe(false);
  });

  it("splits relative paths and WSL paths for writes", () => {
    expect(checkWritable("\\Windows\\x.dll").ok).toBe(false);
    expect(checkWritable("/mnt/c\\Windows\\x.dll").ok).toBe(false);
  });

  it("returns the normalized spelling", async () => {
    const resolve = async (path: string) => {
      if (path === "/home/me/repo" || path === "/home/me") return path;
      throw "The system cannot find the path specified. (os error 3)";
    };
    for (const parent of ["..", ".. .", "..:x"])
      expect(
        await checkReadableCanonical(
          `/home/me/repo\\gone\\${parent}\\new.txt`,
          resolve,
        ),
      ).toEqual({ ok: true, canonical: "/home/me/repo/new.txt" });
  });
});
