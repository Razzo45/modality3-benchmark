/**
 * Adapter for the Gemini API, through generateContent.
 *
 * Built from Google's public documentation as read on 26 November 2026, and
 * checked against a stand-in that speaks the same format. Not yet checked against
 * the real API.
 *
 *   POST {base}/models/{model}:streamGenerateContent?alt=sse     when streaming
 *   POST {base}/models/{model}:generateContent                   when not
 *   x-goog-api-key: <key>
 *   base is https://generativelanguage.googleapis.com/v1beta unless changed
 *
 * Google now recommends its newer Interactions API and calls generateContent
 * "legacy", while stating it remains fully supported. generateContent is used here
 * because it keeps nothing on Google's side between calls, which is what a
 * benchmark that resends the whole conversation each time needs.
 *
 * Pictures and files travel inside the request, which Google limits to 20 MB.
 * Anything larger is uploaded with the File API first and sent as a file URI.
 * Uploaded files expire after 48 hours; a URI is reused until then.
 */
import fs from "node:fs";
import { cacheDir } from "@/config";
import { readJson, sha256, sleep, writeJson } from "@/util";
import type { ModelErrorKind } from "./errors";
import { createHttpClient, fileRef, mergeExtra, num, obj, pictureLeftOut, pictureRef, settingsOf, str, TOO_LARGE, WireFailure, type ApiError, type Collected, type Wire } from "./http";
import type { FilePart, ModelClient, ModelRequest, ModelSpec, Part, StopReason } from "./types";

const MB = 1024 * 1024;

type WirePart = { text: string } | { inlineData: { mimeType: string; data: string } } | { fileData: { mimeType: string; fileUri: string } };

/** Below this, a request stays inline. Above it, files go through the File API. Google documents 20 MB. */
const INLINE_BYTES = 20 * 1024 * 1024;
const FILE_TTL_MS = 46 * 60 * 60 * 1000;

function partBytes(part: FilePart): number {
  return part.data ? part.data.length : Math.ceil((part.bytes * 4) / 3);
}

function geminiPart(part: Part, sendImages: boolean, forRecord: boolean): WirePart | null {
  if (part.type === "text") return part.text ? { text: part.text } : null;
  if (part.type === "image") {
    if (!sendImages) return { text: pictureLeftOut(part) };
    return { inlineData: { mimeType: part.mime, data: forRecord ? pictureRef(part) : part.data } };
  }
  if (part.uri) return { fileData: { mimeType: part.mime, fileUri: part.uri } };
  if (!sendImages && part.mime.startsWith("image/")) return { text: pictureLeftOut({ type: "image", mime: part.mime, data: "", label: part.label }) };
  const data = forRecord ? fileRef(part) : (part.data ?? "");
  return { inlineData: { mimeType: part.mime, data } };
}

export function buildGeminiBody(spec: ModelSpec, request: ModelRequest, forRecord = false): Record<string, unknown> {
  const s = settingsOf(spec, request);
  const contents: Array<{ role: "user" | "model"; parts: WirePart[] }> = [];
  for (const turn of request.turns) {
    if (turn.role === "assistant") {
      contents.push({ role: "model", parts: [{ text: turn.parts.map((part) => (part.type === "text" ? part.text : "")).join("") }] });
      continue;
    }
    const parts = turn.parts.map((part) => geminiPart(part, s.sendImages, forRecord)).filter((part): part is WirePart => part !== null);
    contents.push({ role: "user", parts: parts.length ? parts : [{ text: "" }] });
  }
  const thinking = {
    ...(s.thinkingLevel ? { thinkingLevel: s.thinkingLevel } : {}),
    ...(s.thinkingBudget !== null ? { thinkingBudget: s.thinkingBudget } : {}),
  };
  return mergeExtra(
    {
      ...(request.system.trim() ? { systemInstruction: { parts: [{ text: request.system }] } } : {}),
      contents,
      generationConfig: {
        maxOutputTokens: request.maxOutputTokens ?? s.maxOutputTokens,
        ...(s.temperature !== null ? { temperature: s.temperature } : {}),
        ...(request.json && s.jsonMode ? { responseMimeType: "application/json" } : {}),
        ...(Object.keys(thinking).length ? { thinkingConfig: thinking } : {}),
      },
    },
    s.extraBody,
  );
}

