/**
 * Adapter for any API that speaks OpenAI Chat Completions: OpenRouter and most
 * other vendors, through a base URL.
 *
 * Request limits differ by vendor, so none is checked here.
 */
import fs from "node:fs";
import type { ModelErrorKind } from "./errors";
import { createHttpClient, fileRef, mergeExtra, num, obj, pictureLeftOut, pictureRef, settingsOf, str, TOO_LARGE, WireFailure, type ApiError, type Collected, type Wire } from "./http";
import type { FilePart, ModelClient, ModelRequest, ModelSpec, Part, StopReason } from "./types";

type WirePiece =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } }
  | { type: "file"; file: { filename: string; file_data: string } }
  | { type: "video_url"; video_url: { url: string } }
  | { type: "input_audio"; input_audio: { data: string; format: string } };
type WireContent = string | WirePiece[];

function base64Of(part: FilePart): string {
  return part.data ?? (part.path ? fs.readFileSync(part.path).toString("base64") : "");
}

function filePiece(part: FilePart, forRecord: boolean): WirePiece {
  if (part.mime.startsWith("video/")) {
    return { type: "video_url", video_url: { url: forRecord ? fileRef(part) : `data:${part.mime};base64,${base64Of(part)}` } };
  }
  if (part.mime.startsWith("audio/")) {
    const format = part.mime === "audio/mpeg" ? "mp3" : part.mime === "audio/wav" || part.mime === "audio/x-wav" ? "wav" : (part.filename.split(".").pop() ?? "wav");
    return { type: "input_audio", input_audio: { data: forRecord ? fileRef(part) : base64Of(part), format } };
  }
  return { type: "file", file: { filename: part.filename, file_data: forRecord ? fileRef(part) : `data:${part.mime};base64,${base64Of(part)}` } };
}

function wireParts(parts: Part[], sendImages: boolean, forRecord: boolean): WireContent {
  return parts.map((part): WirePiece => {
    if (part.type === "text") return { type: "text", text: part.text };
    if (part.type === "file") return filePiece(part, forRecord);
    if (!sendImages) return { type: "text", text: pictureLeftOut(part) };
    return { type: "image_url", image_url: { url: forRecord ? pictureRef(part) : `data:${part.mime};base64,${part.data}` } };
  });
}

export function buildBody(spec: ModelSpec, request: ModelRequest, forRecord = false): Record<string, unknown> {
  const s = settingsOf(spec, request);
  const messages: Array<{ role: string; content: WireContent }> = [];
  if (request.system.trim()) messages.push({ role: "system", content: request.system });
  for (const turn of request.turns) {
    if (turn.role === "assistant") {
      messages.push({ role: "assistant", content: turn.parts.map((part) => (part.type === "text" ? part.text : "")).join("") });
    } else {
      messages.push({ role: "user", content: wireParts(turn.parts, s.sendImages, forRecord) });
    }
  }
  const namesJson = /json/i.test(request.system) || request.turns.some((turn) => turn.parts.some((part) => part.type === "text" && /json/i.test(part.text)));
  // OpenRouter parses a PDF with its own engine unless told not to, and the default can be a paid OCR pass. Native means the model receives the file.
  let host = "";
  try {
    host = new URL(spec.baseUrl).host;
  } catch {
    host = "";
  }
  const openRouterPdf = /openrouter\.ai$/i.test(host) && request.turns.some((turn) => turn.parts.some((part) => part.type === "file" && part.mime === "application/pdf"));
  return mergeExtra(
    {
      model: spec.modelId,
      messages,
      ...(openRouterPdf ? { plugins: [{ id: "file-parser", pdf: { engine: "native" } }] } : {}),
      stream: s.stream,
      ...(s.stream ? { stream_options: { include_usage: true } } : {}),
      [s.maxTokensField]: request.maxOutputTokens ?? s.maxOutputTokens,
      ...(s.temperature !== null ? { temperature: s.temperature } : {}),
      ...(s.reasoningEffort ? { reasoning_effort: s.reasoningEffort } : {}),
      // OpenAI refuses json_object unless a message holds the word "json", so without the word the mode is left off.
      ...(request.json && s.jsonMode && namesJson ? { response_format: { type: "json_object" } } : {}),
    },
    s.extraBody,
  );
}

function stopReason(raw: string | null | undefined): StopReason {
  const value = String(raw ?? "").toLowerCase();
  if (value === "length" || value === "max_tokens" || value === "max_output_tokens") return "length";
  if (value === "content_filter" || value === "refusal" || value === "safety") return "refused";
  if (value === "error") return "error";
  return "stop";
}

