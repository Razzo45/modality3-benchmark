import { createAnthropicClient } from "./anthropic";
import { createGeminiClient } from "./gemini";
import { createMockClient } from "./mock";
import { createOpenAiCompatibleClient } from "./openaiCompatible";
import { createOpenAiResponsesClient } from "./openaiResponses";
import { API_BASE_URLS, DEFAULT_SETTINGS, MOCK_MAX_OUTPUT_TOKENS, type ApiKind, type HarnessSettings, type ModelClient, type ModelSpec } from "./types";

export * from "./types";
export * from "./errors";
export { dropKey, heldKey, holdKey, scrub, scrubError, scrubProviderText } from "./secrets";
export { acceptedFor, fitParts, fitsFile, lookupAccepted, type AcceptedFiles } from "./limits";
export { lookupMaxOutput, type MaxOutputLookup } from "./limits";

/** The APIs this version can call, in the order the run form lists them. */
export const AVAILABLE_APIS: ApiKind[] = ["openai-compatible", "anthropic", "gemini", "openai-responses", "mock"];

export function createClient(spec: ModelSpec, getKey: () => string): ModelClient {
  if (spec.api === "mock") return createMockClient(spec, getKey);
  if (spec.api === "openai-compatible") return createOpenAiCompatibleClient(spec, getKey);
  if (spec.api === "openai-responses") return createOpenAiResponsesClient(spec, getKey);
  if (spec.api === "anthropic") return createAnthropicClient(spec, getKey);
  if (spec.api === "gemini") return createGeminiClient(spec, getKey);
  throw new Error(`Unknown API "${String(spec.api)}"`);
}

function numberIn(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && value !== "" && value !== null ? Math.min(max, Math.max(min, n)) : fallback;
}

/** A setting typed as free text. Empty means "do not send". */
function word(value: unknown, name: string, longest = 60): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  if (text.length > longest || /[\r\n]/.test(text)) throw new Error(`${name} is too long. Enter the single value the API expects, or leave it empty.`);
  return text;
}

/** The base URL as it will be used, or a plain message saying what is wrong with it. */
export function checkBaseUrl(api: ApiKind, raw: unknown): string {
  let url: URL;
  try {
    url = new URL(String(raw ?? "").trim());
  } catch {
    throw new Error(`Enter the base URL of the API, for example ${API_BASE_URLS[api]}.`);
  }
  const local = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) throw new Error("The base URL must start with https:// (http:// is accepted for this machine only).");
  if (url.search || url.hash || url.username || url.password) throw new Error("The base URL must not carry a query, a fragment or a login. The key goes in the key field only.");
  return url.href.replace(/\/+$/, "");
}

/**
 * The output limit of a run. For a real model it must be entered: it is the model's own
 * maximum output, and the platform has no number of its own to put in its place.
 */
function maxOutputOf(api: ApiKind, raw: unknown): number {
  const empty = raw === undefined || raw === null || String(raw).trim() === "";
  if (empty) {
    if (api === "mock") return MOCK_MAX_OUTPUT_TOKENS;
    throw new Error("Enter the model's maximum output tokens: the most it can write in one reply, as its provider states it. The app has no default for it, so that no model is cut short.");
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 100_000_000) throw new Error("The maximum output tokens must be a whole number of tokens.");
  return n;
}

/** Turn what the run form sent into a checked model spec. Throws a plain message on a bad value. */
export function parseModelSpec(raw: unknown): ModelSpec {
  const input = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const api = String(input.api ?? "") as ApiKind;
  if (!AVAILABLE_APIS.includes(api)) throw new Error(`Choose one of these APIs: ${AVAILABLE_APIS.join(", ")}.`);
  const modelId = String(input.modelId ?? "").trim();
  if (!modelId) throw new Error("Enter the model id.");
  const baseUrl = api === "mock" ? "" : checkBaseUrl(api, input.baseUrl);
  const s = (input.settings && typeof input.settings === "object" ? input.settings : {}) as Record<string, unknown>;
  let extraBody: Record<string, unknown> = {};
  if (typeof s.extraBody === "string" && s.extraBody.trim()) {
    try {
      const parsed: unknown = JSON.parse(s.extraBody);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      extraBody = parsed as Record<string, unknown>;
    } catch {
      throw new Error("The extra request JSON is not a valid JSON object.");
    }
  } else if (s.extraBody && typeof s.extraBody === "object" && !Array.isArray(s.extraBody)) {
    extraBody = s.extraBody as Record<string, unknown>;
  }
  const temperature = s.temperature === null || s.temperature === undefined || s.temperature === "" ? null : numberIn(s.temperature, 0, 2, 0);
  const budget = s.thinkingBudget === null || s.thinkingBudget === undefined || s.thinkingBudget === "" ? null : Number(s.thinkingBudget);
  // Gemini documents -1 (the model decides) and 0 (off) as budgets, so both are let through.
  if (budget !== null && (!Number.isInteger(budget) || budget < -1 || budget > 10_000_000)) throw new Error("The thinking budget must be a whole number of tokens, or empty.");
  const version = word(s.anthropicVersion, "The Anthropic version") ?? DEFAULT_SETTINGS.anthropicVersion;
  if (api === "anthropic" && !/^[0-9A-Za-z._-]+$/.test(version)) throw new Error("The Anthropic version looks wrong. It is a date such as the one the form offers.");
  const price = (value: unknown, name: string): number | null => {
    if (value === null || value === undefined || value === "") return null;
    const dollars = Number(value);
    if (!Number.isFinite(dollars) || dollars < 0 || dollars > 100_000) throw new Error(`${name} is a price in dollars per million tokens, or empty.`);
    return dollars;
  };
  const settings: HarnessSettings = {
    maxOutputTokens: maxOutputOf(api, s.maxOutputTokens),
    maxOutputTokensFrom: api === "mock" ? null : word(s.maxOutputTokensFrom, "The source of the maximum output", 200),
    timeoutMs: Math.round(numberIn(s.timeoutMs, 5_000, 60 * 60_000, DEFAULT_SETTINGS.timeoutMs)),
    temperature,
    reasoningEffort: word(s.reasoningEffort, "The effort"),
    jsonMode: s.jsonMode === undefined ? DEFAULT_SETTINGS.jsonMode : Boolean(s.jsonMode),
    stream: s.stream === undefined ? DEFAULT_SETTINGS.stream : Boolean(s.stream),
    maxTokensField: s.maxTokensField === "max_completion_tokens" ? "max_completion_tokens" : "max_tokens",
    sendImages: s.sendImages === undefined ? DEFAULT_SETTINGS.sendImages : Boolean(s.sendImages),
    retries: Math.round(numberIn(s.retries, 0, 10, DEFAULT_SETTINGS.retries)),
    verbosity: word(s.verbosity, "The verbosity"),
    storeResponse: s.storeResponse === undefined ? DEFAULT_SETTINGS.storeResponse : Boolean(s.storeResponse),
    anthropicVersion: version,
    thinkingType: word(s.thinkingType, "The thinking type"),
    thinkingBudget: budget,
    thinkingLevel: word(s.thinkingLevel, "The thinking level"),
    planThinking: word(s.planThinking, "The thinking while planning"),
    buildThinking: word(s.buildThinking, "The thinking while building"),
    priceInput: price(s.priceInput, "The input price"),
    priceOutput: price(s.priceOutput, "The output price"),
    priceCached: price(s.priceCached, "The cached input price"),
    extraBody,
  };
  return { api, baseUrl, modelId, settings };
}
