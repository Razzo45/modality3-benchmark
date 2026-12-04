/**
 * The judge's connection: one structured-JSON call to OpenRouter.
 *
 * gdp's judge calls Gemini through src/lib/ai/gemini.ts (generateJson). This is the
 * same shape of call, made to OpenRouter instead, so the ported autorater code can
 * stay as it is. One call is one attempt: the autorater owns the retries.
 *
 * The OpenRouter key comes from this app's .env.local and is used only in the
 * request header. It is never written, logged or put in an error message.
 */
import type { z } from "zod";
import { DIRECT_JUDGE, directJudgeKey, judgeConfig, OPENROUTER_BASE_URL, openRouterKey } from "@/config";
import { limiterFor } from "@/providers/limiter";
import { scrub } from "@/providers/secrets";
import type { ViewPart } from "@/views/prepare";
import { generateJsonDirect } from "./directJudge";
import { mockJudgeReply } from "./mock";

export type JudgeErrorKind =
  | "not_configured"
  | "auth"
  | "payment"
  | "rate_limit"
  | "too_large"
  | "bad_request"
  | "not_found"
  | "server"
  | "transport"
  | "timeout"
  | "refused"
  | "invalid_output";

export class JudgeError extends Error {
  constructor(
    public readonly kind: JudgeErrorKind,
    message: string,
    public readonly status?: number,
    public readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "JudgeError";
  }
}

/** Errors another try cannot fix. They stop the pass instead of using up the retries. */
export function judgeErrorIsFatal(kind: JudgeErrorKind): boolean {
  return kind === "not_configured" || kind === "auth" || kind === "payment" || kind === "too_large" || kind === "not_found";
}

export interface GenerateJsonInput<T> {
  model?: string;
  system: string;
  parts: ViewPart[];
  schema: z.ZodType<T>;
  /** The same shape as JSON Schema, sent to the provider so the reply is structured. */
  jsonSchema: { name: string; schema: Record<string, unknown> };
  temperature?: number;
  maxOutputTokens?: number;
  thinkingLevel?: "MINIMAL" | "LOW" | "MEDIUM" | "HIGH";
  seed?: number;
  signal?: AbortSignal;
}

export interface GenerateJsonResult<T> {
  value: T;
  usage: { promptTokens: number; outputTokens: number; totalTokens: number };
  costUsd: number;
  model: string;
  /** The provider OpenRouter routed the call to, when it says. */
  provider: string | null;
  latencyMs: number;
}

const CALL_TIMEOUT_MS = 240_000;

/** Models that refused a JSON schema once are sent the plain JSON mode afterwards. */
const g = globalThis as unknown as { __benchJudgeNoSchema?: Set<string> };
const noSchema = (g.__benchJudgeNoSchema ??= new Set<string>());

type Content = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };

export function judgeContent(parts: ViewPart[]): Content[] {
  const content: Content[] = [];
  for (const part of parts) {
    if (typeof part === "string") content.push({ type: "text", text: part });
    else if (part.kind === "text") content.push({ type: "text", text: `ATTACHED FILE TEXT: ${part.label}\n--- start of file ---\n${part.text}\n--- end of file ---` });
    else if (part.kind === "file") content.push({ type: "text", text: `NOT ATTACHED: ${part.label}. This judge is reached through OpenRouter, which is not sent a file as itself.` });
    else {
      content.push({ type: "text", text: `ATTACHED: ${part.label}` });
      content.push({ type: "image_url", image_url: { url: `data:${part.mime};base64,${part.data}` } });
    }
  }
  return content;
}

function kindForStatus(status: number): JudgeErrorKind {
  if (status === 401 || status === 403) return "auth";
  if (status === 402) return "payment";
  if (status === 404) return "not_found";
  if (status === 408) return "timeout";
  if (status === 413) return "too_large";
  if (status === 429) return "rate_limit";
  if (status >= 500) return "server";
  return "bad_request";
}

function retryAfter(headers: Headers): number | undefined {
  const raw = headers.get("retry-after");
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}

function errorText(body: unknown): string {
  const error = (body as { error?: { message?: unknown; metadata?: { raw?: unknown } } } | null)?.error;
  const message = typeof error?.message === "string" ? error.message : "";
  const raw = typeof error?.metadata?.raw === "string" ? error.metadata.raw : "";
  return scrub([message, raw].filter(Boolean).join(" — ").slice(0, 600));
}

