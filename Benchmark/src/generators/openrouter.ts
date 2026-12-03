/**
 * The three generator calls, made to OpenRouter with the platform's own key:
 *   pictures  POST /images               one answer, the picture inside it
 *   video     POST /videos               starts a job; it is polled, then the file is fetched
 *   speech    POST /audio/speech         the sound comes back as the response body
 *
 * The request and response shapes are OpenRouter's (its OpenAPI description, read on
 * 26 Nov 2026) and were checked with live calls that day. The key is used only in the
 * request header and never reaches a file, a log or an error message.
 */
import fs from "node:fs";
import { OPENROUTER_BASE_URL, openRouterKey } from "@/config";
import { sniffImage } from "@/media/imageFormat";
import { scrub } from "@/providers/secrets";
import { sleep, writeFileAtomic } from "@/util";
import { IMAGE_GENERATOR, SPEECH_GENERATOR, VIDEO_GENERATOR } from "./settings";

/**
 * refused: the generator would not make this request (its content, or a value it does
 * not take). The tested model wrote the request, so it is told and can change it.
 * platform: anything the tested model cannot fix (the key, credit, an outage, a timeout).
 */
export class GeneratorError extends Error {
  constructor(
    public readonly kind: "refused" | "platform",
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "GeneratorError";
  }
}

export interface Made {
  /** What OpenRouter said the call cost, or a figure worked out from the listed price. Null when neither is known. */
  costUsd: number | null;
  costSource: "reported" | "computed" | "unknown";
  generationId: string | null;
  latencyMs: number;
}

export interface ReferencePicture {
  absPath: string;
  mime: string;
}

export interface Backend {
  image(ask: { prompt: string; aspect: string | null; background: "transparent" | "opaque" | null; references: ReferencePicture[] }, dest: string, signal?: AbortSignal): Promise<Made & { ext: string }>;
  /** A null field was left out by the tested model and is not sent. */
  video(ask: { prompt: string; durationSec: number | null; aspect: string | null; resolution: string | null; references: ReferencePicture[] }, dest: string, signal?: AbortSignal, onStatus?: (text: string) => void): Promise<Made>;
  /** dest has no extension: the answer's format decides it. */
  speech(ask: { text: string; voice: string; format: string | null }, dest: string, signal?: AbortSignal): Promise<Made & { ext: string }>;
}

/**
 * Raw samples inside a WAV file, unchanged. The speech generator's "pcm" answer has no
 * header, so no program could open it as it comes.
 */
export function wavFromPcm(samples: Buffer, rate: number, channels: number): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(36 + samples.byteLength, 4);
  header.write("WAVEfmt ", 8, "latin1");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "latin1");
  header.writeUInt32LE(samples.byteLength, 40);
  return Buffer.concat([header, samples]);
}

const REFUSAL_WORDS = /moderat|safety|policy|policies|sensitive|inappropriate|prohibit|not allowed|violat|content[_ ]filter|flagged|blocked|nsfw|copyright|likeness|public figure|risk control/i;
const SUBMIT_TIMEOUT_MS = 180_000;
const VIDEO_POLL_MS = 5_000;
const VIDEO_DEADLINE_MS = 30 * 60_000;
const DOWNLOAD_TIMEOUT_MS = 300_000;

function headers(key: string): Record<string, string> {
  return { authorization: `Bearer ${key}`, "content-type": "application/json", "x-title": "Benchmark" };
}

function needKey(): string {
  const key = openRouterKey();
  if (!key) throw new GeneratorError("platform", "The platform has no OpenRouter key, so it cannot generate media. Put OPENROUTER_API_KEY in .env.local.");
  return key;
}

function apiText(body: string): string {
  try {
    const error = (JSON.parse(body) as { error?: { message?: unknown; metadata?: { raw?: unknown } } | string }).error;
    if (typeof error === "string") return scrub(error).slice(0, 600);
    const message = typeof error?.message === "string" ? error.message : "";
    const raw = typeof error?.metadata?.raw === "string" ? error.metadata.raw : "";
    const joined = [message, raw].filter(Boolean).join(" — ");
    if (joined) return scrub(joined).slice(0, 600);
  } catch {
    /* not JSON: the text itself is the message */
  }
  return scrub(body.replace(/\s+/g, " ").trim()).slice(0, 600);
}

/** What a failed answer means for the run. */
function failure(what: string, status: number, body: string): GeneratorError {
  const said = apiText(body);
  const tail = said ? `: ${said}` : "";
  if (status === 401 || status === 403) return new GeneratorError("platform", `The ${what} generator refused the platform's OpenRouter key (HTTP ${status})${tail}`, status);
  if (status === 402) return new GeneratorError("platform", `The platform's OpenRouter account has no credit for the ${what} generator (HTTP 402)${tail}`, status);
  if ((status === 400 || status === 422) && REFUSAL_WORDS.test(said)) return new GeneratorError("refused", `The ${what} generator would not make this${tail}`, status);
  return new GeneratorError("platform", `The ${what} generator returned HTTP ${status}${tail}`, status);
}

