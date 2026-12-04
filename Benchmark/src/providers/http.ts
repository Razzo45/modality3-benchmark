/**
 * What the HTTP adapters share: one attempt with a time limit, the retry loop,
 * reading a streamed or a plain reply, the documented request limits, and turning
 * a failure into an error that says which API, which status and what the API said,
 * with any key removed.
 *
 * An adapter supplies a Wire: where to send, which headers carry the key, how the
 * request body is built, and how that API's replies and errors read.
 */
import { sha256, sleep } from "@/util";
import { limiterFor } from "./limiter";
import { longPost } from "./longPost";
import { ModelCallError, retryable, type CallDiagnosis, type ModelErrorKind } from "./errors";
import { scrubProviderText } from "./secrets";
import { API_LABELS, DEFAULT_SETTINGS, type ImagePart, type ModelClient, type ModelReply, type ModelRequest, type ModelSpec, type StopReason, type Usage } from "./types";

const RETRY_AFTER_CAP_MS = 120_000;
const BACKOFF_CAP_MS = 45_000;
const ERROR_TEXT_CHARS = 1500;
const MB = 1024 * 1024;

/** Words APIs use when the request is too big for the model. */
export const TOO_LARGE = /context (length|window)|too (long|large)|maximum (context|.*tokens)|exceeds? .*(limit|tokens)/i;

/** What a reply adds up to while it is read. */
export interface Collected {
  text: string;
  refusal: string;
  rawStop: string | null;
  usage: Record<string, unknown> | null;
  model: string | null;
  provider: string | null;
  /** Set when the API has said the reply is complete. */
  done: boolean;
}

/** An API's own account of an error. */
export interface ApiError {
  message: string;
  type: string | null;
  code: string | null;
  requestId: string | null;
  retryAfterMs?: number;
}

/** Thrown by a Wire while it reads a reply that began with 200 and then went wrong. */
export class WireFailure extends Error {
  constructor(
    public readonly kind: ModelErrorKind,
    public readonly error: Pick<ApiError, "message" | "type" | "code">,
    public readonly status?: number,
  ) {
    super(error.message);
    this.name = "WireFailure";
  }
}

/** Request limits as the API's documentation states them. Checked here, before anything is sent. */
export interface Limits {
  requestBytes: number;
  images: number;
  /** The longest side of one picture, in pixels. */
  imageSide?: number;
  /** A lower limit on the longest side that applies once a request holds more than `over` pictures. */
  manyImages?: { over: number; side: number };
  /** Where the numbers come from. */
  source: string;
}

export interface Wire {
  url: string;
  headers(key: string, request: ModelRequest): Record<string, string>;
  body(request: ModelRequest, forRecord: boolean): Record<string, unknown>;
  limits: Limits | null;
  /** Read the body and headers of an answer that is not 2xx. */
  errorOf(body: string, headers: Headers): ApiError;
  kindFor(status: number, error: ApiError): ModelErrorKind;
  /** True when the API's headers say another attempt is pointless. */
  noRetry?(headers: Headers): boolean;
  /** One streamed event, or the whole reply when it is not streamed. */
  take(chunk: Record<string, unknown>, into: Collected): void;
  finish(into: Collected): { stop: StopReason; usage: Usage; costUsd: number | null };
}

export const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
export const str = (value: unknown): string | null => (typeof value === "string" && value ? value : typeof value === "number" ? String(value) : null);
export const obj = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

/** A setting the user left empty is not sent. Runs saved before a setting existed read as the default. */
export function settingsOf(spec: ModelSpec, request?: Pick<ModelRequest, "phase">): ModelSpec["settings"] {
  const settings = { ...DEFAULT_SETTINGS, ...spec.settings };
  // The run's thinking for this kind of call, when it has one, is sent in place of the one setting for every call.
  const word = request?.phase === "plan" ? settings.planThinking : request?.phase === "build" ? settings.buildThinking : null;
  if (!word) return settings;
  return { ...settings, reasoningEffort: word.toLowerCase(), thinkingLevel: word.toUpperCase() };
}