export async function generateJson<T>(input: GenerateJsonInput<T>): Promise<GenerateJsonResult<T>> {
  const config = judgeConfig();
  const model = input.model ?? config.model;
  if (config.mock) {
    const value = input.schema.parse(mockJudgeReply(input.jsonSchema.name, input.parts, input.seed ?? 0));
    return { value, usage: { promptTokens: 0, outputTokens: 0, totalTokens: 0 }, costUsd: 0, model: "mock-judge", provider: "mock", latencyMs: 0 };
  }
  if (config.route !== "openrouter") {
    const directKey = directJudgeKey();
    if (!directKey) throw new JudgeError("not_configured", `The judge has no key for its ${config.route} route. Put ${DIRECT_JUDGE[config.route].keyName} in .env.local.`);
    // An OpenRouter model id (maker/model) is not a model id of the maker's own API.
    if (model.includes("/")) throw new JudgeError("not_configured", `BENCH_JUDGE_ROUTE is ${config.route}, and the judge model is "${model}", which is an OpenRouter id. Put the model id as ${config.route}'s own API writes it in BENCH_JUDGE_MODEL.`);
    return generateJsonDirect(input, config, directKey);
  }
  const key = openRouterKey();
  if (!key) throw new JudgeError("not_configured", "The judge has no OpenRouter key. Put OPENROUTER_API_KEY in .env.local.");

  const send = async (structured: boolean): Promise<GenerateJsonResult<T>> => {
    const effort = config.reasoningEffort ? (input.thinkingLevel ? input.thinkingLevel.toLowerCase() : config.reasoningEffort) : null;
    const body: Record<string, unknown> = {
      model,
      messages: [
        { role: "system", content: input.system },
        { role: "user", content: judgeContent(input.parts) },
      ],
      temperature: input.temperature ?? config.temperature,
      max_tokens: input.maxOutputTokens ?? 8192,
      response_format: structured ? { type: "json_schema", json_schema: { name: input.jsonSchema.name, strict: true, schema: input.jsonSchema.schema } } : { type: "json_object" },
      usage: { include: true },
      ...(input.seed !== undefined ? { seed: input.seed } : {}),
      ...(effort ? { reasoning: { effort: effort === "minimal" ? "low" : effort, exclude: true } } : {}),
      ...(config.provider ? { provider: { order: [config.provider], allow_fallbacks: false } } : {}),
    };
    const host = new URL(OPENROUTER_BASE_URL).host;
    const limiter = limiterFor(host);
    if (limiter) await limiter.acquire(host, input.signal);
    const pushBack = (status: number | undefined, retryMs?: number) => {
      if (status !== undefined && kindForStatus(status) === "rate_limit") limiter?.penalize(host, retryMs);
    };
    try {
    const started = Date.now();
    const timeout = AbortSignal.timeout(CALL_TIMEOUT_MS);
    const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await fetch(`${OPENROUTER_BASE_URL}/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "x-title": "Benchmark" },
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      if (input.signal?.aborted) throw error;
      if (timeout.aborted) throw new JudgeError("timeout", `The judge did not answer within ${CALL_TIMEOUT_MS / 1000} seconds.`);
      throw new JudgeError("transport", `The judge could not be reached: ${scrub(error instanceof Error ? error.message : String(error))}`);
    }
    const text = await response.text().catch(() => "");
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* handled below */
    }
    if (!response.ok) {
      const detail = errorText(json) || scrub(text.slice(0, 300));
      pushBack(response.status, retryAfter(response.headers));
      throw new JudgeError(kindForStatus(response.status), `The judge returned HTTP ${response.status}${detail ? `: ${detail}` : ""}`, response.status, retryAfter(response.headers));
    }
    const reply = json as {
      error?: { code?: number };
      model?: string;
      provider?: string;
      choices?: { message?: { content?: unknown; refusal?: unknown }; finish_reason?: string; error?: { message?: string; code?: number } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; cost?: number };
    } | null;
    if (!reply) throw new JudgeError("invalid_output", "The judge's reply was not JSON.");
    if (reply.error) {
      const code = typeof reply.error.code === "number" ? reply.error.code : 500;
      pushBack(code);
      throw new JudgeError(kindForStatus(code), `The judge returned an error: ${errorText(reply) || code}`, code);
    }
    const choice = reply.choices?.[0];
    if (choice?.error) {
      const code = typeof choice.error.code === "number" ? choice.error.code : 500;
      pushBack(code);
      throw new JudgeError(kindForStatus(code), `The judge's provider returned an error: ${scrub(String(choice.error.message ?? code)).slice(0, 400)}`, code);
    }
    if (choice?.finish_reason === "content_filter" || choice?.message?.refusal) throw new JudgeError("refused", "The judge declined to answer.");
    const content = typeof choice?.message?.content === "string" ? choice.message.content : "";
    if (!content.trim()) throw new JudgeError("invalid_output", `The judge returned no text (finish reason: ${choice?.finish_reason ?? "none"}).`);
    let parsed: unknown;
    try {
      const fenced = content.match(/```(?:json)?\s*([\s\S]*?)```/);
      const raw = fenced ? fenced[1]! : content;
      const start = raw.indexOf("{");
      const end = raw.lastIndexOf("}");
      parsed = JSON.parse(start >= 0 && end > start ? raw.slice(start, end + 1) : raw);
    } catch {
      throw new JudgeError("invalid_output", `The judge's answer was not valid JSON (finish reason: ${choice?.finish_reason ?? "none"}).`);
    }
    const checked = input.schema.safeParse(parsed);
    if (!checked.success) throw new JudgeError("invalid_output", "The judge's answer did not have the required fields.");
    const usage = reply.usage ?? {};
    const promptTokens = Number(usage.prompt_tokens) || 0;
    const outputTokens = Number(usage.completion_tokens) || 0;
    limiter?.noteSuccess(host);
    return {
      value: checked.data,
      usage: { promptTokens, outputTokens, totalTokens: Number(usage.total_tokens) || promptTokens + outputTokens },
      costUsd: Number(usage.cost) || 0,
      model: typeof reply.model === "string" ? reply.model : model,
      provider: typeof reply.provider === "string" ? reply.provider : null,
      latencyMs: Date.now() - started,
    };
    } finally {
      limiter?.release(host);
    }
  };

  if (noSchema.has(model)) return send(false);
  try {
    return await send(true);
  } catch (error) {
    // A provider that does not take a JSON schema gets the plain JSON mode, in the same attempt.
    if (error instanceof JudgeError && error.kind === "bad_request" && /response_format|json_schema|structured|schema/i.test(error.message)) {
      noSchema.add(model);
      return send(false);
    }
    throw error;
  }
}
