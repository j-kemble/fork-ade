// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useSyncExternalStore } from "react";
import { secretFingerprint } from "@/modules/ai/lib/modelCache";
import { decodeBufferedResponse } from "@/modules/ai/lib/proxyFetch";
import type { ModelCapabilities, ModelInfo } from "@/modules/ai/config";

const OPENROUTER_MODELS_URL =
  "https://openrouter.ai/api/v1/models?output_modalities=text";
const CATALOG_TTL_MS = 5 * 60_000;
export const OPENROUTER_MODEL_ID_PREFIX = "openrouter:";

export type OpenRouterModel = {
  id: string;
  canonical_slug?: string | null;
  name?: string | null;
  description?: string | null;
  context_length?: number | null;
  architecture?: {
    input_modalities?: string[] | null;
    output_modalities?: string[] | null;
    modality?: string | null;
  } | null;
  pricing?: {
    prompt?: string | null;
    completion?: string | null;
  } | null;
  supported_parameters?: string[] | null;
  expiration_date?: string | null;
  top_provider?: {
    context_length?: number | null;
    max_completion_tokens?: number | null;
  } | null;
};

export type OpenRouterModelInfo = ModelInfo & {
  openrouterModelId: string;
  contextLength: number;
  inputPricePerMillion: number | null;
  outputPricePerMillion: number | null;
  supportsTools: boolean;
  batchOnly: boolean;
};

export type OpenRouterCatalogStatus = "idle" | "loading" | "ready" | "error";

export type OpenRouterCatalogSnapshot = {
  models: readonly OpenRouterModelInfo[];
  status: OpenRouterCatalogStatus;
  error: string | null;
  loadedAt: number | null;
};

export function isOpenRouterModelInfo(
  model: ModelInfo,
): model is OpenRouterModelInfo {
  return model.provider === "openrouter" && "openrouterModelId" in model;
}

const EMPTY_SNAPSHOT: OpenRouterCatalogSnapshot = {
  models: [],
  status: "idle",
  error: null,
  loadedAt: null,
};

let snapshot = EMPTY_SNAPSHOT;
let activeApiKey = "";
let activeFingerprint = "";
type CatalogRequest = {
  apiKey: string;
  requestId: string;
  promise: Promise<void>;
};
let request: CatalogRequest | null = null;
const knownBatchOnlyIdsByKey = new Map<string, Set<string>>();
// Holds marks for the active key until its fingerprint is known.
const unattributedBatchOnlyIds = new Set<string>();
const MAX_BATCH_ONLY_IDS = 256;
const listeners = new Set<() => void>();

export function openRouterInternalModelId(openrouterModelId: string): string {
  return `${OPENROUTER_MODEL_ID_PREFIX}${openrouterModelId}`;
}

function notify(): void {
  for (const listener of listeners) listener();
}

function setSnapshot(next: OpenRouterCatalogSnapshot): void {
  snapshot = next;
  notify();
}

function responseError(status: number, body: string): Error {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string } };
    const message = parsed.error?.message;
    if (message) return new Error(message);
  } catch {
    // Fall through to the status-based message.
  }
  return new Error(`OpenRouter model catalog request failed (${status}).`);
}

function pricePerMillion(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed * 1_000_000 : null;
}

const INVALID_FIELD = Symbol("invalid-field");
type InvalidField = typeof INVALID_FIELD;
type RemoteRecord = Record<string, unknown>;

function isRecord(value: unknown): value is RemoteRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(
  record: RemoteRecord,
  key: string,
): string | null | undefined | InvalidField {
  if (!(key in record)) return undefined;
  const value = record[key];
  if (value === null) return null;
  if (typeof value !== "string") return INVALID_FIELD;
  const normalized = value.trim();
  return normalized || null;
}

function optionalStringArray(
  record: RemoteRecord,
  key: string,
): string[] | null | undefined | InvalidField {
  if (!(key in record)) return undefined;
  const value = record[key];
  if (value === null) return null;
  if (
    !Array.isArray(value) ||
    !value.every((item) => typeof item === "string")
  ) {
    return INVALID_FIELD;
  }
  return value.map((item) => item.trim()).filter(Boolean);
}

function optionalContextLength(
  record: RemoteRecord,
): number | null | undefined | InvalidField {
  if (!("context_length" in record)) return undefined;
  const value = record.context_length;
  if (value === null) return null;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : INVALID_FIELD;
}

function optionalRecord(
  record: RemoteRecord,
  key: string,
): RemoteRecord | null | undefined | InvalidField {
  if (!(key in record)) return undefined;
  const value = record[key];
  if (value === null) return null;
  return isRecord(value) ? value : INVALID_FIELD;
}

