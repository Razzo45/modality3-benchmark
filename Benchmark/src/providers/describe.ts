/**
 * Which settings each API takes and the request field each one is sent as.
 * The run form and the run page both read this, so what the form says it sends
 * and what the page says was sent cannot drift from each other. The adapters
 * build the requests; tests/providers.test.ts holds this list to what they build.
 */
import { DEFAULT_SETTINGS, type ApiKind, type HarnessSettings, type ModelSpec } from "./types";

type SettingName = Exclude<keyof HarnessSettings, "extraBody" | "timeoutMs" | "retries" | "sendImages" | "maxTokensField" | "maxOutputTokensFrom" | "planThinking" | "buildThinking" | "priceInput" | "priceOutput" | "priceCached">;

/** For each API, the request field a setting is sent as. A setting that is absent is not sent to that API. */
export const SENT_AS: Record<Exclude<ApiKind, "mock">, Partial<Record<SettingName, string>>> = {
  "openai-compatible": {
    maxOutputTokens: "max_tokens or max_completion_tokens",
    temperature: "temperature",
    reasoningEffort: "reasoning_effort",
    jsonMode: 'response_format: {"type": "json_object"}',
    stream: "stream",
  },
  "openai-responses": {
    maxOutputTokens: "max_output_tokens",
    temperature: "temperature",
    reasoningEffort: "reasoning.effort",
    verbosity: "text.verbosity",
    jsonMode: 'text.format: {"type": "json_object"}',
    storeResponse: "store",
    stream: "stream",
  },
  anthropic: {
    maxOutputTokens: "max_tokens",
    temperature: "temperature",
    reasoningEffort: "output_config.effort",
    thinkingType: "thinking.type",
    thinkingBudget: "thinking.budget_tokens",
    anthropicVersion: "the anthropic-version header",
    stream: "stream",
  },
  gemini: {
    maxOutputTokens: "generationConfig.maxOutputTokens",
    temperature: "generationConfig.temperature",
    thinkingLevel: "generationConfig.thinkingConfig.thinkingLevel",
    thinkingBudget: "generationConfig.thinkingConfig.thinkingBudget",
    jsonMode: 'generationConfig.responseMimeType: "application/json"',
    stream: "streamGenerateContent in place of generateContent",
  },
};

/** Where each API's requests go, after the base URL. */
export const API_PATHS: Record<Exclude<ApiKind, "mock">, string> = {
  "openai-compatible": "/chat/completions",
  "openai-responses": "/responses",
  anthropic: "/messages",
  gemini: "/models/<model id>:generateContent",
};

/** Which header carries the key. */
export const KEY_HEADERS: Record<Exclude<ApiKind, "mock">, string> = {
  "openai-compatible": "Authorization: Bearer",
  "openai-responses": "Authorization: Bearer",
  anthropic: "x-api-key",
  gemini: "x-goog-api-key",
};

const LABELS: Record<SettingName, string> = {
  maxOutputTokens: "Maximum output tokens",
  temperature: "Temperature",
  reasoningEffort: "Effort",
  verbosity: "Verbosity",
  jsonMode: "Ask for a JSON reply",
  storeResponse: "Let the provider keep the response",
  stream: "Stream the reply",
  anthropicVersion: "API version",
  thinkingType: "Thinking",
  thinkingBudget: "Thinking budget",
  thinkingLevel: "Thinking level",
};

export interface SentRow {
  setting: string;
  /** What was entered, in words. */
  value: string;
  /** The request field, or why nothing is sent. */
  sent: string;
}

/** The settings of a run as rows for the run page: what was entered and what that puts in each request. */
export function settingsSent(spec: ModelSpec): SentRow[] {
  if (spec.api === "mock") return [];
  const s = { ...DEFAULT_SETTINGS, ...spec.settings };
  const rows: SentRow[] = [];
  for (const [name, field] of Object.entries(SENT_AS[spec.api]) as [SettingName, string][]) {
    const value = s[name];
    let shown: string;
    let sent: string;
    if (typeof value === "boolean") {
      shown = value ? "yes" : "no";
      if (name === "storeResponse") sent = value ? "nothing sent, so the provider's default applies" : "store: false";
      else if (name === "jsonMode") sent = value ? `${field}, on calls that expect JSON` : "not sent";
      else sent = name === "stream" && spec.api === "gemini" ? (value ? field : "generateContent") : `${field}: ${value}`;
    } else if (value === null || value === "") {
      shown = "empty";
      sent = "not sent, so the provider's default applies";
    } else {
      shown = name === "maxOutputTokens" ? `${Number(value).toLocaleString("en-GB")} (${s.maxOutputTokensFrom ? `read from the provider's API, ${s.maxOutputTokensFrom}` : "entered in the run form"})` : String(value);
      sent = name === "anthropicVersion" ? field : name === "maxOutputTokens" && spec.api === "openai-compatible" ? s.maxTokensField : field;
      if (name === "thinkingBudget" && spec.api === "anthropic" && !s.thinkingType) sent = "not sent: a thinking budget goes only with a thinking type";
    }
    rows.push({ setting: LABELS[name], value: shown, sent });
  }
  rows.push({ setting: "Time limit per call", value: `${Math.round(s.timeoutMs / 60_000)} minutes`, sent: "kept by this app, not sent" });
  rows.push({ setting: "Retries per call", value: String(s.retries), sent: "kept by this app, not sent" });
  rows.push({ setting: "Send pictures", value: s.sendImages ? "yes" : "no", sent: s.sendImages ? "pictures go inside the request" : "each picture is replaced by a line of text" });
  const extra = Object.keys(s.extraBody);
  rows.push({ setting: "Extra request JSON", value: extra.length ? JSON.stringify(s.extraBody) : "empty", sent: extra.length ? "merged into every request last, overriding the fields above" : "nothing added" });
  return rows;
}
