/**
 * Adapter for Anthropic's Messages API.
 *
 * Built from Anthropic's public documentation as read on 26 November 2026, checked
 * against a stand-in that speaks the same format, and run live through OpenRouter's
 * Messages endpoint with an Anthropic model. Not yet called at api.anthropic.com itself.
 *
 *   POST {base}/messages          base is https://api.anthropic.com/v1 unless changed
 *   x-api-key: <key>
 *   anthropic-version: <the version entered in the run form>
 *
 * The API has no plain "answer in JSON" switch, so none is sent: the harness's
 * instructions ask for JSON in words, as they do for every model.
 */
import fs from "node:fs";
import type { ModelErrorKind } from "./errors";
import { createHttpClient, fileRef, mergeExtra, num, obj, pictureLeftOut, pictureRef, settingsOf, str, TOO_LARGE, WireFailure, type ApiError, type Collected, type Wire } from "./http";
import { ANTHROPIC_FILES_BETA, stageByFileId } from "./fileUploads";
import type { FilePart, ModelClient, ModelRequest, ModelSpec, StopReason } from "./types";

const MB = 1024 * 1024;

type Block =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } | { type: "file"; file_id: string } }
  | { type: "document"; source: { type: "base64"; media_type: "application/pdf"; data: string } | { type: "file"; file_id: string } };

function marked<T extends Record<string, unknown>>(block: T, cache: boolean | undefined): T {
  return cache ? { ...block, cache_control: { type: "ephemeral" } } : block;
}

function pdfData(part: FilePart, forRecord: boolean): string {
  if (forRecord) return fileRef(part);
  return part.data ?? (part.path ? fs.readFileSync(part.path).toString("base64") : "");
}

export function buildAnthropicBody(spec: ModelSpec, request: ModelRequest, forRecord = false): Record<string, unknown> {
  const s = settingsOf(spec, request);
  const messages: Array<{ role: "user" | "assistant"; content: string | Block[] }> = [];
  for (const turn of request.turns) {
    if (turn.role === "assistant") {
      messages.push({ role: "assistant", content: turn.parts.map((part) => (part.type === "text" ? part.text : "")).join("") });
      continue;
    }
    const content: Block[] = [];
    for (const part of turn.parts) {
      // The API rejects an empty text block.
      if (part.type === "text") {
        if (part.text) content.push(marked({ type: "text", text: part.text }, part.cache));
      } else if (part.type === "file" && part.mime === "application/pdf") {
        // A PDF uploaded to the Files API is named by its id.
        content.push(marked({ type: "document", source: part.uri ? { type: "file", file_id: part.uri } : { type: "base64", media_type: "application/pdf", data: pdfData(part, forRecord) } }, part.cache));
      } else if (part.type === "file") content.push(marked({ type: "text", text: `[file not sent as itself: ${part.label}]` }, part.cache));
      else if (!s.sendImages) content.push(marked({ type: "text", text: pictureLeftOut(part) }, part.cache));
      else if (part.uri) content.push(marked({ type: "image", source: { type: "file", file_id: part.uri } }, part.cache));
      else content.push(marked({ type: "image", source: { type: "base64", media_type: part.mime, data: forRecord ? pictureRef(part) : part.data } }, part.cache));
    }
    messages.push({ role: "user", content });
  }
  return mergeExtra(
    {
      model: spec.modelId,
      // A hard limit on thinking and text together.
      max_tokens: request.maxOutputTokens ?? s.maxOutputTokens,
      // The system text is the same on every call of a step, so Anthropic can cache it.
      ...(request.system.trim() ? { system: [marked({ type: "text", text: request.system }, true)] } : {}),
      messages,
      stream: s.stream,
      ...(s.temperature !== null ? { temperature: s.temperature } : {}),
      ...(s.thinkingType ? { thinking: { type: s.thinkingType, ...(s.thinkingBudget !== null ? { budget_tokens: s.thinkingBudget } : {}) } } : {}),
      ...(s.reasoningEffort ? { output_config: { effort: s.reasoningEffort } } : {}),
    },
    s.extraBody,
  );
}

const KIND_BY_TYPE: Record<string, ModelErrorKind> = {
  authentication_error: "auth",
  permission_error: "auth",
  billing_error: "payment",
  not_found_error: "not_found",
  request_too_large: "too_large",
  rate_limit_error: "rate_limit",
  timeout_error: "timeout",
  api_error: "transport",
  overloaded_error: "transport",
};

function kindOf(status: number | undefined, error: Pick<ApiError, "message" | "type">): ModelErrorKind {
  const byType = error.type ? KIND_BY_TYPE[error.type] : undefined;
  if (byType) return byType;
  if (status === 401 || status === 403) return "auth";
  if (status === 402) return "payment";
  if (status === 404) return "not_found";
  if (status === 408 || status === 504) return "timeout";
  if (status === 413) return "too_large";
  if (status === 429) return "rate_limit";
  if (status !== undefined && status >= 500) return "transport";
  // A spending limit and an empty balance both arrive as invalid_request_error.
  if (/credit balance|spend(ing)? limit|billing/i.test(error.message)) return "payment";
  if (TOO_LARGE.test(error.message)) return "too_large";
  return status === undefined ? "transport" : "bad_request";
}

