// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { createProxyFetch, proxyFetch } from "@/modules/ai/lib/proxyFetch";
import type { ProviderKeys } from "@/modules/ai/lib/keyring";
import { raceAbort } from "@/modules/ai/lib/raceAbort";

const GROQ_BASE_URL = "https://api.groq.com/openai/v1";
const STT_TIMEOUT_OPENAI_MS = 120_000;
const STT_TIMEOUT_GROQ_MS = 30_000;
const STT_TIMEOUT_WHISPERCPP_MS = 180_000;
const WAV_SLICE_SAMPLES = 1_000_000;

const openAIFetch = createProxyFetch({
  headerTimeoutMs: STT_TIMEOUT_OPENAI_MS,
});
const loopbackFetch = createProxyFetch({
  allowPrivateNetwork: true,
  loopbackOnly: true,
  headerTimeoutMs: STT_TIMEOUT_WHISPERCPP_MS,
});

function deadline(timeout: number, signal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeout);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

async function transcribeOpenAI(
  blob: Blob,
  apiKey: string,
  signal?: AbortSignal,
): Promise<string> {
  const requestSignal = deadline(STT_TIMEOUT_OPENAI_MS, signal);
  const [{ createOpenAI }, { experimental_transcribe: transcribe }] =
    await raceAbort(
      Promise.all([import("@ai-sdk/openai"), import("ai")]),
      requestSignal,
    );
  const openai = createOpenAI({ apiKey, fetch: openAIFetch });
  const buf = new Uint8Array(
    await raceAbort(blob.arrayBuffer(), requestSignal),
  );
  const { text } = await transcribe({
    model: openai.transcription("whisper-1"),
    audio: buf,
    abortSignal: requestSignal,
  });
  return text;
}

async function sttError(res: Response, signal: AbortSignal): Promise<Error> {
  const body = await res.text().catch(() => "");
  // An abort must not be reported as a failed request.
  signal.throwIfAborted();
  return new Error(
    `STT request failed (${res.status}): ${body || res.statusText}`,
  );
}

async function transcribeViaRest(
  baseURL: string,
  blob: Blob,
  apiKey: string | null,
  model: string,
  signal?: AbortSignal,
): Promise<string> {
  const form = new FormData();
  form.append("file", blob, "audio.webm");
  form.append("model", model);
  form.append("response_format", "text");

  const headers: Record<string, string> = {};
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const requestSignal = deadline(STT_TIMEOUT_GROQ_MS, signal);
  const res = await proxyFetch(`${baseURL}/audio/transcriptions`, {
    method: "POST",
    headers,
    body: form,
    signal: requestSignal,
  });
  if (!res.ok) throw await sttError(res, requestSignal);
  return res.text();
}

async function toWav(blob: Blob, signal: AbortSignal): Promise<Blob> {
  signal.throwIfAborted();
  const ctx = new AudioContext();
  try {
    const encoded = await raceAbort(blob.arrayBuffer(), signal);
    const buf = await raceAbort(ctx.decodeAudioData(encoded), signal);
    const length = buf.length;
    const sampleRate = buf.sampleRate;
    const channel = buf.getChannelData(0);
    const dataLen = length * 2;
    const buffer = new ArrayBuffer(44 + dataLen);
    const view = new DataView(buffer);

    const writeStr = (offset: number, s: string) => {
      for (let i = 0; i < s.length; i++)
        view.setUint8(offset + i, s.charCodeAt(i));
    };

    writeStr(0, "RIFF");
    view.setUint32(4, 36 + dataLen, true);
    writeStr(8, "WAVE");
    writeStr(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, "data");
    view.setUint32(40, dataLen, true);

    let offset = 44;
    for (let i = 0; i < length; i++) {
      if (i && i % WAV_SLICE_SAMPLES === 0) {
        // An abort or timeout can only arrive while the loop is paused.
        await raceAbort(
          new Promise<void>((resolve) => setTimeout(resolve)),
          signal,
        );
        signal.throwIfAborted();
      }
      const s = Math.max(-1, Math.min(1, channel[i]));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      offset += 2;
    }

    return new Blob([buffer], { type: "audio/wav" });
  } finally {
    void Promise.resolve()
      .then(() => ctx.close())
      .catch(() => {});
  }
}

async function transcribeWhisperCpp(
  baseURL: string,
  blob: Blob,
  signal?: AbortSignal,
): Promise<string> {
  const requestSignal = deadline(STT_TIMEOUT_WHISPERCPP_MS, signal);
  const wav = await toWav(blob, requestSignal);
  const form = new FormData();
  form.append("file", wav, "audio.wav");
  form.append("response_format", "text");

  const res = await loopbackFetch(`${baseURL}/inference`, {
    method: "POST",
    body: form,
    signal: requestSignal,
  });
  if (!res.ok) throw await sttError(res, requestSignal);
  return res.text();
}

// Offline provider: never POST recorded audio to a non-loopback host.
function assertLoopbackUrl(baseURL: string): void {
  let url: URL;
  try {
    url = new URL(baseURL);
  } catch {
    throw new Error(`Invalid Whisper.cpp URL: ${baseURL}`);
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const loopback =
    host === "localhost" || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host);
  if (!loopback || (url.protocol !== "http:" && url.protocol !== "https:")) {
    throw new Error(
      "Whisper.cpp must run on a loopback address (localhost or 127.x.x.x) to keep transcription local.",
    );
  }
}

export type SttOptions = {
  groqSttModel?: string;
  whispercppBaseURL?: string;
};

export async function transcribeAudio(
  blob: Blob,
  provider: import("@/modules/ai/config").SttProvider,
  apiKeys: ProviderKeys,
  options: SttOptions = {},
  signal?: AbortSignal,
): Promise<string> {
  switch (provider) {
    case "openai": {
      const key = apiKeys.openai;
      if (!key) throw new Error("OpenAI API key is not configured");
      return transcribeOpenAI(blob, key, signal);
    }
    case "groq": {
      const key = apiKeys.groq;
      if (!key) throw new Error("Groq API key is not configured");
      const model = options.groqSttModel || "whisper-large-v3-turbo";
      return transcribeViaRest(GROQ_BASE_URL, blob, key, model, signal);
    }
    case "whispercpp": {
      const baseURL =
        options.whispercppBaseURL?.replace(/\/+$/, "") ||
        "http://127.0.0.1:8080";
      assertLoopbackUrl(baseURL);
      return transcribeWhisperCpp(baseURL, blob, signal);
    }
  }
}
