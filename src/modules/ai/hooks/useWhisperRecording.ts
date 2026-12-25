// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useChatStore } from "@/modules/ai/store/chatStore";
import { usePreferencesStore } from "@/modules/settings/preferences";
import { transcribeAudio } from "@/modules/ai/lib/stt";
import type { SttProvider } from "@/modules/ai/config";

const MIME_CANDIDATES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/ogg;codecs=opus",
  "audio/mp4",
];

function pickMime(): string | undefined {
  if (typeof MediaRecorder === "undefined") return undefined;
  for (const m of MIME_CANDIDATES) {
    if (MediaRecorder.isTypeSupported(m)) return m;
  }
  return undefined;
}

function providerNeedsKey(provider: SttProvider): boolean {
  return provider !== "whispercpp";
}

function getApiKeyForStt(
  apiKeys: import("@/modules/ai/lib/keyring").ProviderKeys,
  provider: SttProvider,
): string | null {
  if (provider === "openai") return apiKeys.openai;
  if (provider === "groq") return apiKeys.groq;
  return null;
}

type State = "idle" | "recording" | "transcribing";

export function useWhisperRecording({
  onResult,
}: {
  onResult: (text: string) => void;
}) {
  const apiKeys = useChatStore((s) => s.apiKeys);
  const sttProvider = usePreferencesStore((s) => s.sttProvider);
  const groqSttModel = usePreferencesStore((s) => s.groqSttModel);
  const whispercppBaseURL = usePreferencesStore((s) => s.whispercppBaseURL);
  const [state, setState] = useState<State>("idle");
  const recRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const mounted = useRef(false);
  const starting = useRef(false);
  const transcription = useRef<AbortController | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

  const needsKey = providerNeedsKey(sttProvider);
  const providerKey = needsKey ? getApiKeyForStt(apiKeys, sttProvider) : null;
  const hasKey = needsKey ? !!providerKey : true;

  const supported =
    typeof navigator !== "undefined" &&
    !!navigator.mediaDevices?.getUserMedia &&
    typeof MediaRecorder !== "undefined";

  const teardownStream = useCallback(() => {
    streamRef.current?.getTracks().forEach((track) => { track.stop(); });
    streamRef.current = null;
  }, []);

  const stop = useCallback(() => {
    const rec = recRef.current;
    if (rec && rec.state !== "inactive") rec.stop();
  }, []);

  const start = useCallback(async () => {
    if (!supported || !hasKey || state !== "idle" || starting.current) return;
    starting.current = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!mounted.current) {
        stream.getTracks().forEach((track) => { track.stop(); });
        return;
      }
      streamRef.current = stream;
      const mimeType = pickMime();
      const rec = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      chunksRef.current = [];
      rec.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data);
      };
      rec.onstop = async () => {
        if (!mounted.current) return;
        recRef.current = null;
        const blob = new Blob(chunksRef.current, {
          type: rec.mimeType || "audio/webm",
        });
        chunksRef.current = [];
        teardownStream();
        if (blob.size === 0) {
          setState("idle");
          return;
        }
        setState("transcribing");
        const controller = new AbortController();
        transcription.current = controller;
        try {
          const text = await transcribeAudio(blob, sttProvider, apiKeys, { groqSttModel, whispercppBaseURL }, controller.signal);
          if (mounted.current && !controller.signal.aborted && text.trim()) onResult(text.trim());
        } catch (e) {
          if (!mounted.current || controller.signal.aborted) return;
          console.error("stt.transcribe", e);
          toast.error(e instanceof Error ? e.message : "Transcription failed");
        } finally {
          if (transcription.current === controller) transcription.current = null;
          if (mounted.current && !controller.signal.aborted) setState("idle");
        }
      };
      recRef.current = rec;
      rec.start();
      setState("recording");
    } catch (e) {
      if (!mounted.current) return;
      console.error("stt.getUserMedia", e);
      toast.error("Microphone access failed");
      teardownStream();
      setState("idle");
    } finally {
      starting.current = false;
    }
  }, [apiKeys, sttProvider, groqSttModel, whispercppBaseURL, onResult, state, supported, hasKey, teardownStream]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      transcription.current?.abort();
      const recorder = recRef.current;
      recRef.current = null;
      if (recorder) {
        recorder.onstop = null;
        recorder.ondataavailable = null;
        if (recorder.state !== "inactive") recorder.stop();
      }
      chunksRef.current = [];
      teardownStream();
    };
  }, [teardownStream]);

  return {
    state,
    recording: state === "recording",
    transcribing: state === "transcribing",
    start,
    stop,
    supported,
    hasKey,
    sttProvider,
  };
}
