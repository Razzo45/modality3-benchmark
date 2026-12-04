/**
 * The provider layer. Every tested model is called through one neutral request
 * and answers with one neutral reply. Nothing outside this folder sees a
 * provider's own format.
 */

/** `cache` marks the end of the stable opening, so a provider that caches a prefix can reuse it. */
export type TextPart = { type: "text"; text: string; cache?: boolean };
/** `uri` is set by an adapter that has uploaded the picture to its provider's file store (a Gemini URI, an Anthropic or OpenAI file id); the picture is then sent by that address. */
export type ImagePart = { type: "image"; mime: string; /** base64 */ data: string; label: string; cache?: boolean; uri?: string };
/**
 * A file sent as itself. `data` is the base64 of a file small enough to keep in memory;
 * `path` is the file on disk, which the adapter reads when `data` is absent; `uri` is a
 * file already uploaded to the provider (the Gemini File API).
 */
export type FilePart = {
  type: "file";
  mime: string;
  filename: string;
  label: string;
  bytes: number;
  data?: string;
  path?: string;
  uri?: string;
  cache?: boolean;
};
export type Part = TextPart | ImagePart | FilePart;

export interface Turn {
  role: "user" | "assistant";
  parts: Part[];
}

/** finished, cut off by the output limit, refused, or failed. */
export type StopReason = "stop" | "length" | "refused" | "error";

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  /** Thinking tokens, when the API reports them. Included in outputTokens by most APIs. */
  reasoningTokens: number;
  cachedTokens: number;
  totalTokens: number;
}

export interface CallMeta {
  runId: string;
  taskId: string;
  /** criteria | plan | briefs | file | revise */
  step: string;
  turn: number;
  /** The output file a call writes, when it writes one. */
  file?: string;
}

export interface ModelRequest {
  system: string;
  turns: Turn[];
  /** Ask the API for a JSON reply where it has such a mode. */
  json: boolean;
  maxOutputTokens?: number;
  /**
   * What kind of thinking the call is: "plan" for deciding what to make and for judging its
   * own work, "build" for writing a file or a program. It picks which of the run's two
   * thinking settings (planThinking, buildThinking) the call is sent with.
   */
  phase?: "plan" | "build";
  /**
   * Upload every picture and file to the API's file store and send addresses only, where the API has
   * a file store. Without it the shared rule decides (src/providers/fileStore.ts). The judge sets it.
   */
  uploadAll?: boolean;
  /** Shown on the run page and in the call log. */
  label: string;
  meta: CallMeta;
  signal?: AbortSignal;
}

export interface ModelReply {
  text: string;
  stop: StopReason;
  /** The provider's own stop value, for the record. */
  rawStop: string | null;
  usage: Usage;
  /** Dollars, when the API reports a cost. */
  costUsd: number | null;
  latencyMs: number;
  /** HTTP attempts this call took (1 when nothing was retried). */
  attempts: number;
  model: string;
  provider: string | null;
}

export type ApiKind = "openai-compatible" | "openai-responses" | "anthropic" | "gemini" | "mock";

export const API_LABELS: Record<ApiKind, string> = {
  "openai-compatible": "OpenAI-compatible (Chat Completions, any base URL)",
  "openai-responses": "OpenAI Responses",
  anthropic: "Anthropic Messages",
  gemini: "Gemini (generateContent)",
  mock: "Mock model (no key, no network)",
};

/**
 * The address each API's own documentation gives, offered in the run form and
 * editable there: a proxy, a regional endpoint or a stand-in can be used instead.
 */
export const API_BASE_URLS: Record<ApiKind, string> = {
  "openai-compatible": "https://openrouter.ai/api/v1",
  "openai-responses": "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
  gemini: "https://generativelanguage.googleapis.com/v1beta",
  mock: "",
};

/**
 * Harness settings. All of them are saved with the run.
 *
 * A setting that is null or empty is left out of the request, so the provider's
 * own default applies. No default here names a model or a level of effort.
 */
