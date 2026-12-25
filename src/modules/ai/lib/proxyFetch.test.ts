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
  MAX_TOTAL_STREAM_QUEUE_BYTES,
  MAX_UNREAD_BYTES,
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

function streamArgs() {
  return invoke.mock.calls
    .filter(([command]) => command === "ai_http_stream")
    .map((call) => call[1]);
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

  it.each(["overflow", "abort"])(
    "cancels a request body stream on %s",
    async (reason) => {
      const abort = new AbortController();
      const cancel = vi.fn();
      let pulls = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (reason === "abort" && pulls++) return;
          controller.enqueue(new Uint8Array(8 * 1024 * 1024));
        },
        cancel,
      });
      const init = {
        method: "POST",
        body,
        duplex: "half",
        signal: abort.signal,
      };
      const pending = proxyFetch("https://example.com", init);
      if (reason === "abort") setTimeout(() => abort.abort(), 5);
      await expect(pending).rejects.toThrow(
        reason === "abort" ? "aborted" : "exceeds 32 MiB",
      );
      expect(cancel).toHaveBeenCalledOnce();
      expect(invoke).not.toHaveBeenCalled();
    },
  );

  it("holds unread data back and fails when too much of it waits", async () => {
    let send = (_frame: ArrayBuffer) => {};
    invoke.mockImplementation(async (command, args) => {
      if (command !== "ai_http_stream") return;
      send = (data) => args.onEvent.onmessage(data);
      send(headers());
    });
    const slow = await proxyFetch("https://example.com");
    const part = new Uint8Array(MAX_UNREAD_BYTES / 4).fill(7);
    for (let i = 0; i < 4; i++) send(frame(2, part));
    send(frame(3));
    expect((await slow.arrayBuffer()).byteLength).toBe(MAX_UNREAD_BYTES);
    expect(invoke).toHaveBeenCalledOnce();

    const stalled = await proxyFetch("https://example.com");
    for (let i = 0; i < 6; i++) send(frame(2, part));
    await expect(stalled.arrayBuffer()).rejects.toThrow("unread data");
    expect(invoke).toHaveBeenLastCalledWith("ai_http_cancel", {
      requestId: expect.any(String),
    });
  });

  describe("unread data across responses", () => {
    const part = new Uint8Array(MAX_UNREAD_BYTES / 4).fill(7);
    const parts = MAX_TOTAL_STREAM_QUEUE_BYTES / part.length;

    async function open(signal?: AbortSignal) {
      let send = (_frame: ArrayBuffer) => {};
      invoke.mockImplementation(async (command, args) => {
        if (command !== "ai_http_stream") return;
        send = (data) => args.onEvent.onmessage(data);
        send(headers());
      });
      const response = await proxyFetch("https://example.com", { signal });
      return { response, send };
    }

    // Fills the shared limit and returns how to empty it again.
    async function fill(signal?: AbortSignal) {
      const streams = [await open(signal), await open(signal)];
      for (let i = 0; i < parts; i++) streams[i % 2].send(frame(2, part));
      return streams;
    }

    async function expectFull() {
      const { response, send } = await open();
      send(frame(2, Uint8Array.of(1)));
      await expect(response.arrayBuffer()).rejects.toThrow("over 32 MiB");
    }

    it("frees the shared limit when responses are read", async () => {
      const streams = await fill();
      await expectFull();
      for (const { response, send } of streams) {
        send(frame(3));
        expect((await response.arrayBuffer()).byteLength).toBe(
          MAX_UNREAD_BYTES,
        );
      }
      for (const { response } of await fill()) await response.body?.cancel();
    });

    it("frees the shared limit on cancel, abort and upstream errors", async () => {
      for (const { response } of await fill()) await response.body?.cancel();

      const abort = new AbortController();
      await fill(abort.signal);
      await expectFull();
      abort.abort();

      for (const { response, send } of await fill()) {
        send(frame(4, encoder.encode("upstream failed")));
        await expect(response.text()).rejects.toThrow("upstream failed");
      }
      for (const { response } of await fill()) await response.body?.cancel();
    });

    it("counts a chunk until the reader takes it, also after the end", async () => {
      const [first, second] = await fill();
      first.send(frame(3));
      await expectFull();
      const reader = first.response.body?.getReader();
      expect((await reader?.read())?.value?.length).toBe(part.length);
      const third = await open();
      third.send(frame(2, part));
      expect((await reader?.read())?.value?.length).toBe(part.length * 3);
      expect(await reader?.read()).toEqual({ done: true, value: undefined });
      await third.response.body?.cancel();
      await second.response.body?.cancel();
    });
  });

  it("delivers each chunk once to a reader that is already waiting", async () => {
    let send = (_frame: ArrayBuffer) => {};
    invoke.mockImplementation(async (_command, args) => {
      send = (data) => args.onEvent.onmessage(data);
      send(headers());
    });
    const response = await proxyFetch("https://example.com");
    const reader = response.body?.getReader();
    for (const value of [1, 2, 3]) {
      const read = reader?.read();
      await new Promise((resolve) => setTimeout(resolve));
      send(frame(2, Uint8Array.of(value)));
      expect([...((await read)?.value ?? [])]).toEqual([value]);
    }
    const last = reader?.read();
    send(frame(3));
    expect((await last)?.done).toBe(true);
  });

  it("keeps the origin and body on nested clones", async () => {
    invoke.mockImplementation(async (_command, args) => {
      const head = {
        status: 200,
        headers: [["x-test", "value"]],
        finalUrl: "https://example.com/next",
        redirected: true,
      };
      args.onEvent.onmessage(frame(1, encoder.encode(JSON.stringify(head))));
      args.onEvent.onmessage(frame(2, encoder.encode("body")));
      args.onEvent.onmessage(frame(3));
    });
    const response = await proxyFetch("https://example.com");
    const clone = response.clone();
    for (const copy of [clone, clone.clone(), response]) {
      expect(copy).toBeInstanceOf(Response);
      expect(copy.url).toBe("https://example.com/next");
      expect(copy.redirected).toBe(true);
      expect(copy.headers.get("x-test")).toBe("value");
      expect(await copy.text()).toBe("body");
    }
    expect(() => response.clone()).toThrow(TypeError);
  });

  it.each([
    { status: 99, headers: [] },
    { status: 1000, headers: [] },
    { status: 200, headers: [["bad name", "value"]] },
    { status: 200, headers: [["x-test", "a\nb"]] },
    { status: 200 },
  ])("rejects once and cancels upstream for the head %j", async (head) => {
    let send = (_frame: ArrayBuffer) => {};
    invoke.mockImplementation(async (command, args) => {
      if (command !== "ai_http_stream") return;
      send = (data) => args.onEvent.onmessage(data);
      send(frame(1, encoder.encode(JSON.stringify(head))));
    });
    await expect(proxyFetch("https://example.com")).rejects.toThrow(
      "Invalid HTTP proxy response",
    );
    send(frame(2, Uint8Array.of(1)));
    expect(invoke.mock.calls.map(([command]) => command)).toEqual([
      "ai_http_stream",
      "ai_http_cancel",
    ]);
  });

  it("forwards the redirect mode and reports where the response came from", async () => {
    invoke.mockImplementation(async (_command, args) =>
      args.onEvent?.onmessage(
        frame(
          1,
          encoder.encode(
            JSON.stringify({
              status: 204,
              statusText: "No Content",
              headers: [["x-name", "\u20ac\u00e9"]],
              finalUrl: "https://example.com/next",
              redirected: true,
            }),
          ),
        ),
      ),
    );
    const response = await proxyFetch("https://example.com");
    expect(response.url).toBe("https://example.com/next");
    expect(response.redirected).toBe(true);
    expect(response.statusText).toBe("No Content");
    expect(response.headers.get("x-name")).toBe("\u00e2\u0082\u00ac\u00c3\u00a9");
    const request = new Request("https://example.com", { redirect: "error" });
    await proxyFetch(request);
    await proxyFetch(request, { redirect: "manual" });
    expect(streamArgs().map((args) => args.redirectMode)).toEqual([
      "follow",
      "error",
      "manual",
    ]);
  });

  it("normalizes only standard method names", async () => {
    invoke.mockImplementation(async (_command, args) =>
      args.onEvent?.onmessage(headers(204)),
    );
    for (const method of ["post", "Patch", "purge"])
      await proxyFetch("https://example.com", { method });
    expect(streamArgs().map((args) => args.method)).toEqual([
      "POST",
      "PATCH",
      "purge",
    ]);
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
