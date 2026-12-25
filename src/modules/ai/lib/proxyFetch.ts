// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
/// <reference lib="es2021.weakref" />
import { Channel, invoke } from "@tauri-apps/api/core";
import { raceAbort } from "@/modules/ai/lib/raceAbort";

type ResponseHead = {
  status: number;
  statusText?: string;
  headers: [string, string][];
  finalUrl?: string;
  redirected?: boolean;
};
const decoder = new TextDecoder();
const encoder = new TextEncoder();
// Matches REQUEST_BODY_CAP in net.rs.
export const MAX_REQUEST_BODY_BYTES = 32 * 1024 * 1024;
// Response bytes that may wait for a slow reader, per response and in total.
export const MAX_UNREAD_BYTES = 16 * 1024 * 1024;
export const MAX_TOTAL_STREAM_QUEUE_BYTES = 32 * 1024 * 1024;

let totalUnreadBytes = 0;

/** Counts the unread bytes of one response towards both limits. */
class UnreadBytes {
  private held = 0;

  add(size: number): void {
    if (this.held + size > MAX_UNREAD_BYTES)
      throw new Error("HTTP response has over 16 MiB of unread data");
    if (totalUnreadBytes + size > MAX_TOTAL_STREAM_QUEUE_BYTES)
      throw new Error("HTTP responses have over 32 MiB of unread data");
    this.held += size;
    totalUnreadBytes += size;
  }

  release(size = this.held): void {
    this.held -= size;
    totalUnreadBytes -= size;
  }
}

// A caller may drop a response without reading or cancelling its body.
const abandonedBodies = new FinalizationRegistry<UnreadBytes>((unread) =>
  unread.release(),
);

function checkBodySize(size: number): void {
  if (size > MAX_REQUEST_BODY_BYTES)
    throw new Error("HTTP request body exceeds 32 MiB");
}

function textSize(text: string): number {
  // UTF-8 needs at most three bytes per UTF-16 unit, so most strings can
  // skip the exact count.
  return text.length * 3 > MAX_REQUEST_BODY_BYTES
    ? Math.max(text.length, new Blob([text]).size)
    : text.length;
}

function concat(chunks: Uint8Array[], size: number): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

async function readBody(
  stream: ReadableStream<Uint8Array> | null,
  signal: AbortSignal | null | undefined,
): Promise<Uint8Array> {
  if (!stream) return new Uint8Array();
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await raceAbort(reader.read(), signal);
      if (done) return concat(chunks, size);
      if (!(value instanceof Uint8Array))
        throw new TypeError("Request body stream must yield bytes");
      size += value.length;
      checkBodySize(size);
      chunks.push(value);
    }
  } catch (error) {
    void reader.cancel(error).catch(() => {});
    throw error;
  }
}

// Fetch leaves other methods as they are.
function normalizeMethod(method: string): string {
  return /^(?:delete|get|head|options|patch|post|put)$/i.test(method)
    ? method.toUpperCase()
    : method;
}

function buildResponse(head: ResponseHead, body: BodyInit | null): Response {
  let response: Response;
  try {
    response = new Response(body, {
      status: head.status,
      statusText: head.statusText,
      // Rust decodes UTF-8 header values, but Headers only accepts bytes.
      headers: head.headers.map(([name, value]): [string, string] => [
        name,
        /[^\0-\u00ff]/.test(value)
          ? Array.from(encoder.encode(value), (byte) =>
              String.fromCharCode(byte),
            ).join("")
          : value,
      ]),
    });
  } catch (error) {
    throw new Error(`Invalid HTTP proxy response: ${String(error)}`);
  }
  return withOrigin(response, head.finalUrl ?? "", head.redirected === true);
}