export interface HarnessSettings {
  /**
   * The most the model may write in one reply. It is the model's own maximum output,
   * entered with the model in the run form, so the platform never cuts a model short.
   * There is no default for a real model: a run cannot start without it.
   */
  maxOutputTokens: number;
  /** Where that number came from: null when it was typed, or the field of the provider's API it was read from. */
  maxOutputTokensFrom: string | null;
  /** Per call, in milliseconds. */
  timeoutMs: number;
  /** Chat Completions, Responses, Anthropic: temperature. Gemini: generationConfig.temperature. */
  temperature: number | null;
  /** Chat Completions: reasoning_effort. Responses: reasoning.effort. Anthropic: output_config.effort. */
  reasoningEffort: string | null;
  /** Ask for a JSON reply where the API has such a mode. Anthropic has none, so nothing is sent there. */
  jsonMode: boolean;
  stream: boolean;
  /** Chat Completions only: which field carries the output limit. */
  maxTokensField: "max_tokens" | "max_completion_tokens";
  /** False sends text and measured facts only, for a model whose API takes no images. */
  sendImages: boolean;
  /** Extra attempts after a rate limit, a 5xx or a dropped connection. */
  retries: number;
  /** Responses only: text.verbosity. */
  verbosity: string | null;
  /** Responses only. False sends store: false, so OpenAI does not keep the response. True sends nothing. */
  storeResponse: boolean;
  /** Anthropic only: the anthropic-version header. */
  anthropicVersion: string;
  /** Anthropic only: thinking.type. */
  thinkingType: string | null;
  /** Anthropic: thinking.budget_tokens, sent with a thinking type. Gemini: generationConfig.thinkingConfig.thinkingBudget. */
  thinkingBudget: number | null;
  /** Gemini only: generationConfig.thinkingConfig.thinkingLevel. */
  thinkingLevel: string | null;
  /**
   * How hard the model thinks on a planning call (its checks, its plan, inspecting its work) and on a
   * building call (writing a file or a program). One word, such as "medium" and "low". When set, it is
   * sent in place of reasoningEffort and thinkingLevel for calls of that kind: as thinkingLevel in
   * capitals to Gemini, as the effort in small letters to the other three APIs. Empty sends nothing.
   */
  planThinking: string | null;
  buildThinking: string | null;
  /**
   * The model's prices, in US dollars per million tokens, as its provider lists them. Used to work out
   * the cost of a call when the API reports tokens and no cost. Never sent to the API. Empty: no cost is worked out.
   */
  priceInput: number | null;
  priceOutput: number | null;
  priceCached: number | null;
  /** Merged into every request body last, field by field, for any setting the form lacks. */
  extraBody: Record<string, unknown>;
}

/** The mock model's own maximum output. Used for the mock only; a real model's maximum is entered in the run form. */
export const MOCK_MAX_OUTPUT_TOKENS = 64_000;

export const DEFAULT_SETTINGS: HarnessSettings = {
  // Not a default for real models: parseModelSpec refuses a real model without an entered maximum.
  maxOutputTokens: MOCK_MAX_OUTPUT_TOKENS,
  maxOutputTokensFrom: null,
  timeoutMs: 20 * 60_000,
  temperature: null,
  reasoningEffort: null,
  jsonMode: true,
  stream: true,
  maxTokensField: "max_tokens",
  sendImages: true,
  retries: 4,
  verbosity: null,
  storeResponse: false,
  // The newest version named in Anthropic's versioning page when this was written (26 November 2026).
  anthropicVersion: "2026-10-21",
  thinkingType: null,
  thinkingBudget: null,
  thinkingLevel: null,
  planThinking: null,
  buildThinking: null,
  priceInput: null,
  priceOutput: null,
  priceCached: null,
  extraBody: {},
};

/** The tested model as the user entered it. The key is not part of this and is never stored. */
export interface ModelSpec {
  api: ApiKind;
  baseUrl: string;
  modelId: string;
  settings: HarnessSettings;
}

export interface ModelClient {
  readonly spec: ModelSpec;
  call(request: ModelRequest): Promise<ModelReply>;
  /** The request body as it would be sent, with picture bytes replaced by a short reference. No headers, no key. */
  describe(request: ModelRequest): unknown;
  /** Upload what the request's files call for and return the request naming them by address. Absent where the API has no file store. */
  stage?(request: ModelRequest): Promise<ModelRequest>;
}