/** "32s" or "1.5s", as Google writes a wait. */
function seconds(value: unknown): number | undefined {
  const match = typeof value === "string" ? value.match(/^([0-9.]+)s$/) : null;
  const n = match ? Number(match[1]) : NaN;
  return Number.isFinite(n) ? Math.min(120_000, Math.round(n * 1000)) : undefined;
}

/**
 * {"error": {"code": 400, "message", "status": "INVALID_ARGUMENT", "details": [...]}}
 * The newer form carries a word in "code" and no "status". A streamed reply that is
 * not server-sent events wraps the same object in a list.
 */
function readError(value: unknown): ApiError | null {
  const first = Array.isArray(value) ? value[0] : value;
  const inner = obj(obj(first).error);
  if (!Object.keys(inner).length) return null;
  const details = Array.isArray(inner.details) ? inner.details.map(obj) : [];
  const reason = details.map((detail) => str(detail.reason)).find(Boolean) ?? null;
  const retryAfterMs = details.map((detail) => seconds(detail.retryDelay)).find((ms) => ms !== undefined);
  return {
    message: str(inner.message) ?? "",
    type: typeof inner.status === "string" ? inner.status : typeof inner.code === "string" ? inner.code : null,
    code: reason,
    requestId: null,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}

function errorOf(body: string): ApiError {
  try {
    return readError(JSON.parse(body)) ?? { message: "", type: null, code: null, requestId: null };
  } catch {
    return { message: "", type: null, code: null, requestId: null };
  }
}

function kindOf(status: number | undefined, error: Pick<ApiError, "message" | "type" | "code">): ModelErrorKind {
  const words = `${error.type ?? ""} ${error.code ?? ""} ${error.message}`;
  // A wrong key is answered 400 by this API, not 401.
  if (status === 401 || status === 403 || /API[ _]KEY[ _]INVALID|API key not valid|API key expired|UNAUTHENTICATED|PERMISSION_DENIED/i.test(words)) return "auth";
  if (status === 402 || /payment_required/i.test(words)) return "payment";
  if (status === 404 || /NOT_FOUND/.test(words)) return "not_found";
  if (status === 408 || status === 504 || /DEADLINE_EXCEEDED/.test(words)) return "timeout";
  if (status === 413) return "too_large";
  if (status === 429 || /RESOURCE_EXHAUSTED/.test(words)) return "rate_limit";
  if ((status !== undefined && status >= 500) || /UNAVAILABLE|INTERNAL/.test(words)) return "transport";
  if (/FAILED_PRECONDITION/i.test(words) && /billing|credit/i.test(words)) return "payment";
  if (TOO_LARGE.test(error.message) || /payload size/i.test(error.message)) return "too_large";
  return status === undefined ? "transport" : "bad_request";
}

function take(chunk: Record<string, unknown>, into: Collected): void {
  const error = readError(chunk);
  if (error) {
    const status = Number(obj(chunk.error).code);
    throw new WireFailure(kindOf(Number.isFinite(status) ? status : undefined, error), error, Number.isFinite(status) ? status : undefined);
  }
  if (typeof chunk.modelVersion === "string") into.model = chunk.modelVersion;
  if (chunk.usageMetadata) into.usage = obj(chunk.usageMetadata);
  const blocked = str(obj(chunk.promptFeedback).blockReason);
  if (blocked) {
    into.refusal = blocked;
    into.rawStop = `blockReason: ${blocked}`;
    into.done = true;
  }
  const candidate = Array.isArray(chunk.candidates) ? obj(chunk.candidates[0]) : null;
  if (!candidate) return;
  const parts = obj(candidate.content).parts;
  if (Array.isArray(parts)) {
    for (const part of parts) {
      const piece = obj(part);
      // A part marked as a thought is the model's reasoning summary, not its answer.
      if (typeof piece.text === "string" && piece.thought !== true) into.text += piece.text;
    }
  }
  if (typeof candidate.finishReason === "string") {
    into.rawStop = candidate.finishReason;
    into.done = true;
  }
}

/** Finish reasons that mean the reply was held back, not finished. */
const HELD_BACK = new Set(["SAFETY", "RECITATION", "LANGUAGE", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY", "IMAGE_PROHIBITED_CONTENT", "IMAGE_RECITATION", "CONTENT_BLOCKED"]);
/** Finish reasons that mean the generation itself went wrong. Another attempt can succeed. */
const WENT_WRONG = new Set(["OTHER", "MALFORMED_RESPONSE", "MALFORMED_FUNCTION_CALL", "UNEXPECTED_TOOL_CALL", "IMAGE_OTHER", "NO_IMAGE"]);

function finish(into: Collected): ReturnType<Wire["finish"]> {
  if (!into.done || into.rawStop === null) {
    throw new WireFailure("transport", { message: "The reply ended before the API said it was complete (no finishReason arrived).", type: null, code: null });
  }
  const raw = into.rawStop.toUpperCase();
  let stop: StopReason = "stop";
  // CONTINUATION: the per-request output limit was reached and the API offers to go on. The harness goes on by itself.
  if (raw === "MAX_TOKENS" || raw === "CONTINUATION") stop = "length";
  else if (HELD_BACK.has(raw) || raw.startsWith("BLOCKREASON")) stop = "refused";
  else if (raw === "MISSING_THOUGHT_SIGNATURE") {
    throw new WireFailure("bad_request", { message: "The API ended the reply with finishReason MISSING_THOUGHT_SIGNATURE: it wants the model's earlier thinking sent back with the conversation, which this adapter does not do.", type: into.rawStop, code: null });
  } else if (WENT_WRONG.has(raw) && !into.text.trim()) {
    throw new WireFailure("transport", { message: `The API ended the reply with finishReason ${into.rawStop} and no text.`, type: into.rawStop, code: null });
  }
  const u = into.usage ?? {};
  const thoughts = num(u.thoughtsTokenCount);
  const inputTokens = num(u.promptTokenCount);
  // candidatesTokenCount leaves thinking out, so the two are added to give everything the model generated.
  const outputTokens = num(u.candidatesTokenCount) + thoughts;
  return {
    stop,
    usage: { inputTokens, outputTokens, reasoningTokens: thoughts, cachedTokens: num(u.cachedContentTokenCount), totalTokens: num(u.totalTokenCount) || inputTokens + outputTokens },
    costUsd: null,
  };
}

interface StoredFile {
  uri: string;
  at: number;
}

function uriCache(): Record<string, StoredFile> {
  return readJson<Record<string, StoredFile>>(cacheFile()) ?? {};
}

function cacheFile(): string {
  return `${cacheDir()}/gemini-file-uris.json`;
}

function fileKey(part: FilePart): string {
  if (part.data) return sha256(part.data).slice(0, 32);
  const stat = fs.statSync(part.path!);
  return sha256(`${part.path}:${stat.size}:${stat.mtimeMs}`).slice(0, 32);
}

function fileBytes(part: FilePart): Buffer {
  return part.data ? Buffer.from(part.data, "base64") : fs.readFileSync(part.path!);
}

/** Upload one file and return its URI. Reuses a URI from the last 46 hours. */
async function uploadFile(spec: ModelSpec, key: string, part: FilePart, signal?: AbortSignal): Promise<string> {
  const keyOf = fileKey(part);
  const cached = uriCache()[keyOf];
  if (cached && Date.now() - cached.at < FILE_TTL_MS) return cached.uri;
  const base = spec.baseUrl.replace(/\/+$/, "");
  const url = new URL(base);
  const bytes = fileBytes(part);
  const start = await fetch(`${url.origin}/upload${url.pathname}/files`, {
    method: "POST",
    headers: {
      "x-goog-api-key": key,
      "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": String(bytes.length),
      "X-Goog-Upload-Header-Content-Type": part.mime,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ file: { display_name: part.filename.slice(0, 200) } }),
    signal,
  });
  const session = start.headers.get("x-goog-upload-url");
  if (!start.ok || !session) {
    const text = (await start.text().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 300);
    throw new Error(`The Gemini File API did not start an upload (${start.status}${text ? `: ${text}` : ""}).`);
  }
  const put = await fetch(session, {
    method: "POST",
    headers: { "Content-Length": String(bytes.length), "X-Goog-Upload-Offset": "0", "X-Goog-Upload-Command": "upload, finalize", "Content-Type": part.mime },
    body: new Uint8Array(bytes),
    signal,
  });
  const raw = await put.text();
  if (!put.ok) throw new Error(`The Gemini File API refused the upload (${put.status}: ${raw.replace(/\s+/g, " ").trim().slice(0, 300)}).`);
  let file = obj(obj(JSON.parse(raw)).file);
  const name = str(file.name);
  if (!name) throw new Error(`The Gemini File API answered without a file name for ${part.filename}.`);
  const deadline = Date.now() + 3 * 60_000;
  while (str(file.state) === "PROCESSING" && Date.now() < deadline) {
    await sleep(2000, signal);
    const got = await fetch(`${base}/${name}`, { headers: { "x-goog-api-key": key }, signal });
    file = obj(obj(JSON.parse(await got.text())).file);
  }
  const uri = str(file.uri);
  if (!uri || str(file.state) === "FAILED") throw new Error(`The Gemini File API did not accept ${part.filename}${str(file.state) ? ` (${str(file.state)})` : ""}.`);
  const all = uriCache();
  all[keyOf] = { uri, at: Date.now() };
  writeJson(cacheFile(), all);
  return uri;
}

/** Upload files until the inline request is under 20 MB. Small files stay inline. */
async function stageFiles(spec: ModelSpec, request: ModelRequest, getKey: () => string): Promise<ModelRequest> {
  const files = request.turns.flatMap((turn) => turn.parts.filter((part): part is FilePart => part.type === "file" && !part.uri));
  const inline = files.reduce((sum, part) => sum + partBytes(part), 0);
  if (inline <= INLINE_BYTES) return request;
  const key = getKey();
  const uris = new Map<FilePart, string>();
  const order = [...files].sort((a, b) => partBytes(b) - partBytes(a));
  let left = inline;
  for (const part of order) {
    if (left <= INLINE_BYTES) break;
    uris.set(part, await uploadFile(spec, key, part, request.signal));
    left -= partBytes(part);
  }
  return {
    ...request,
    turns: request.turns.map((turn) => ({
      ...turn,
      parts: turn.parts.map((part) => (part.type === "file" && uris.has(part) ? { ...part, uri: uris.get(part), data: undefined } : part)),
    })),
  };
}

export function createGeminiClient(spec: ModelSpec, getKey: () => string): ModelClient {
  const s = settingsOf(spec);
  const model = encodeURIComponent(spec.modelId.replace(/^models\//, ""));
  const http = createHttpClient(spec, getKey, {
    url: `${spec.baseUrl.replace(/\/+$/, "")}/models/${model}:${s.stream ? "streamGenerateContent?alt=sse" : "generateContent"}`,
    headers: (key) => ({ "x-goog-api-key": key }),
    body: (request, forRecord) => buildGeminiBody(spec, request, forRecord),
    limits: { requestBytes: 20 * MB, images: 3600, source: "Google's documented limits for pictures sent inside a Gemini request" },
    errorOf,
    kindFor: (status, error) => kindOf(status, error),
    take,
    finish,
  });
  return {
    spec,
    describe: (request) => http.describe(request),
    call: async (request) => http.call(await stageFiles(spec, request, getKey)),
  };
}