function normalizeOpenRouterModel(value: unknown): OpenRouterModel | null {
  if (!isRecord(value)) return null;

  const id = optionalString(value, "id");
  if (typeof id !== "string") return null;

  const name = optionalString(value, "name");
  const description = optionalString(value, "description");
  const contextLength = optionalContextLength(value);
  const supportedParameters = optionalStringArray(
    value,
    "supported_parameters",
  );
  const architecture = optionalRecord(value, "architecture");
  const pricing = optionalRecord(value, "pricing");
  if (
    name === INVALID_FIELD ||
    description === INVALID_FIELD ||
    contextLength === INVALID_FIELD ||
    supportedParameters === INVALID_FIELD ||
    architecture === INVALID_FIELD ||
    pricing === INVALID_FIELD
  ) {
    return null;
  }

  const inputModalities =
    architecture && optionalStringArray(architecture, "input_modalities");
  if (inputModalities === INVALID_FIELD) return null;

  const prompt = pricing && optionalString(pricing, "prompt");
  const completion = pricing && optionalString(pricing, "completion");
  if (prompt === INVALID_FIELD || completion === INVALID_FIELD) return null;

  return {
    id,
    name,
    description,
    context_length: contextLength,
    architecture:
      inputModalities === undefined || inputModalities === null
        ? null
        : { input_modalities: inputModalities },
    pricing:
      prompt === undefined && completion === undefined
        ? null
        : { prompt: prompt ?? null, completion: completion ?? null },
    supported_parameters: supportedParameters,
  };
}

function capabilitiesForModel(model: OpenRouterModel): ModelCapabilities {
  const parameters = new Set(model.supported_parameters ?? []);
  const promptPrice = pricePerMillion(model.pricing?.prompt);
  const completionPrice = pricePerMillion(model.pricing?.completion);
  const averagePrice =
    promptPrice != null && completionPrice != null
      ? (promptPrice + completionPrice) / 2
      : null;
  const cost: ModelCapabilities["cost"] =
    averagePrice == null
      ? 3
      : averagePrice <= 0.5
        ? 5
        : averagePrice <= 2
          ? 4
          : averagePrice <= 8
            ? 3
            : averagePrice <= 25
              ? 2
              : 1;

  return {
    intelligence: parameters.has("reasoning") ? 4 : 3,
    speed: 3,
    cost,
  };
}

function isBatchOnlyModel(model: OpenRouterModel): boolean {
  const parameters = model.supported_parameters ?? [];
  return parameters.some((parameter) => parameter.toLowerCase() === "batch");
}

function addBatchOnlyId(ids: Set<string>, id: string): void {
  ids.add(id);
  const oldest = ids.values().next().value;
  if (ids.size > MAX_BATCH_ONLY_IDS && oldest !== undefined) ids.delete(oldest);
}

function knownBatchOnlyIds(): Set<string> {
  if (!activeFingerprint) return unattributedBatchOnlyIds;
  let ids = knownBatchOnlyIdsByKey.get(activeFingerprint);
  if (!ids) {
    ids = new Set<string>();
  }
  knownBatchOnlyIdsByKey.delete(activeFingerprint);
  knownBatchOnlyIdsByKey.set(activeFingerprint, ids);
  const oldest = knownBatchOnlyIdsByKey.keys().next().value;
  if (knownBatchOnlyIdsByKey.size > 16 && oldest !== undefined) {
    knownBatchOnlyIdsByKey.delete(oldest);
  }
  return ids;
}

export function toOpenRouterModelInfo(
  model: unknown,
): OpenRouterModelInfo | null {
  const normalized = normalizeOpenRouterModel(model);
  if (!normalized) return null;
  const id = normalized.id;
  const parameters = new Set(normalized.supported_parameters ?? []);
  const batchOnly = isBatchOnlyModel(normalized);
  const inputs = normalized.architecture?.input_modalities ?? [];
  const tags = [
    ...(inputs.includes("image") ? (["vision"] as const) : []),
    ...(parameters.has("reasoning") ? (["reasoning"] as const) : []),
    ...(parameters.has("tools") ? (["tools"] as const) : []),
  ];

  return {
    id: openRouterInternalModelId(id),
    provider: "openrouter",
    label: normalized.name || id,
    hint: batchOnly
      ? "Batch only"
      : parameters.has("tools")
        ? "Tools"
        : "OpenRouter",
    description: normalized.description || id,
    capabilities: capabilitiesForModel(normalized),
    tags,
    supportsTemperature: parameters.has("temperature"),
    openrouterModelId: id,
    contextLength: normalized.context_length ?? 128_000,
    inputPricePerMillion: pricePerMillion(normalized.pricing?.prompt),
    outputPricePerMillion: pricePerMillion(normalized.pricing?.completion),
    supportsTools: parameters.has("tools"),
    batchOnly,
  };
}

export function parseOpenRouterModels(body: string): OpenRouterModelInfo[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error("OpenRouter returned an invalid model catalog.");
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.data)) {
    throw new Error("OpenRouter returned an invalid model catalog.");
  }
  return parsed.data
    .map(toOpenRouterModelInfo)
    .filter((model): model is OpenRouterModelInfo => model !== null);
}

