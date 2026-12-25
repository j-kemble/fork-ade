// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

import {
  findOpenRouterModel,
  getOpenRouterModelContextLimit,
  loadOpenRouterCatalog,
  markOpenRouterModelBatchOnly,
  type OpenRouterModelInfo,
  parseOpenRouterModels,
  toOpenRouterModelInfo,
  useOpenRouterCatalog,
} from "@/modules/ai/lib/openrouterModels";

function responseFor(id: string, contextLength = 100_000) {
  const body = JSON.stringify({
    data: [{ id, context_length: contextLength, supported_parameters: [] }],
  });
  const encoder = new TextEncoder();
  const head = encoder.encode(JSON.stringify({ status: 200, headers: [] }));
  const payload = encoder.encode(body);
  const frame = new ArrayBuffer(4 + head.length + payload.length);
  new DataView(frame).setUint32(0, head.length);
  const bytes = new Uint8Array(frame);
  bytes.set(head, 4);
  bytes.set(payload, 4 + head.length);
  return frame;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const rendered: { models: readonly OpenRouterModelInfo[] } = { models: [] };
function CatalogProbe() {
  rendered.models = useOpenRouterCatalog(null).models;
  return null;
}

beforeEach(() => {
  invokeMock.mockReset();
});

describe("OpenRouter model catalog", () => {
  it("resolves the selected provider model without the internal id prefix", () => {
    const [model] = parseOpenRouterModels(
      JSON.stringify({
        data: [{ id: "anthropic/claude-sonnet-4.5", name: "Claude" }],
      }),
    );

    expect(findOpenRouterModel([model], "anthropic/claude-sonnet-4.5")).toBe(
      model,
    );
    expect(
      findOpenRouterModel([model], "openrouter:anthropic/claude-sonnet-4.5"),
    ).toBeUndefined();
  });

  it("maps catalog metadata into selectable model info", () => {
    const [model] = parseOpenRouterModels(
      JSON.stringify({
        data: [
          {
            id: "anthropic/claude-sonnet-4.5",
            name: "Claude Sonnet 4.5",
            description: "A capable model.",
            context_length: 200_000,
            architecture: { input_modalities: ["text", "image"] },
            pricing: { prompt: "0.000003", completion: "0.000015" },
            supported_parameters: ["tools", "temperature", "reasoning"],
          },
        ],
      }),
    );

    expect(model).toMatchObject({
      id: "openrouter:anthropic/claude-sonnet-4.5",
      provider: "openrouter",
      label: "Claude Sonnet 4.5",
      openrouterModelId: "anthropic/claude-sonnet-4.5",
      contextLength: 200_000,
      inputPricePerMillion: 3,
      outputPricePerMillion: 15,
      supportsTools: true,
      batchOnly: false,
    });
    expect(model.tags).toEqual(["vision", "reasoning", "tools"]);
  });

  it("keeps batch-only models visible and marks them", () => {
    const model = toOpenRouterModelInfo({
      id: "openai/batch-model",
      name: "Batch Model",
      supported_parameters: ["batch"],
    });

    expect(model).toMatchObject({
      openrouterModelId: "openai/batch-model",
      batchOnly: true,
      hint: "Batch only",
    });
  });

  it("rejects malformed catalog responses", () => {
    expect(() => parseOpenRouterModels(JSON.stringify({ data: {} }))).toThrow(
      "invalid model catalog",
    );
  });

  it("skips entries with malformed consumed fields", () => {
    const models = parseOpenRouterModels(
      JSON.stringify({
        data: [
          { id: "bad/context", context_length: "200000" },
          { id: "bad/modalities", architecture: { input_modalities: [1] } },
          { id: "bad/parameters", supported_parameters: ["tools", 2] },
          {
            id: "valid/model",
            context_length: 64_000,
            architecture: { input_modalities: ["text"] },
          },
        ],
      }),
    );

    expect(models).toHaveLength(1);
    expect(models[0]).toMatchObject({
      id: "openrouter:valid/model",
      contextLength: 64_000,
    });
  });

  it("does not reuse a valid-TTL catalog after API-key rotation", async () => {
    invokeMock.mockResolvedValueOnce(responseFor("provider-a/model", 32_000));
    await loadOpenRouterCatalog("key-a");
    expect(getOpenRouterModelContextLimit("provider-a/model")).toBe(32_000);

    invokeMock.mockResolvedValueOnce(responseFor("provider-b/model", 64_000));
    await loadOpenRouterCatalog("key-b");

    expect(getOpenRouterModelContextLimit("provider-a/model")).toBeUndefined();
    expect(getOpenRouterModelContextLimit("provider-b/model")).toBe(64_000);
  });

  it("cancels an in-flight request on key rotation and ignores its result", async () => {
    const oldRequest = deferred<ReturnType<typeof responseFor>>();
    invokeMock.mockReturnValueOnce(oldRequest.promise);
    const oldLoad = loadOpenRouterCatalog("key-in-flight-a");
    const { requestId } = invokeMock.mock.calls[0][1];
    expect(requestId).toEqual(expect.any(String));

    invokeMock.mockImplementation(async (command) =>
      command === "ai_http_request"
        ? responseFor("provider-b/model", 96_000)
        : undefined,
    );
    await loadOpenRouterCatalog("key-in-flight-b");
    expect(invokeMock).toHaveBeenCalledWith("ai_http_cancel", { requestId });

    oldRequest.resolve(responseFor("provider-a/model", 16_000));
    await oldLoad;

    expect(getOpenRouterModelContextLimit("provider-b/model")).toBe(96_000);
    expect(getOpenRouterModelContextLimit("provider-a/model")).toBeUndefined();
  });

  it("keeps the newest request when a key is switched away and back", async () => {
    const requests = [1, 2, 3].map(() =>
      deferred<ReturnType<typeof responseFor>>(),
    );
    let next = 0;
    invokeMock.mockImplementation((command) =>
      command === "ai_http_request"
        ? requests[next++].promise
        : Promise.resolve(),
    );
    const loads = ["key-x", "key-y", "key-x"].map((key) =>
      loadOpenRouterCatalog(key),
    );
    requests[0].resolve(responseFor("stale/model"));
    await loads[0];
    expect(getOpenRouterModelContextLimit("stale/model")).toBeUndefined();
    // The settled stale request must not release the current one.
    void loadOpenRouterCatalog("key-x");
    expect(next).toBe(3);
    requests[1].resolve(responseFor("other/model"));
    requests[2].resolve(responseFor("fresh/model"));
    await Promise.all(loads);
    expect(getOpenRouterModelContextLimit("fresh/model")).toBe(100_000);
  });

  it("remembers a batch-only mark made before the catalog settles", async () => {
    const pending = deferred<ReturnType<typeof responseFor>>();
    invokeMock.mockReturnValueOnce(pending.promise);
    const load = loadOpenRouterCatalog("key-batch");
    markOpenRouterModelBatchOnly("vendor/batch");
    pending.resolve(responseFor("vendor/batch"));
    await load;
    const batchOnly = () => {
      renderToStaticMarkup(createElement(CatalogProbe));
      return findOpenRouterModel(rendered.models, "vendor/batch")?.batchOnly;
    };
    expect(batchOnly()).toBe(true);

    // The mark belongs to that key and survives a round trip.
    invokeMock.mockImplementation(async () => responseFor("vendor/batch"));
    await loadOpenRouterCatalog("key-other");
    expect(batchOnly()).toBe(false);
    await loadOpenRouterCatalog("key-batch");
    expect(batchOnly()).toBe(true);
  });
});