/**
 * One request, tried again only where nothing can have been made and billed: no
 * answer at all, "too many requests", or a server error.
 */
async function send(what: string, url: string, init: RequestInit, opts: { signal?: AbortSignal; timeoutMs: number; tries?: number }): Promise<Response> {
  const tries = opts.tries ?? 3;
  let last: GeneratorError | null = null;
  for (let attempt = 1; attempt <= tries; attempt += 1) {
    const timeout = AbortSignal.timeout(opts.timeoutMs);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await fetch(url, { ...init, signal });
    } catch (error) {
      if (opts.signal?.aborted) throw error;
      last = timeout.aborted
        ? new GeneratorError("platform", `The ${what} generator did not answer within ${Math.round(opts.timeoutMs / 1000)} seconds.`)
        : new GeneratorError("platform", `The ${what} generator could not be reached: ${scrub(error instanceof Error ? error.message : String(error))}`);
      // A request that timed out may have been accepted, so it is not sent twice.
      if (timeout.aborted) throw last;
      if (attempt < tries) await sleep(2000 * attempt, opts.signal);
      continue;
    }
    if (response.ok) return response;
    const body = await response.text().catch(() => "");
    last = failure(what, response.status, body);
    const again = response.status === 429 || response.status >= 500;
    if (!again || attempt === tries) throw last;
    await sleep(3000 * attempt, opts.signal);
  }
  throw last ?? new GeneratorError("platform", `The ${what} generator could not be reached.`);
}

function dataUrl(picture: ReferencePicture): string {
  return `data:${picture.mime};base64,${fs.readFileSync(picture.absPath).toString("base64")}`;
}

const referenceParts = (pictures: ReferencePicture[]) => pictures.map((picture) => ({ type: "image_url", image_url: { url: dataUrl(picture) } }));

const IMAGE_EXT: Record<string, string> = { png: ".png", jpeg: ".jpg", webp: ".webp", gif: ".gif" };

/**
 * What a finished call cost, as OpenRouter's own record of it says. Null when there is
 * no record yet: measured on 26 Nov 2026, the record of a speech call appeared more than
 * ten seconds after the sound did, so a build does not wait for it.
 */
export async function recordedCost(generationId: string | null, signal?: AbortSignal): Promise<number | null> {
  const key = openRouterKey();
  if (!generationId || !key) return null;
  try {
    const response = await fetch(`${OPENROUTER_BASE_URL}/generation?id=${encodeURIComponent(generationId)}`, { headers: headers(key), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000) });
    if (!response.ok) return null;
    const cost = ((await response.json()) as { data?: { total_cost?: unknown } }).data?.total_cost;
    return typeof cost === "number" && Number.isFinite(cost) ? cost : null;
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
}