/** What stands in for a picture's bytes in the saved copy of a request. */
export function pictureRef(part: ImagePart): string {
  return `<${part.mime}, ${Math.round((part.data.length * 3) / 4)} bytes, sha256 ${sha256(part.data).slice(0, 16)}: ${part.label}>`;
}

export function pictureLeftOut(part: ImagePart): string {
  return `[picture not sent to this model: ${part.label}]`;
}

/** What stands in for a file's bytes in the saved copy of a request. */
export function fileRef(part: { mime: string; data?: string; bytes: number; label: string }): string {
  const mark = part.data ? sha256(part.data).slice(0, 16) : "on disk";
  return `<${part.mime}, ${part.bytes} bytes, sha256 ${mark}: ${part.label}>`;
}

/** The extra request JSON goes in last. Objects are merged field by field; anything else replaces what was there. */
export function mergeExtra(base: Record<string, unknown>, extra: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    const had = out[key];
    out[key] = value && typeof value === "object" && !Array.isArray(value) && had && typeof had === "object" && !Array.isArray(had) ? mergeExtra(had as Record<string, unknown>, value as Record<string, unknown>) : value;
  }
  return out;
}

export function retryAfterHeader(headers: Headers): number | undefined {
  const raw = headers.get("retry-after");
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.min(RETRY_AFTER_CAP_MS, Math.max(0, seconds * 1000));
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.min(RETRY_AFTER_CAP_MS, Math.max(0, at - Date.now())) : undefined;
}

/** Width and height of a PNG, JPEG or GIF from its first bytes. Null for anything else. */
export function imageSize(base64: string): { width: number; height: number } | null {
  const head = Buffer.from(base64.slice(0, 44), "base64");
  if (head.length >= 24 && head.readUInt32BE(0) === 0x89504e47) return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
  if (head.length >= 10 && head.toString("latin1", 0, 3) === "GIF") return { width: head.readUInt16LE(6), height: head.readUInt16LE(8) };
  if (head.length >= 2 && head[0] === 0xff && head[1] === 0xd8) {
    const data = Buffer.from(base64, "base64");
    let at = 2;
    while (at + 9 < data.length) {
      if (data[at] !== 0xff) return null;
      const marker = data[at + 1]!;
      if (marker === 0xff) {
        at += 1;
        continue;
      }
      // The frame header carries the size. Every other segment is skipped by its length.
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { height: data.readUInt16BE(at + 5), width: data.readUInt16BE(at + 7) };
      at += 2 + data.readUInt16BE(at + 2);
    }
  }
  return null;
}

const mb = (bytes: number) => `${(bytes / MB).toFixed(bytes < 10 * MB ? 1 : 0)} MB`;

/** Why a request is over the API's documented limits, or null when it is within them. */
export function overLimit(limits: Limits | null, request: ModelRequest, bodyBytes: number, sendImages: boolean): string | null {
  if (!limits) return null;
  if (bodyBytes > limits.requestBytes) return `the request is ${mb(bodyBytes)} and this API takes at most ${mb(limits.requestBytes)}`;
  const images = sendImages ? request.turns.flatMap((turn) => turn.parts.filter((part): part is ImagePart => part.type === "image")) : [];
  if (images.length > limits.images) return `the request holds ${images.length} pictures and this API takes at most ${limits.images}`;
  const side = limits.manyImages && images.length > limits.manyImages.over ? limits.manyImages.side : limits.imageSide;
  if (side) {
    for (const image of images) {
      const size = imageSize(image.data);
      if (size && Math.max(size.width, size.height) > side) {
        const why = side === limits.imageSide ? "" : ` in a request with more than ${limits.manyImages!.over} pictures (this one holds ${images.length})`;
        return `the picture "${image.label}" is ${size.width} x ${size.height} px and this API takes at most ${side} px on the longer side${why}`;
      }
    }
  }
  return null;
}

