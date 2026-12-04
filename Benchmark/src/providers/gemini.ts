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
 * A video, a sound, a large PDF and any large file are uploaded with the File API first and
 * sent as a file URI; the rule is in src/providers/fileStore.ts. Uploaded files expire after
 * 48 hours; a URI is reused until then.
 */
import { sleep } from "@/util";
import { attachmentsOf, fileBytes, nameOf, said, toUpload, uploadName, UploadError, uploadOnce, withRefs, type Attachment, type StoredFile } from "./fileStore";
import type { ModelErrorKind } from "./errors";
import { createHttpClient, fileRef, mergeExtra, num, obj, pictureLeftOut, pictureRef, settingsOf, str, TOO_LARGE, WireFailure, type ApiError, type Collected, type Wire } from "./http";
import type { FilePart, ImagePart, ModelClient, ModelRequest, ModelSpec, Part, StopReason } from "./types";

const MB = 1024 * 1024;

type WirePart = { text: string } | { inlineData: { mimeType: string; data: string } } | { fileData: { mimeType: string; fileUri: string } };

/** How long Google may take to make an uploaded file ready. A long video takes minutes. */
const PROCESSING_WAIT_MS = 20 * 60_000;
/** Google deletes an uploaded file after 48 hours. An address is used for 46. */
const FILE_TTL_MS = 46 * 60 * 60 * 1000;

function geminiPart(part: Part, sendImages: boolean, forRecord: boolean): WirePart | null {
  if (part.type === "text") return part.text ? { text: part.text } : null;
  if (part.type === "image") {
    if (!sendImages) return { text: pictureLeftOut(part) };
    if (part.uri) return { fileData: { mimeType: part.mime, fileUri: part.uri } };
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

/** The file as Google describes it. An upload answers {"file": {...}}; asking about a file answers the file itself. */
function fileOf(raw: string): Record<string, unknown> {
  const body = obj(JSON.parse(raw));
  return body.file && typeof body.file === "object" ? obj(body.file) : body;
}

/**
 * Upload one file to Google's File API and return its address. An address from the last 46 hours
 * is used again after Google confirms the file is still there. `baseUrl` is the API's base.
 */
export async function uploadGeminiFile(baseUrl: string, key: string, part: Attachment, signal?: AbortSignal): Promise<{ uri: string; mime: string }> {
  const base = baseUrl.replace(/\/+$/, "");
  const stored = await uploadOnce({
    store: "gemini",
    baseUrl: base,
    key,
    part,
    ttlMs: FILE_TTL_MS,
    signal,
    alive: async (file) => {
      if (!file.name) return null;
      const got = await fetch(`${base}/${file.name}`, { headers: { "x-goog-api-key": key }, signal });
      if (got.status === 403 || got.status === 404) return false;
      if (!got.ok) return null;
      const state = str(fileOf(await got.text()).state);
      return !state || state === "ACTIVE";
    },
    upload: () => sendToGoogle(base, key, part, signal),
  });
  return { uri: stored.ref, mime: stored.mime ?? part.mime };
}

async function sendToGoogle(base: string, key: string, part: Attachment, signal?: AbortSignal): Promise<{ ref: string; mime: string; name: string }> {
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
    body: JSON.stringify({ file: { display_name: uploadName(nameOf(part), part.mime) } }),
    signal,
  });
  const session = start.headers.get("x-goog-upload-url");
  if (!start.ok || !session) {
    const text = said(await start.text().catch(() => ""));
    throw new UploadError(`The Gemini File API did not start an upload (${start.status}${text ? `: ${text}` : ""}).`, start.status);
  }
  const put = await fetch(session, {
    method: "POST",
    headers: { "Content-Length": String(bytes.length), "X-Goog-Upload-Offset": "0", "X-Goog-Upload-Command": "upload, finalize", "Content-Type": part.mime },
    body: new Uint8Array(bytes),
    signal,
  });
  const raw = await put.text();
  if (!put.ok) throw new UploadError(`The Gemini File API refused the upload (${put.status}: ${said(raw)}).`, put.status);
  let file = fileOf(raw);
  const name = str(file.name);
  if (!name) throw new UploadError(`The Gemini File API answered without a file name for ${nameOf(part)}.`);
  // The address is given with the upload. Asking about the file afterwards may not repeat it.
  let uri = str(file.uri);
  const deadline = Date.now() + PROCESSING_WAIT_MS;
  while (str(file.state) === "PROCESSING" && Date.now() < deadline) {
    await sleep(3000, signal);
    const got = await fetch(`${base}/${name}`, { headers: { "x-goog-api-key": key }, signal });
    const text = await got.text();
    if (!got.ok) throw new UploadError(`The Gemini File API could not say whether ${nameOf(part)} is ready (${got.status}: ${said(text)}).`, got.status);
    file = fileOf(text);
    uri = str(file.uri) ?? uri;
  }
  const state = str(file.state);
  if (state === "PROCESSING") throw new UploadError(`The Gemini File API was still preparing ${nameOf(part)} after ${Math.round(PROCESSING_WAIT_MS / 60_000)} minutes.`);
  if (!uri || state === "FAILED") {
    const why = str(obj(file.error).message);
    throw new UploadError(`The Gemini File API did not accept ${nameOf(part)}${state ? ` (state ${state})` : ""}${why ? `: ${why}` : ""}.`);
  }
  return { ref: uri, mime: str(file.mimeType) ?? part.mime, name };
}

/** Upload what the shared rule says to upload (src/providers/fileStore.ts). The rest stays inside the request. */
async function stageFiles(spec: ModelSpec, request: ModelRequest, getKey: () => string): Promise<ModelRequest> {
  // Pictures count too: a task's attached pictures, sent at their own size, can pass the limit by themselves.
  const sendImages = settingsOf(spec, request).sendImages;
  const chosen = toUpload(attachmentsOf(request, (part) => part.type === "file" || sendImages), request.uploadAll);
  if (!chosen.length) return request;
  const key = getKey();
  const refs = new Map<Attachment, StoredFile>();
  for (const part of chosen) {
    const up = await uploadGeminiFile(spec.baseUrl, key, part, request.signal);
    refs.set(part, { ref: up.uri, mime: up.mime, at: 0 });
  }
  return withRefs(request, refs, false);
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
    stage: (request) => stageFiles(spec, request, getKey),
  };
}