export async function fetchOpenRouterModels(
  apiKey: string,
  requestId?: string,
): Promise<OpenRouterModelInfo[]> {
  const response = await invoke<ArrayBuffer>("ai_http_request", {
    url: OPENROUTER_MODELS_URL,
    method: "GET",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "HTTP-Referer": "https://github.com/j-kemble/fork-ade",
      "X-OpenRouter-Title": "Fork ADE",
    },
    requestId,
  });
  const decoded = decodeBufferedResponse(response);
  const body = await decoded.text();
  if (!decoded.ok) {
    throw responseError(decoded.status, body);
  }
  return parseOpenRouterModels(body);
}

export function useOpenRouterCatalog(
  apiKey: string | null | undefined,
): OpenRouterCatalogSnapshot {
  const current = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => snapshot,
    () => snapshot,
  );

  useEffect(() => {
    if (!apiKey) {
      activateApiKey("");
      return;
    }
    void loadOpenRouterCatalog(apiKey);
  }, [apiKey]);

  return current;
}

export async function loadOpenRouterCatalog(
  apiKey: string,
  force = false,
): Promise<void> {
  const normalizedApiKey = apiKey.trim();
  if (!normalizedApiKey) return;
  activateApiKey(normalizedApiKey);
  if (
    !force &&
    snapshot.status === "ready" &&
    snapshot.loadedAt != null &&
    Date.now() - snapshot.loadedAt < CATALOG_TTL_MS
  ) {
    return;
  }
  if (request?.apiKey === normalizedApiKey) return request.promise;

  setSnapshot({ ...snapshot, status: "loading", error: null });
  const requestId = crypto.randomUUID();
  // Identity, not the key, decides ownership: switching A to B and back to A
  // leaves an older request for the same key in flight.
  const isCurrent = () => request === currentRequest;
  const promise = Promise.all([
    fetchOpenRouterModels(normalizedApiKey, requestId),
    secretFingerprint(normalizedApiKey),
  ])
    .then(([models, fingerprint]) => {
      if (!isCurrent()) return;
      activeFingerprint = fingerprint ?? "";
      const batchOnly = knownBatchOnlyIds();
      if (batchOnly !== unattributedBatchOnlyIds) {
        for (const id of unattributedBatchOnlyIds) addBatchOnlyId(batchOnly, id);
        unattributedBatchOnlyIds.clear();
      }
      setSnapshot({
        models: models.map((model) =>
          batchOnly.has(model.openrouterModelId)
            ? { ...model, batchOnly: true, hint: "Batch only" }
            : model,
        ),
        status: "ready",
        error: null,
        loadedAt: Date.now(),
      });
    })
    .catch((error) => {
      if (!isCurrent()) return;
      setSnapshot({
        ...snapshot,
        status: "error",
        error: error instanceof Error ? error.message : String(error),
      });
    })
    .finally(() => {
      if (isCurrent()) request = null;
    });
  const currentRequest: CatalogRequest = {
    apiKey: normalizedApiKey,
    requestId,
    promise,
  };
  request = currentRequest;
  return promise;
}

function activateApiKey(apiKey: string): void {
  if (activeApiKey === apiKey) return;
  activeApiKey = apiKey;
  activeFingerprint = "";
  unattributedBatchOnlyIds.clear();
  if (request) {
    void invoke("ai_http_cancel", { requestId: request.requestId }).catch(
      () => {},
    );
    request = null;
  }
  setSnapshot(EMPTY_SNAPSHOT);
}

export function markOpenRouterModelBatchOnly(modelId: string): void {
  if (!modelId.trim() || !activeApiKey) return;
  addBatchOnlyId(knownBatchOnlyIds(), modelId);
  const models = snapshot.models.map((model) =>
    model.openrouterModelId === modelId
      ? { ...model, batchOnly: true, hint: "Batch only" }
      : model,
  );
  if (models.some((model, index) => model !== snapshot.models[index])) {
    setSnapshot({ ...snapshot, models });
  }
}

export function getOpenRouterModelContextLimit(
  modelId: string | undefined,
): number | undefined {
  if (!modelId) return undefined;
  return snapshot.models.find((model) => model.openrouterModelId === modelId)
    ?.contextLength;
}

export function findOpenRouterModel(
  models: readonly OpenRouterModelInfo[],
  modelId: string | undefined,
): OpenRouterModelInfo | undefined {
  if (!modelId) return undefined;
  return models.find((model) => model.openrouterModelId === modelId);
}

export function getOpenRouterModelSupportsTools(
  modelId: string | undefined,
): boolean | undefined {
  if (!modelId) return undefined;
  return snapshot.models.find((model) => model.openrouterModelId === modelId)
    ?.supportsTools;
}