/** Codes OpenAI and OpenRouter use for an account out of credit. Waiting does not help. */
const OUT_OF_CREDIT = /insufficient_quota|credit_balance_exhausted|spend_limit_exceeded|usage_limit_exceeded/;

export function openAiKind(status: number, error: Pick<ApiError, "message" | "type" | "code">): ModelErrorKind {
  if (status === 401 || status === 403) return "auth";
  if (status === 402) return "payment";
  if (status === 404) return "not_found";
  if (status === 408) return "timeout";
  if (status === 413) return "too_large";
  if (status === 429) return OUT_OF_CREDIT.test(`${error.type ?? ""} ${error.code ?? ""}`) ? "payment" : "rate_limit";
  if (status >= 500) return "transport";
  if (error.code === "context_length_exceeded" || TOO_LARGE.test(error.message)) return "too_large";
  return "bad_request";
}

/** OpenAI's error body: {"error": {"message", "type", "param", "code"}}. Some vendors send {"error": "text"} or {"message": "text"}. */
export function openAiError(body: string, headers: Headers): ApiError {
  const requestId = headers.get("x-request-id") ?? headers.get("request-id");
  try {
    const parsed = obj(JSON.parse(body));
    const inner = obj(parsed.error);
    const message = typeof parsed.error === "string" ? parsed.error : (str(inner.message) ?? str(parsed.message) ?? "");
    return { message, type: typeof inner.type === "string" ? inner.type : null, code: str(inner.code), requestId };
  } catch {
    return { message: "", type: null, code: null, requestId };
  }
}

function take(chunk: Record<string, unknown>, into: Collected): void {
  if (chunk.error) {
    const err = obj(chunk.error);
    const code = Number(err.code);
    const message = typeof err.message === "string" ? err.message : JSON.stringify(chunk.error).slice(0, 400);
    const error = { message, type: typeof err.type === "string" ? err.type : null, code: str(err.code) };
    const status = Number.isFinite(code) && code >= 400 ? code : undefined;
    throw new WireFailure(status ? openAiKind(status, error) : "transport", error, status);
  }
  if (typeof chunk.model === "string") into.model = chunk.model;
  if (typeof chunk.provider === "string") into.provider = chunk.provider;
  if (chunk.usage) into.usage = obj(chunk.usage);
  const choice = Array.isArray(chunk.choices) ? (chunk.choices[0] as Record<string, unknown> | undefined) : undefined;
  if (!choice) return;
  const body = obj(choice.delta ?? choice.message);
  if (typeof body.content === "string") into.text += body.content;
  else if (Array.isArray(body.content)) {
    for (const piece of body.content) {
      if (piece && typeof piece === "object" && typeof (piece as { text?: unknown }).text === "string") into.text += (piece as { text: string }).text;
    }
  }
  if (typeof body.refusal === "string") into.refusal += body.refusal;
  if (typeof choice.finish_reason === "string") into.rawStop = choice.finish_reason;
}

function finish(into: Collected): ReturnType<Wire["finish"]> {
  const stop = into.refusal && !into.text.trim() ? "refused" : stopReason(into.rawStop);
  if (stop === "error") throw new WireFailure("transport", { message: "The API ended the reply with an error.", type: null, code: null });
  const u = into.usage ?? {};
  const inputTokens = num(u.prompt_tokens);
  const outputTokens = num(u.completion_tokens);
  return {
    stop,
    usage: {
      inputTokens,
      outputTokens,
      reasoningTokens: num(obj(u.completion_tokens_details).reasoning_tokens),
      cachedTokens: num(obj(u.prompt_tokens_details).cached_tokens),
      totalTokens: num(u.total_tokens) || inputTokens + outputTokens,
    },
    costUsd: typeof u.cost === "number" && Number.isFinite(u.cost) ? u.cost : null,
  };
}

export function createOpenAiCompatibleClient(spec: ModelSpec, getKey: () => string): ModelClient {
  return createHttpClient(spec, getKey, {
    url: `${spec.baseUrl.replace(/\/+$/, "")}/chat/completions`,
    headers: (key) => ({ authorization: `Bearer ${key}` }),
    body: (request, forRecord) => buildBody(spec, request, forRecord),
    limits: null,
    errorOf: openAiError,
    kindFor: openAiKind,
    take,
    finish,
  });
}
