/**
 * The judge's other connection: a Gemini, Anthropic or OpenAI model called directly, the
 * way gdp's judge calls Gemini.
 *
 * Used when BENCH_JUDGE_ROUTE is gemini, anthropic or openai. The call goes through the same
 * adapter a tested model of that API uses (src/providers), so there is one way of speaking to
 * each API. Every picture and file the judge is shown is uploaded to that API's file store
 * once, before the first statement, and each statement's call then names the files by address
 * and carries no file bytes.
 *
 * OpenRouter cannot do this: its Gemini route takes no File API address, and its own Files API
 * documents no way to name an uploaded file in a chat request.
 *
 * The key is GEMINI_API_KEY, ANTHROPIC_API_KEY or OPENAI_API_KEY from .env.local. It is used in
 * request headers only and is never written, logged or put in an error message.
 */
import type { JudgeConfig } from "@/config";
import { createClient, DEFAULT_SETTINGS, ModelCallError, type ApiKind, type ModelClient, type ModelRequest, type Part } from "@/providers";
import { UploadError } from "@/providers/fileStore";
import { scrub } from "@/providers/secrets";
import type { ViewPart } from "@/views/prepare";
import { JudgeError, type GenerateJsonInput, type GenerateJsonResult, type JudgeErrorKind } from "./client";

const CALL_TIMEOUT_MS = 280_000;

export const DIRECT_API: Record<Exclude<JudgeConfig["route"], "openrouter">, ApiKind> = { gemini: "gemini", anthropic: "anthropic", openai: "openai-responses" };
const PROVIDER: Record<string, string> = { gemini: "google (direct)", anthropic: "anthropic (direct)", openai: "openai (direct)" };

function clientFor(config: JudgeConfig, model: string, key: string, maxOutputTokens: number, temperature: number, thinking: string | null): ModelClient {
  const route = config.route as keyof typeof DIRECT_API;
  return createClient(
    {
      api: DIRECT_API[route],
      baseUrl: config.baseUrl,
      modelId: model,
      settings: {
        ...DEFAULT_SETTINGS,
        maxOutputTokens,
        // One call is one attempt: the autorater owns the retries.
        retries: 0,
        stream: false,
        timeoutMs: CALL_TIMEOUT_MS,
        // OpenAI's reasoning models refuse a temperature, so none is sent to OpenAI.
        temperature: route === "openai" ? null : temperature,
        reasoningEffort: thinking ? thinking.toLowerCase() : null,
        thinkingLevel: thinking ? thinking.toUpperCase() : null,
      },
    },
    () => key,
  );
}

/** A shown part as the adapters take it. Kept with the view part, so its content is hashed once however many statements show it. */
const converted = new WeakMap<object, Part>();
function partOf(part: ViewPart): Part[] {
  if (typeof part === "string") return [{ type: "text", text: part }];
  if (part.kind === "text") return [{ type: "text", text: `ATTACHED FILE TEXT: ${part.label}\n--- start of file ---\n${part.text}\n--- end of file ---` }];
  let made = converted.get(part);
  if (!made) {
    made =
      part.kind === "inline"
        ? { type: "image", mime: part.mime, data: part.data, label: part.label }
        : { type: "file", mime: part.mime, filename: part.filename, label: part.label, bytes: part.bytes, data: part.data, path: part.path };
    converted.set(part, made);
  }
  return [{ type: "text", text: `ATTACHED: ${part.label}` }, made];
}

function requestOf(system: string, parts: ViewPart[], maxOutputTokens: number, signal?: AbortSignal): ModelRequest {
  return {
    system,
    turns: [{ role: "user", parts: parts.flatMap(partOf) }],
    json: true,
    uploadAll: true,
    maxOutputTokens,
    label: "judge",
    meta: { runId: "judge", taskId: "judge", step: "judge", turn: 0 },
    signal,
  };
}

