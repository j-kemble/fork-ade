// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { Channel, invoke } from "@tauri-apps/api/core";

type ResponseHead = { status: number; headers: [string, string][] };
const decoder = new TextDecoder();

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

export function decodeBufferedResponse(buffer: ArrayBuffer): Response {
  if (buffer.byteLength < 4) throw new Error("Invalid HTTP proxy response");
  const size = new DataView(buffer).getUint32(0);
  if (size > buffer.byteLength - 4)
    throw new Error("Invalid HTTP proxy headers");
  const { status, headers } = JSON.parse(
    decoder.decode(new Uint8Array(buffer, 4, size)),
  ) as ResponseHead;
  const body = isNullStatus(status) ? null : new Uint8Array(buffer, 4 + size);
  return new Response(body, { status, headers });
}

function isNullStatus(status: number): boolean {
  return status === 204 || status === 205 || status === 304;
}

export function createProxyFetch(
  options: {
    allowPrivateNetwork?: boolean;
    loopbackOnly?: boolean;
    headerTimeoutMs?: number;
  } = {},
): typeof fetch {
  return async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const url = request?.url ?? String(input);
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers ?? request?.headers);
    const signal = init?.signal !== undefined ? init.signal : request?.signal;
    signal?.throwIfAborted();
    const body = init?.body ?? request?.body;
    let bodyText: string | undefined;
    let bodyBase64: string | undefined;
    if (body != null) {
      if (method === "GET" || method === "HEAD")
        throw new TypeError(`${method} cannot have a body`);
      const response = new Response(body);
      const contentType = response.headers.get("content-type");
      if (contentType && !headers.has("content-type"))
        headers.set("content-type", contentType);
      if (typeof body === "string") bodyText = body;
      else
        bodyBase64 = encodeBase64(new Uint8Array(await response.arrayBuffer()));
    }
    signal?.throwIfAborted();
    const requestId = crypto.randomUUID();

    return new Promise<Response>((resolve, reject) => {
      let settled = false;
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
      let receivedHeaders = false;
      const channel = new Channel<ArrayBuffer>();
      const cleanup = () => {
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        channel.onmessage = () => {};
      };
      const cancelUpstream = () => {
        void invoke("ai_http_cancel", { requestId }).catch(() => {});
      };
      const fail = (error: unknown) => {
        if (settled) return;
        cleanup();
        const reason =
          error instanceof Error ? error : new Error(String(error));
        if (controller) controller.error(reason);
        else reject(reason);
      };
      const onAbort = () => {
        fail(
          signal?.reason ?? new DOMException("Request aborted", "AbortError"),
        );
        cancelUpstream();
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      channel.onmessage = (frame) => {
        if (settled) return;
        try {
          const bytes = new Uint8Array(frame);
          const data = bytes.subarray(1);
          switch (bytes[0]) {
            case 1: {
              if (receivedHeaders)
                throw new Error("Duplicate HTTP proxy headers");
              receivedHeaders = true;
              const { status, headers } = JSON.parse(
                decoder.decode(data),
              ) as ResponseHead;
              if (isNullStatus(status) || method === "HEAD") {
                const response = new Response(null, { status, headers });
                cleanup();
                resolve(response);
                return;
              }
              const body = new ReadableStream<Uint8Array>({
                start(streamController) {
                  controller = streamController;
                },
                cancel() {
                  cleanup();
                  cancelUpstream();
                },
              });
              resolve(new Response(body, { status, headers }));
              break;
            }
            case 2:
              if (!controller)
                throw new Error("HTTP proxy sent data before headers");
              controller.enqueue(data);
              break;
            case 3:
              if (!controller)
                throw new Error("HTTP proxy ended before headers");
              cleanup();
              controller.close();
              break;
            case 4:
              fail(new Error(decoder.decode(data)));
              break;
            default:
              throw new Error("Invalid HTTP proxy frame");
          }
        } catch (error) {
          fail(error);
          reject(error);
          cancelUpstream();
        }
      };

      void invoke("ai_http_stream", {
        url,
        method,
        headers: Object.fromEntries(headers),
        bodyText,
        bodyBase64,
        allowPrivateNetwork: options.allowPrivateNetwork === true,
        loopbackOnly: options.loopbackOnly === true,
        headerTimeoutMs: options.headerTimeoutMs,
        requestId,
        onEvent: channel,
      }).catch(fail);
    });
  };
}

export const proxyFetch = createProxyFetch();
export const localProxyFetch = createProxyFetch({
  allowPrivateNetwork: true,
  headerTimeoutMs: 180_000,
});