export const openRouterBackend: Backend = {
  async image(ask, dest, signal) {
    const key = needKey();
    const started = Date.now();
    const body: Record<string, unknown> = {
      model: IMAGE_GENERATOR.model,
      prompt: ask.prompt,
      ...(ask.aspect ? { aspect_ratio: ask.aspect } : {}),
      // A transparent background needs a format that can hold one.
      ...(ask.background === "transparent" ? { background: "transparent", output_format: "png" } : {}),
      ...(ask.background === "opaque" ? { background: "opaque" } : {}),
      ...(ask.references.length ? { input_references: referenceParts(ask.references) } : {}),
    };
    const response = await send("picture", `${OPENROUTER_BASE_URL}/images`, { method: "POST", headers: headers(key), body: JSON.stringify(body) }, { signal, timeoutMs: SUBMIT_TIMEOUT_MS });
    const reply = (await response.json().catch(() => null)) as { data?: { b64_json?: string; url?: string }[]; usage?: { cost?: unknown } } | null;
    const first = reply?.data?.[0];
    let bytes: Buffer | null = null;
    if (first?.b64_json) bytes = Buffer.from(first.b64_json, "base64");
    else if (first?.url) {
      const fetched = await send("picture", first.url, {}, { signal, timeoutMs: DOWNLOAD_TIMEOUT_MS });
      bytes = Buffer.from(await fetched.arrayBuffer());
    }
    const format = bytes ? sniffImage(bytes) : null;
    if (!bytes || !format || format === "svg") throw new GeneratorError("platform", "The picture generator answered without a picture.");
    const ext = IMAGE_EXT[format] ?? ".png";
    writeFileAtomic(`${dest}${ext}`, bytes);
    const cost = reply?.usage?.cost;
    const reported = typeof cost === "number" && Number.isFinite(cost);
    return { ext, costUsd: reported ? cost : null, costSource: reported ? "reported" : "unknown", generationId: response.headers.get("x-generation-id"), latencyMs: Date.now() - started };
  },

  async video(ask, dest, signal, onStatus) {
    const key = needKey();
    const started = Date.now();
    const body: Record<string, unknown> = {
      model: VIDEO_GENERATOR.model,
      prompt: ask.prompt,
      ...(ask.durationSec !== null ? { duration: ask.durationSec } : {}),
      ...(ask.resolution ? { resolution: ask.resolution } : {}),
      ...(ask.aspect ? { aspect_ratio: ask.aspect } : {}),
      ...(ask.references.length ? { input_references: referenceParts(ask.references) } : {}),
    };
    // The job is started once. A second start would be a second paid clip.
    const submitted = await send("video", `${OPENROUTER_BASE_URL}/videos`, { method: "POST", headers: headers(key), body: JSON.stringify(body) }, { signal, timeoutMs: SUBMIT_TIMEOUT_MS, tries: 1 });
    type Job = { id?: string; status?: string; status_detail?: string; polling_url?: string; error?: unknown; usage?: { cost?: unknown } };
    let job = (await submitted.json().catch(() => null)) as Job | null;
    if (!job?.id) throw new GeneratorError("platform", "The video generator started no job.");
    const id = job.id;
    const pollUrl = new URL(job.polling_url ?? `${OPENROUTER_BASE_URL}/videos/${id}`, OPENROUTER_BASE_URL).toString();
    let misses = 0;
    while (job.status !== "completed") {
      if (job.status === "failed" || job.status === "cancelled" || job.status === "expired") {
        const said = scrub(typeof job.error === "string" ? job.error : JSON.stringify(job.error ?? "")).slice(0, 600);
        throw new GeneratorError(REFUSAL_WORDS.test(said) ? "refused" : "platform", `The video generator's job ${job.status}${said && said !== '""' ? `: ${said}` : "."}`);
      }
      if (Date.now() - started > VIDEO_DEADLINE_MS) throw new GeneratorError("platform", `The video generator had not finished after ${VIDEO_DEADLINE_MS / 60_000} minutes (job ${id}).`);
      await sleep(VIDEO_POLL_MS, signal);
      try {
        const polled = await send("video", pollUrl, { headers: headers(key) }, { signal, timeoutMs: 60_000, tries: 1 });
        const next = (await polled.json().catch(() => null)) as Job | null;
        if (next?.status) {
          job = next;
          misses = 0;
          onStatus?.(`${job.status_detail ?? job.status}, ${Math.round((Date.now() - started) / 1000)}s`);
        }
      } catch (error) {
        if (signal?.aborted) throw error;
        misses += 1;
        // The job goes on at the provider whatever a single status request does.
        if (misses >= 8 || (error instanceof GeneratorError && (error.status === 401 || error.status === 402 || error.status === 403 || error.status === 404))) throw error;
      }
    }
    const content = await send("video", `${OPENROUTER_BASE_URL}/videos/${id}/content?index=0`, { headers: headers(key) }, { signal, timeoutMs: DOWNLOAD_TIMEOUT_MS });
    const bytes = Buffer.from(await content.arrayBuffer());
    if (bytes.byteLength < 1024) throw new GeneratorError("platform", `The video generator's file was empty (job ${id}).`);
    writeFileAtomic(dest, bytes);
    const cost = job.usage?.cost;
    const reported = typeof cost === "number" && Number.isFinite(cost);
    return { costUsd: reported ? cost : null, costSource: reported ? "reported" : "unknown", generationId: id, latencyMs: Date.now() - started };
  },

  async speech(ask, dest, signal) {
    const key = needKey();
    const started = Date.now();
    const body = { model: SPEECH_GENERATOR.model, input: ask.text, voice: ask.voice, ...(ask.format ? { response_format: ask.format } : {}) };
    const response = await send("speech", `${OPENROUTER_BASE_URL}/audio/speech`, { method: "POST", headers: headers(key), body: JSON.stringify(body) }, { signal, timeoutMs: SUBMIT_TIMEOUT_MS });
    const type = response.headers.get("content-type") ?? "";
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!type.startsWith("audio/") || bytes.byteLength < 256) throw new GeneratorError("platform", `The speech generator answered without sound (${type || "no content type"}, ${bytes.byteLength} bytes).`);
    // Measured: "audio/pcm;rate=24000;channels=1" is bare 16-bit samples. They are put inside a WAV file as they are.
    let ext = ".mp3";
    if (/^audio\/(pcm|l16)\b/i.test(type)) {
      const rate = Number(type.match(/rate=(\d+)/i)?.[1]) || 24_000;
      const channels = Number(type.match(/channels=(\d+)/i)?.[1]) || 1;
      writeFileAtomic(`${dest}.wav`, wavFromPcm(bytes, rate, channels));
      ext = ".wav";
    } else {
      if (/wav/i.test(type)) ext = ".wav";
      else if (/ogg|opus/i.test(type)) ext = ".ogg";
      else if (/flac/i.test(type)) ext = ".flac";
      else if (/aac|mp4/i.test(type)) ext = ".m4a";
      writeFileAtomic(`${dest}${ext}`, bytes);
    }
    const generationId = response.headers.get("x-generation-id");
    const latencyMs = Date.now() - started;
    // The sound arrives without a price, and OpenRouter's record of the call is not there yet. The price is
    // worked out from the listed price per character now, and replaced by the recorded one before the task is scored.
    return { ext, costUsd: Math.round(ask.text.length * SPEECH_GENERATOR.usdPerChar * 1e6) / 1e6, costSource: "computed", generationId, latencyMs };
  },
};