function networkText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as { cause?: unknown }).cause;
  const inner = cause instanceof Error ? `${(cause as { code?: string }).code ? `${(cause as { code?: string }).code}: ` : ""}${cause.message}` : "";
  return inner && !error.message.includes(inner) ? `${error.message} (${inner})` : error.message;
}

async function readSse(response: Response, feed: (chunk: Record<string, unknown>) => void): Promise<void> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("the API sent no reply body");
  const decoder = new TextDecoder();
  let buffer = "";
  const line = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed.startsWith("data:")) return;
    const data = trimmed.slice(5).trim();
    if (!data || data === "[DONE]") return;
    let chunk: unknown;
    try {
      chunk = JSON.parse(data);
    } catch {
      return;
    }
    if (chunk && typeof chunk === "object" && !Array.isArray(chunk)) feed(chunk as Record<string, unknown>);
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let at: number;
    while ((at = buffer.indexOf("\n")) >= 0) {
      line(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
    }
  }
  if (buffer.trim()) line(buffer);
}

export function createHttpClient(spec: ModelSpec, getKey: () => string, wire: Wire): ModelClient {
  const settings = settingsOf(spec);
  const host = new URL(wire.url).host;
  const api = API_LABELS[spec.api];

  const failure = (kind: ModelErrorKind, message: string, detail: { status?: number | null; error?: Partial<ApiError>; text: string; retryAfterMs?: number }): ModelCallError => {
    const error = new ModelCallError(kind, scrubProviderText(message), detail.status ?? undefined, detail.retryAfterMs);
    const diagnosis: CallDiagnosis = {
      api,
      host,
      model: spec.modelId,
      status: detail.status ?? null,
      errorType: detail.error?.type ? scrubProviderText(detail.error.type).slice(0, 120) : null,
      errorCode: detail.error?.code ? scrubProviderText(detail.error.code).slice(0, 120) : null,
      requestId: detail.error?.requestId ? scrubProviderText(detail.error.requestId).slice(0, 120) : null,
      text: scrubProviderText(detail.text).slice(0, ERROR_TEXT_CHARS),
    };
    error.diagnosis = diagnosis;
    return error;
  };
  const named = (error: Pick<ApiError, "type" | "code">) => {
    const names = [error.type, error.code].filter((value, index, all) => value && all.indexOf(value) === index);
    return names.length ? ` (${names.join(", ")})` : "";
  };

  const attempt = async (request: ModelRequest, body: string): Promise<Omit<ModelReply, "attempts">> => {
    const started = Date.now();
    const timeout = new AbortController();
    const seconds = Math.round(settings.timeoutMs / 1000);
    const timer = setTimeout(() => {
      const late = failure("timeout", `No complete reply from ${host} within ${seconds} seconds.`, { text: `No complete reply within ${seconds} seconds, the time limit per call set for this run.` });
      // The same request with the same limit would use the whole limit again, so it is not sent again.
      late.noRetry = true;
      timeout.abort(late);
    }, settings.timeoutMs);
    const onOuterAbort = () => timeout.abort(new ModelCallError("cancelled", "The call was cancelled."));
    request.signal?.addEventListener("abort", onOuterAbort, { once: true });
    const aborted = () => (timeout.signal.aborted && timeout.signal.reason instanceof ModelCallError ? timeout.signal.reason : null);
    try {
      const key = getKey();
      if (!key) throw new ModelCallError("auth", "No API key is held for this run. Enter the key and resume.");
      let response: Response;
      try {
        // Not fetch: fetch ends a call after 300 seconds of silence, whatever the time limit of the run. See longPost.ts.
        response = await longPost(wire.url, { headers: { "content-type": "application/json", ...wire.headers(key, request) }, body, signal: timeout.signal });
      } catch (error) {
        const stopped = aborted();
        if (stopped) throw stopped;
        const text = networkText(error);
        throw failure("transport", `Could not reach ${host}: ${text}`, { text: `No answer arrived. ${text}` });
      }
      if (!response.ok) {
        const raw = await response.text().catch(() => "");
        const error = wire.errorOf(raw, response.headers);
        const text = error.message || raw.replace(/\s+/g, " ").trim() || response.statusText;
        const problem = failure(wire.kindFor(response.status, { ...error, message: text }), `${host} answered ${response.status}${named(error)}${text ? `: ${text.slice(0, 700)}` : ""}`, {
          status: response.status,
          error,
          text,
          retryAfterMs: error.retryAfterMs ?? retryAfterHeader(response.headers),
        });
        if (wire.noRetry?.(response.headers)) problem.noRetry = true;
        throw problem;
      }
      const into: Collected = { text: "", refusal: "", rawStop: null, usage: null, model: null, provider: null, done: false };
      let end: ReturnType<Wire["finish"]>;
      try {
        if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) await readSse(response, (chunk) => wire.take(chunk, into));
        else {
          const raw = await response.text();
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw);
          } catch {
            throw failure("transport", `${host} answered ${response.status} with a reply that is not JSON.`, { status: response.status, text: raw.replace(/\s+/g, " ").trim().slice(0, 400) || "The reply was empty." });
          }
          // A reply streamed without server-sent events arrives as a list of pieces.
          for (const chunk of Array.isArray(parsed) ? parsed : [parsed]) if (chunk && typeof chunk === "object") wire.take(chunk as Record<string, unknown>, into);
        }
        end = wire.finish(into);
      } catch (error) {
        if (error instanceof ModelCallError) throw error;
        if (error instanceof WireFailure) {
          throw failure(error.kind, `${host} reported an error in its reply${named(error.error)}: ${error.error.message.slice(0, 700)}`, { status: error.status ?? null, error: error.error, text: error.error.message });
        }
        const stopped = aborted();
        if (stopped) throw stopped;
        const text = networkText(error);
        throw failure("transport", `The reply from ${host} broke off: ${text}`, { status: response.status, text: `The reply began and then broke off. ${text}` });
      }
      return { text: into.text, stop: end.stop, rawStop: into.rawStop, usage: end.usage, costUsd: end.costUsd, latencyMs: Date.now() - started, model: into.model ?? spec.modelId, provider: into.provider };
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onOuterAbort);
    }
  };

  return {
    spec,
    describe: (request) => wire.body(request, true),
    async call(request) {
      const body = JSON.stringify(wire.body(request, false));
      const over = overLimit(wire.limits, request, Buffer.byteLength(body), settings.sendImages);
      if (over) {
        throw failure("too_large", `Nothing was sent to ${host}: ${over} (${wire.limits!.source}).`, { text: `Not sent. By ${wire.limits!.source}, ${over}.` });
      }
      const attempts = 1 + Math.max(0, settings.retries);
      const limiter = limiterFor(host);
      for (let n = 1; ; n += 1) {
        if (limiter) await limiter.acquire(host, request.signal);
        try {
          const reply = { ...(await attempt(request, body)), attempts: n };
          limiter?.noteSuccess(host);
          return reply;
        } catch (error) {
          const problem = error instanceof ModelCallError ? error : failure("transport", networkText(error), { text: networkText(error) });
          problem.attempts = n;
          if (problem.kind === "rate_limit") limiter?.penalize(host, problem.retryAfterMs);
          if (!retryable(problem.kind) || problem.noRetry || n >= attempts || request.signal?.aborted) throw problem;
          const backoff = Math.min(BACKOFF_CAP_MS, 1000 * 2 ** n) + Math.random() * 500;
          await sleep(problem.retryAfterMs !== undefined ? Math.max(problem.retryAfterMs, 250) : backoff, request.signal);
        } finally {
          limiter?.release(host);
        }
      }
    },
  };
}