function kindOfStatus(status: number): JudgeErrorKind {
  if (status === 401 || status === 403) return "auth";
  if (status === 402) return "payment";
  if (status === 404) return "not_found";
  if (status === 408 || status === 504) return "timeout";
  if (status === 413) return "too_large";
  if (status === 429) return "rate_limit";
  if (status >= 500) return "server";
  return "bad_request";
}

function judgeError(error: unknown): unknown {
  if (error instanceof JudgeError) return error;
  if (error instanceof UploadError) {
    return new JudgeError(error.status ? kindOfStatus(error.status) : "transport", `A file could not be uploaded for the judge: ${scrub(error.message)}`, error.status);
  }
  if (error instanceof ModelCallError) {
    if (error.kind === "cancelled") return error;
    const kind: JudgeErrorKind = error.kind === "transport" ? (error.status && error.status >= 500 ? "server" : "transport") : error.kind === "empty" ? "invalid_output" : error.kind;
    return new JudgeError(kind, `The judge's call failed: ${scrub(error.diagnosis?.text || error.message)}`, error.status, error.retryAfterMs);
  }
  return error;
}

export interface StagedRecord {
  label: string;
  mime: string;
  /** The address each judge call names the file by: a URI for Gemini, a file id for Anthropic and OpenAI. */
  address: string;
}

/** Upload everything the judge will be shown, before any statement is asked. Returns what was uploaded, for the record. */
export async function stageJudgeParts(parts: ViewPart[], config: JudgeConfig, key: string, signal?: AbortSignal): Promise<StagedRecord[]> {
  const client = clientFor(config, config.model, key, 8192, config.temperature, config.reasoningEffort);
  if (!client.stage) return [];
  try {
    const staged = await client.stage(requestOf("", parts, 8192, signal));
    return staged.turns.flatMap((turn) => turn.parts.flatMap((part) => (part.type !== "text" && part.uri ? [{ label: part.label, mime: part.mime, address: part.uri }] : [])));
  } catch (error) {
    throw judgeError(error);
  }
}

export async function generateJsonDirect<T>(input: GenerateJsonInput<T>, config: JudgeConfig, key: string): Promise<GenerateJsonResult<T>> {
  const model = input.model ?? config.model;
  const maxOutputTokens = input.maxOutputTokens ?? 8192;
  const thinking = config.reasoningEffort ? (input.thinkingLevel ?? config.reasoningEffort) : null;
  const client = clientFor(config, model, key, maxOutputTokens, input.temperature ?? config.temperature, thinking);
  let reply;
  try {
    reply = await client.call(requestOf(input.system, input.parts, maxOutputTokens, input.signal));
  } catch (error) {
    throw judgeError(error);
  }
  if (reply.stop === "refused") throw new JudgeError("refused", "The judge declined to answer.");
  if (!reply.text.trim()) throw new JudgeError("invalid_output", `The judge returned no text (stop reason: ${reply.rawStop ?? "none"}).`);
  let parsed: unknown;
  try {
    const fenced = reply.text.match(/```(?:json)?\s*([\s\S]*?)```/);
    const raw = fenced ? fenced[1]! : reply.text;
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    parsed = JSON.parse(start >= 0 && end > start ? raw.slice(start, end + 1) : raw);
  } catch {
    throw new JudgeError("invalid_output", `The judge's answer was not valid JSON (stop reason: ${reply.rawStop ?? "none"}).`);
  }
  const checked = input.schema.safeParse(parsed);
  if (!checked.success) throw new JudgeError("invalid_output", "The judge's answer did not have the required fields.");
  const { inputTokens, outputTokens, totalTokens } = reply.usage;
  return {
    value: checked.data,
    usage: { promptTokens: inputTokens, outputTokens, totalTokens: totalTokens || inputTokens + outputTokens },
    // These APIs report no cost. It is worked out from the prices in .env.local, and is 0 when none are set.
    costUsd: reply.costUsd ?? (inputTokens * (config.priceInput ?? 0) + outputTokens * (config.priceOutput ?? 0)) / 1_000_000,
    model: reply.model || model,
    provider: PROVIDER[config.route] ?? config.route,
    latencyMs: reply.latencyMs,
  };
}
