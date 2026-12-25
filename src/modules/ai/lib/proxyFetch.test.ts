// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({
  invoke,
  Channel: class {
    onmessage = (_frame: ArrayBuffer) => {};
  },
}));

import {
  createProxyFetch,
  decodeBufferedResponse,
  localProxyFetch,
  MAX_REQUEST_BODY_BYTES,
  proxyFetch,
} from "@/modules/ai/lib/proxyFetch";

const encoder = new TextEncoder();
function frame(tag: number, body = new Uint8Array()): ArrayBuffer {
  const out = new Uint8Array(1 + body.length);
  out[0] = tag;
  out.set(body, 1);
  return out.buffer;
}

function headers(status = 200) {
  return frame(
    1,
    encoder.encode(JSON.stringify({ status, headers: [["x-test", "value"]] })),
  );
}

beforeEach(() => {
  invoke.mockReset();
});

describe("proxy fetch", () => {
  it("forwards distinct header deadlines for local models and transcription", async () => {
    invoke.mockImplementation(async (_command, args) =>
      args.onEvent.onmessage(headers(204)),
    );
    await localProxyFetch("http://127.0.0.1:11434");
    await createProxyFetch({ headerTimeoutMs: 120_000 })("https://example.com");
    await proxyFetch("https://example.com");
    expect(
      invoke.mock.calls
        .filter(([command]) => command === "ai_http_stream")
        .map((call) => [call[1].allowPrivateNetwork, call[1].headerTimeoutMs]),
    ).toEqual([
      [true, 180_000],
      [false, 120_000],
      [false, undefined],
    ]);
  });

  it("passes Request settings through and streams split UTF-8 without decoding chunks", async () => {
    invoke.mockImplementation(async (_command, args) => {
      expect(args).toMatchObject({
        url: "https://example.com/",
        method: "POST",
        headers: { "x-original": "yes" },
      });
      expect(atob(args.bodyBase64)).toBe("payload");
      args.onEvent.onmessage(headers());
      args.onEvent.onmessage(frame(2, Uint8Array.of(0xf0, 0x9f)));
      args.onEvent.onmessage(frame(2, Uint8Array.of(0x92, 0xa1)));
      args.onEvent.onmessage(frame(3));
    });
    const res = await proxyFetch(
      new Request("https://example.com/", {
        method: "POST",
        body: "payload",
        headers: { "x-original": "yes" },
      }),
    );
    expect(res.headers.get("x-test")).toBe("value");
    expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([
      0xf0, 0x9f, 0x92, 0xa1,
    ]);
  });

  it("preserves binary multipart content and its boundary", async () => {
    const data = new FormData();
    data.append("file", new Blob([Uint8Array.of(0, 255, 128)]), "audio.wav");
    invoke.mockImplementation(async (_command, args) => {
      const contentType = args.headers["content-type"];
      expect(contentType).toMatch(/^multipart\/form-data; boundary=/);
      const bytes = Uint8Array.from(atob(args.bodyBase64), (character) =>
        character.charCodeAt(0),
      );
      const received = await new Response(bytes, {
        headers: { "content-type": contentType },
      }).formData();
      const file = received.get("file");
      expect(file).toBeInstanceOf(Blob);
      if (file instanceof Blob)
        expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([
          0, 255, 128,
        ]);
      args.onEvent.onmessage(headers(204));
    });
    const res = await proxyFetch("https://example.com", {
      method: "POST",
      body: data,
    });
    expect(res.body).toBeNull();
  });

  it("cancels upstream on abort and unregisters the abort listener", async () => {
    const abort = new AbortController();
    const remove = vi.spyOn(abort.signal, "removeEventListener");
    invoke.mockImplementation(async (command, args) => {
      if (command === "ai_http_stream") args.onEvent.onmessage(headers());
    });
    const response = await proxyFetch("https://example.com", {
      signal: abort.signal,
    });
    const requestId = invoke.mock.calls[0][1].requestId;
    abort.abort();
    await expect(response.text()).rejects.toHaveProperty("name", "AbortError");
    expect(invoke).toHaveBeenCalledWith("ai_http_cancel", { requestId });
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
  });

  it.each([204, 205, 304])(
    "cancels upstream and releases abort listeners for null-body status %s",
    async (status) => {
      const abort = new AbortController();
      const remove = vi.spyOn(abort.signal, "removeEventListener");
      invoke.mockImplementation(async (command, args) => {
        if (command === "ai_http_stream")
          args.onEvent.onmessage(headers(status));
      });
      expect(
        (await proxyFetch("https://example.com", { signal: abort.signal }))
          .body,
      ).toBeNull();
      expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
      abort.abort();
      expect(invoke.mock.calls.slice(1)).toEqual([
        ["ai_http_cancel", { requestId: invoke.mock.calls[0][1].requestId }],
      ]);
    },
  );

  it("cancels upstream for a HEAD response", async () => {
    invoke.mockImplementation(async (command, args) => {
      if (command === "ai_http_stream") args.onEvent.onmessage(headers());
    });
    const response = await proxyFetch("https://example.com", {
      method: "HEAD",
    });
    expect(response.body).toBeNull();
    expect(invoke.mock.calls.map(([command]) => command)).toEqual([
      "ai_http_stream",
      "ai_http_cancel",
    ]);
  });

  it("lets an explicit null body replace the Request body", async () => {
    invoke.mockImplementation(async (command, args) => {
      if (command === "ai_http_stream") args.onEvent.onmessage(headers(204));
    });
    const request = new Request("https://example.com/", {
      method: "POST",
      body: "payload",
    });
    await proxyFetch(request, { body: null });
    const { bodyText, bodyBase64 } = invoke.mock.calls[0][1];
    expect([bodyText, bodyBase64]).toEqual([undefined, undefined]);
  });

  it("refuses oversized text and binary bodies before the IPC call", async () => {
    for (const body of [
      "a".repeat(MAX_REQUEST_BODY_BYTES + 1),
      "\u20ac".repeat(MAX_REQUEST_BODY_BYTES / 3 + 1),
      new Uint8Array(MAX_REQUEST_BODY_BYTES + 1),
    ])
      await expect(
        proxyFetch("https://example.com", { method: "POST", body }),
      ).rejects.toThrow("exceeds 32 MiB");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("aborts while a request body stream is stalled", async () => {
    const abort = new AbortController();
    const init = {
      method: "POST",
      body: new ReadableStream<Uint8Array>(),
      duplex: "half",
      signal: abort.signal,
    };
    const pending = proxyFetch("https://example.com", init);
    abort.abort();
    await expect(pending).rejects.toHaveProperty("name", "AbortError");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("cancels upstream when a consumer cancels reading", async () => {
    invoke.mockImplementation(async (command, args) => {
      if (command === "ai_http_stream") args.onEvent.onmessage(headers());
    });
    const response = await proxyFetch("https://example.com");
    await response.body?.cancel();
    expect(invoke).toHaveBeenCalledWith("ai_http_cancel", {
      requestId: expect.any(String),
    });
  });

  it("decodes buffered binary frames and retains duplicate headers", async () => {
    const json = encoder.encode(
      JSON.stringify({
        status: 200,
        headers: [
          ["set-cookie", "a=1"],
          ["set-cookie", "b=2"],
        ],
      }),
    );
    const buffer = new ArrayBuffer(4 + json.length + 3);
    new DataView(buffer).setUint32(0, json.length);
    new Uint8Array(buffer).set(json, 4);
    new Uint8Array(buffer).set([255, 0, 128], 4 + json.length);
    const response = decodeBufferedResponse(buffer);
    expect(response.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([
      255, 0, 128,
    ]);
  });
});
