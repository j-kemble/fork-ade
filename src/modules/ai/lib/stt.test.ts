// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const send = vi.hoisted(() => vi.fn());
vi.mock("@/modules/ai/lib/proxyFetch", () => ({
  proxyFetch: send,
  createProxyFetch: () => send,
}));

import { EMPTY_PROVIDER_KEYS } from "@/modules/ai/lib/keyring";
import { transcribeAudio } from "@/modules/ai/lib/stt";

const keys = { ...EMPTY_PROVIDER_KEYS, openai: "key", groq: "key" };
const close = vi.fn();
let decode: () => Promise<unknown>;

function audio(length: number) {
  return {
    length,
    sampleRate: 16_000,
    getChannelData: () => new Float32Array(length),
  };
}

beforeEach(() => {
  vi.stubGlobal(
    "AudioContext",
    class {
      close = close;
      decodeAudioData = () => decode();
    },
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("aborting a transcription", () => {
  it("stops while the recording is still being read", async () => {
    const blob = new Blob(["x"]);
    vi.spyOn(blob, "arrayBuffer").mockReturnValue(new Promise(() => {}));
    for (const provider of ["openai", "whispercpp"] as const) {
      const abort = new AbortController();
      const pending = transcribeAudio(blob, provider, keys, {}, abort.signal);
      abort.abort();
      await expect(pending).rejects.toHaveProperty("name", "AbortError");
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("stops while audio is decoded and while samples are converted", async () => {
    const blob = new Blob(["x"]);
    for (const work of [() => new Promise(() => {}), async () => audio(3e6)]) {
      decode = work;
      const abort = new AbortController();
      const pending = transcribeAudio(
        blob,
        "whispercpp",
        keys,
        {},
        abort.signal,
      );
      setTimeout(() => abort.abort());
      await expect(pending).rejects.toHaveProperty("name", "AbortError");
    }
    expect(send).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(2);
  });

  it.each(["groq", "whispercpp"] as const)(
    "keeps an abort during a %s error body and reports other failures",
    async (provider) => {
      decode = async () => audio(1);
      const abort = new AbortController();
      const reply = (text: () => Promise<string>) =>
        ({ ok: false, status: 500, statusText: "Broken", text }) as Response;
      send.mockResolvedValueOnce(
        reply(async () => {
          throw new Error("connection lost");
        }),
      );
      const run = () =>
        transcribeAudio(new Blob(["x"]), provider, keys, {}, abort.signal);
      await expect(run()).rejects.toThrow("STT request failed (500): Broken");

      send.mockResolvedValueOnce(
        reply(async () => {
          abort.abort();
          throw abort.signal.reason;
        }),
      );
      await expect(run()).rejects.toHaveProperty("name", "AbortError");
    },
  );

  it("ignores AudioContext close rejections", async () => {
    close.mockRejectedValueOnce(new Error("close failed"));
    decode = async () => audio(1);
    send.mockReset();
    send.mockResolvedValueOnce(new Response("ok", { status: 200 }));
    await expect(
      transcribeAudio(new Blob(["x"]), "whispercpp", keys, {}),
    ).resolves.toBe("ok");
  });

  it("ignores an AudioContext that throws while closing", async () => {
    const closeError = () => {
      throw new Error("close threw");
    };
    close.mockImplementationOnce(closeError);
    decode = async () => audio(1);
    send.mockReset();
    send.mockResolvedValueOnce(new Response("ok", { status: 200 }));
    await expect(
      transcribeAudio(new Blob(["x"]), "whispercpp", keys, {}),
    ).resolves.toBe("ok");
    const form = send.mock.calls[0][1].body as FormData;
    const wav = form.get("file") as File;
    expect([wav.name, wav.type]).toEqual(["audio.wav", "audio/wav"]);
    expect(wav.size).toBe(46);
    expect(close).toHaveBeenCalledOnce();

    send.mockClear();
    close.mockClear();
    close.mockImplementationOnce(closeError);
    decode = () => new Promise(() => {});
    const abort = new AbortController();
    const pending = transcribeAudio(
      new Blob(["x"]),
      "whispercpp",
      keys,
      {},
      abort.signal,
    );
    setTimeout(() => abort.abort());
    await expect(pending).rejects.toHaveProperty("name", "AbortError");
    expect(close).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
  });
});