/** {"type": "error", "error": {"type", "message"}, "request_id"} */
function errorOf(body: string, headers: Headers): ApiError {
  const fromHeader = headers.get("request-id");
  try {
    const parsed = obj(JSON.parse(body));
    const inner = obj(parsed.error);
    return { message: str(inner.message) ?? "", type: typeof inner.type === "string" ? inner.type : null, code: null, requestId: str(parsed.request_id) ?? fromHeader };
  } catch {
    return { message: "", type: null, code: null, requestId: fromHeader };
  }
}

function textOfBlocks(blocks: unknown): string {
  if (!Array.isArray(blocks)) return "";
  return blocks.map((block) => (obj(block).type === "text" ? (str(obj(block).text) ?? "") : "")).join("");
}

function take(chunk: Record<string, unknown>, into: Collected): void {
  switch (chunk.type) {
    case "message_start": {
      const message = obj(chunk.message);
      if (typeof message.model === "string") into.model = message.model;
      into.usage = { ...into.usage, ...obj(message.usage) };
      return;
    }
    case "content_block_start": {
      const block = obj(chunk.content_block);
      if (block.type === "text" && typeof block.text === "string") into.text += block.text;
      return;
    }
    case "content_block_delta": {
      const delta = obj(chunk.delta);
      // Thinking, signatures and tool input are other kinds of delta, and are not part of the answer.
      if (delta.type === "text_delta" && typeof delta.text === "string") into.text += delta.text;
      return;
    }
    case "message_delta": {
      const delta = obj(chunk.delta);
      if (typeof delta.stop_reason === "string") into.rawStop = delta.stop_reason;
      into.usage = { ...into.usage, ...obj(chunk.usage) };
      return;
    }
    case "message_stop":
      into.done = true;
      return;
    case "error": {
      const inner = obj(chunk.error);
      const error = { message: str(inner.message) ?? "The API reported an error.", type: typeof inner.type === "string" ? inner.type : null, code: null };
      throw new WireFailure(kindOf(undefined, error), error);
    }
    case "message": {
      // The whole reply, when it is not streamed.
      if (typeof chunk.model === "string") into.model = chunk.model;
      into.text += textOfBlocks(chunk.content);
      if (typeof chunk.stop_reason === "string") into.rawStop = chunk.stop_reason;
      into.usage = obj(chunk.usage);
      into.done = true;
      return;
    }
    default:
  }
}

function stopReason(raw: string): StopReason {
  // model_context_window_exceeded: the reply stopped because the context filled up, which is a cut-off reply too.
  // pause_turn: the API paused a long turn and expects to be asked to go on.
  if (raw === "max_tokens" || raw === "model_context_window_exceeded" || raw === "pause_turn") return "length";
  if (raw === "refusal") return "refused";
  return "stop";
}

function finish(into: Collected): ReturnType<Wire["finish"]> {
  if (!into.done || into.rawStop === null) {
    throw new WireFailure("transport", { message: "The reply ended before the API said it was complete (no stop reason arrived).", type: null, code: null });
  }
  const u = into.usage ?? {};
  const cached = num(u.cache_read_input_tokens);
  const inputTokens = num(u.input_tokens) + num(u.cache_creation_input_tokens) + cached;
  const outputTokens = num(u.output_tokens);
  return {
    stop: stopReason(into.rawStop),
    // The API counts thinking inside output_tokens and does not report it apart.
    usage: { inputTokens, outputTokens, reasoningTokens: 0, cachedTokens: cached, totalTokens: inputTokens + outputTokens },
    // Anthropic reports no cost. A reseller that speaks this format may.
    costUsd: typeof u.cost === "number" ? u.cost : null,
  };
}

export function createAnthropicClient(spec: ModelSpec, getKey: () => string): ModelClient {
  const s = settingsOf(spec);
  const named = (request: ModelRequest) => request.turns.some((turn) => turn.parts.some((part) => part.type !== "text" && part.uri));
  // Pictures and PDFs are what the Messages API takes by file id.
  const stage = (request: ModelRequest) => stageByFileId("anthropic", spec, request, getKey, (part) => part.type === "image" || (part.type === "file" && part.mime === "application/pdf"));
  const http = createHttpClient(spec, getKey, {
    url: `${spec.baseUrl.replace(/\/+$/, "")}/messages`,
    // A request that names an uploaded file must carry the Files API's beta header.
    headers: (key, request) => ({ "x-api-key": key, "anthropic-version": s.anthropicVersion, ...(named(request) ? { "anthropic-beta": ANTHROPIC_FILES_BETA } : {}) }),
    body: (request, forRecord) => buildAnthropicBody(spec, request, forRecord),
    limits: {
      requestBytes: 128 * MB,
      // 100 for a model with a 200,000-token context window. The API says so itself when that applies.
      images: 600,
      imageSide: 8000,
      manyImages: { over: 20, side: 3000 },
      source: "Anthropic's documented limits for the Messages API",
    },
    errorOf,
    kindFor: (status, error) => kindOf(status, error),
    noRetry: (headers) => headers.get("x-should-retry") === "false",
    take,
    finish,
  });
  return { spec, describe: (request) => http.describe(request), call: async (request) => http.call(await stage(request)), stage };
}