// The constructor cannot set these, and a native clone would lose them.
function withOrigin(
  response: Response,
  url: string,
  redirected: boolean,
): Response {
  return Object.defineProperties(response, {
    url: { value: url },
    redirected: { value: redirected },
    clone: {
      value: () =>
        withOrigin(Response.prototype.clone.call(response), url, redirected),
    },
  });
}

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
  const head = JSON.parse(
    decoder.decode(new Uint8Array(buffer, 4, size)),
  ) as ResponseHead;
  return buildResponse(
    head,
    isNullStatus(head.status) ? null : new Uint8Array(buffer, 4 + size),
  );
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
    const method = normalizeMethod(init?.method ?? request?.method ?? "GET");
    const headers = new Headers(init?.headers ?? request?.headers);
    const signal = init?.signal !== undefined ? init.signal : request?.signal;
    signal?.throwIfAborted();
    const body = init?.body !== undefined ? init.body : request?.body;
    let bodyText: string | undefined;
    let bodyBase64: string | undefined;
    if (body != null) {
      if (method === "GET" || method === "HEAD")
        throw new TypeError(`${method} cannot have a body`);
      const response = new Response(body);
      const contentType = response.headers.get("content-type");
      if (contentType && !headers.has("content-type"))
        headers.set("content-type", contentType);
      if (typeof body === "string") {
        checkBodySize(textSize(body));
        bodyText = body;
      } else {
        bodyBase64 = encodeBase64(await readBody(response.body, signal));
      }
    }
    signal?.throwIfAborted();
    const requestId = crypto.randomUUID();

    return new Promise<Response>((resolve, reject) => {
      let settled = false;
      let responded = false;
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
      let receivedHeaders = false;
      let ended = false;
      // Data moves from `waiting` to the stream's queue, one chunk at a time.
      let waiting: Uint8Array[] = [];
      let waitingBytes = 0;
      let queuedBytes = 0;
      const unread = new UnreadBytes();
      const channel = new Channel<ArrayBuffer>();
      const cleanup = () => {
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        channel.onmessage = () => {};
        waiting = [];
        waitingBytes = 0;
        unread.release();
      };
      const cancelUpstream = () => {
        if (!ended) void invoke("ai_http_cancel", { requestId }).catch(() => {});
      };
      // Hands over what is waiting, but only once the reader took the last
      // chunk. `enqueue` can call back into this function through `pull`.
      const drain = () => {
        if (settled || !controller || (controller.desiredSize ?? 0) <= 0) return;
        unread.release(queuedBytes);
        queuedBytes = waitingBytes;
        if (waitingBytes) {
          const chunk = concat(waiting, waitingBytes);
          waiting = [];
          waitingBytes = 0;
          controller.enqueue(chunk);
          drain();
        } else if (ended) {
          cleanup();
          controller.close();
        }
      };
      const fail = (error: unknown) => {
        if (settled) return;
        cleanup();
        const reason =
          error instanceof Error ? error : new Error(String(error));
        if (responded) controller?.error(reason);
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
              const head = JSON.parse(decoder.decode(data)) as ResponseHead;
              if (isNullStatus(head.status) || method === "HEAD") {
                const response = buildResponse(head, null);
                cancelUpstream();
                cleanup();
                resolve(response);
                return;
              }
              const body = new ReadableStream<Uint8Array>({
                start(streamController) {
                  controller = streamController;
                },
                pull: drain,
                cancel() {
                  cleanup();
                  cancelUpstream();
                },
              });
              const response = buildResponse(head, body);
              abandonedBodies.register(body, unread);
              responded = true;
              resolve(response);
              break;
            }
            case 2:
              if (!controller)
                throw new Error("HTTP proxy sent data before headers");
              if (ended) throw new Error("HTTP proxy sent data after the end");
              if (!data.length) break;
              unread.add(data.length);
              waiting.push(data);
              waitingBytes += data.length;
              drain();
              break;
            case 3:
              if (!controller)
                throw new Error("HTTP proxy ended before headers");
              ended = true;
              drain();
              break;
            case 4:
              fail(new Error(decoder.decode(data)));
              break;
            default:
              throw new Error("Invalid HTTP proxy frame");
          }
        } catch (error) {
          fail(error);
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
        redirectMode: init?.redirect ?? request?.redirect ?? "follow",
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
