/**
 * Asks a provider's API for a model's maximum output, where the API reports one.
 *
 * The run form offers the answer as a value the user can change. It is never used
 * without the user seeing it, and no number for any model is written in this app.
 *
 * What each API reports, as its documentation describes it:
 *   OpenRouter           GET {base}/models            data[].top_provider.max_completion_tokens
 *   Gemini               GET {base}/models/{model}    outputTokenLimit
 *   Anthropic            GET {base}/models/{model}    max_tokens, when the API returns it
 *   OpenAI               GET {base}/models/{model}    reports no limit, so nothing is asked
 * Another OpenAI-compatible server is asked for its model list and read the same way
 * as OpenRouter; most report no limit.
 *
 * The key is used for this one request and is not kept, logged or written.
 */
import { scrubProviderText } from "./secrets";
import type { ApiKind, FilePart, ImagePart, ModelSpec, Part } from "./types";

const MB = 1024 * 1024;

/**
 * Which file types are sent to the tested model as themselves.
 *
 * Fixed APIs come from that API's own documentation, read on 26 Nov 2026.
 * An OpenAI-compatible endpoint is not guessed: its model list is read, and a type
 * is sent only when `architecture.input_modalities` names it. "file" there is a PDF.
 * When the list cannot be read, only pictures are sent as themselves.
 */
export interface AcceptedFiles {
  image: boolean;
  pdf: boolean;
  video: boolean;
  audio: boolean;
  office: boolean;
  /** The API accepts an Office file but reads only its text. */
  officeTextOnly: boolean;
  /** The published request size, in bytes. Null when the API publishes none. */
  requestBytes: number | null;
  /** The largest one file that still fits in a request, in bytes. Null when no file limit is published. */
  maxFileBytes: number | null;
  /** Pictures in one request. Null when no count is published. */
  maxImages: number | null;
  /** The longest side of one picture, in pixels. Null when none is published. */
  imageSide: number | null;
  /** A tighter side once a request holds more than `over` pictures. */
  manyImages: { over: number; side: number } | null;
  /**
   * The most squares of `size` pixels one picture may cover, where the API counts a picture that way and
   * refuses a larger one instead of scaling it. Absent where the API publishes no such limit.
   */
  imagePatches?: { size: number; max: number };
  /** Where the answer came from, saved with the run. */
  source: string;
}

/** Room kept for the words of a request when judging whether a file fits the request size. */
const REQUEST_TEXT_ROOM = 1_000_000;

export function fitsFile(bytes: number, accepted: AcceptedFiles): boolean {
  if (accepted.maxFileBytes !== null && bytes > accepted.maxFileBytes) return false;
  // Base64 expands a file by 4/3, and that is what the request limit counts.
  if (accepted.requestBytes !== null && Math.ceil((bytes * 4) / 3) + REQUEST_TEXT_ROOM > accepted.requestBytes) return false;
  return true;
}

export function acceptedFor(api: ApiKind): AcceptedFiles | null {
  if (api === "anthropic") {
    return {
      image: true, pdf: true, video: false, audio: false, office: false, officeTextOnly: false,
      requestBytes: 128 * MB, maxFileBytes: 96 * MB, maxImages: 600, imageSide: 8000, manyImages: { over: 20, side: 3000 },
      source: "Anthropic's Messages documentation, read 26 Nov 2026: images and PDF only. A request is at most 128 MB and 600 pages, a picture at most 8,000 px on its longer side, and 3,000 px once a request holds more than 20 pictures.",
    };
  }
  if (api === "gemini") {
    return {
      image: true, pdf: true, video: true, audio: true, office: false, officeTextOnly: false,
      requestBytes: null, maxFileBytes: 2 * 1024 * MB, maxImages: null, imageSide: null, manyImages: null,
      source: "Gemini's generateContent and File API documentation, read 26 Nov 2026: image, PDF, audio and video. A request over 20 MB is sent through the File API, which takes a file of up to 2 GB. Office files are not accepted.",
    };
  }
  if (api === "openai-responses") {
    return {
      image: true, pdf: true, video: false, audio: false, office: true, officeTextOnly: true,
      requestBytes: 50 * MB, maxFileBytes: 50 * MB, maxImages: null, imageSide: null, manyImages: null,
      // OpenAI's images guide, read 4 Dec 2026: a picture is counted in 32 px squares, and one that needs more than 30,000 of them is refused, not scaled. First met in run 20261204-143208-312t.
      imagePatches: { size: 32, max: 30_000 },
      source: "OpenAI's Responses documentation, read 26 Nov 2026: images, and PDF, Word, PowerPoint and Excel as files. Each file, and all the files in one request, must be under 50 MB. A PDF is read as its text and its page pictures; any other file is read as text only, so its pictures are not shown.",
    };
  }
  if (api === "mock") {
    return {
      image: true, pdf: true, video: true, audio: true, office: true, officeTextOnly: false,
      requestBytes: null, maxFileBytes: null, maxImages: null, imageSide: null, manyImages: null,
      source: "The mock model accepts every file type and makes no request.",
    };
  }
  return null;
}

const picturesOnly = (source: string): AcceptedFiles => ({
  image: true, pdf: false, video: false, audio: false, office: false, officeTextOnly: false,
  requestBytes: null, maxFileBytes: null, maxImages: null, imageSide: null, manyImages: null, source,
});

/** What this model is sent as itself. Never throws: a list that cannot be read means pictures only. */
export async function lookupAccepted(spec: ModelSpec): Promise<AcceptedFiles> {
  const known = acceptedFor(spec.api);
  if (known) return known;
  const base = spec.baseUrl.replace(/\/+$/, "");
  let host = base;
  try {
    host = new URL(base).host;
  } catch {
    return picturesOnly("The base URL could not be read, so only pictures are sent as themselves.");
  }
  let body: unknown;
  try {
    const response = await fetch(`${base}/models`, { signal: AbortSignal.timeout(20_000) });
    if (!response.ok) return picturesOnly(`${host} answered ${response.status} when asked for its model list, so only pictures are sent as themselves.`);
    body = JSON.parse(await response.text());
  } catch (error) {
    const message = scrubProviderText(error instanceof Error ? error.message : String(error)).slice(0, 200);
    return picturesOnly(`The model list at ${host} could not be read (${message}), so only pictures are sent as themselves.`);
  }
  const list = (body as { data?: unknown }).data;
  const entry = Array.isArray(list)
    ? list.find((row) => row && typeof row === "object" && (row as { id?: unknown }).id === spec.modelId)
    : undefined;
  if (!entry || typeof entry !== "object") return picturesOnly(`The model list at ${host} has no model with exactly this id, so only pictures are sent as themselves.`);
  const modalities = (entry as { architecture?: { input_modalities?: unknown } }).architecture?.input_modalities;
  if (!Array.isArray(modalities)) return picturesOnly(`The model list at ${host} names this model but gives no input modalities, so only pictures are sent as themselves.`);
  const names = new Set(modalities.filter((name): name is string => typeof name === "string").map((name) => name.toLowerCase()));
  return {
    image: names.has("image"),
    pdf: names.has("pdf") || names.has("file"),
    video: names.has("video"),
    audio: names.has("audio"),
    office: false,
    officeTextOnly: false,
    requestBytes: null,
    maxFileBytes: null,
    maxImages: null,
    imageSide: null,
    manyImages: null,
    source: `The model list at ${host}, read 26 Nov 2026, gives this model's input modalities as ${[...names].join(", ") || "none"}. "file" is sent as a PDF. The list publishes no request size, so a file is sent whole and a refusal from the API is what stops it. Office files are not sent as themselves: the chat-completions file part is documented for PDF only.`,
  };
}

function wireBytes(part: ImagePart | FilePart): number {
  if (part.type === "file") return part.data ? part.data.length : Math.ceil((part.bytes * 4) / 3);
  return part.data.length;
}

/** Drop pictures from the end of a request until it is inside the API's own limits, and say what was left out. */
export function fitParts(parts: Part[], accepted: AcceptedFiles): Part[] {
  if (accepted.maxImages === null && accepted.requestBytes === null) return parts;
  const out = [...parts];
  const over = (): "images" | "bytes" | null => {
    const images = out.filter((part) => part.type === "image").length;
    if (accepted.maxImages !== null && images > accepted.maxImages) return "images";
    if (accepted.requestBytes !== null) {
      const bytes = out.reduce((sum, part) => sum + (part.type === "text" ? part.text.length : part.type === "image" || part.type === "file" ? wireBytes(part) : 0), 0);
      if (bytes > accepted.requestBytes) return "bytes";
    }
    return null;
  };
  const dropped: string[] = [];
  let hit: "images" | "bytes" | null = null;
  let reason: "images" | "bytes" | null;
  while ((reason = over())) {
    hit = reason;
    let index = -1;
    for (let i = out.length - 1; i >= 0; i -= 1) if (out[i]?.type === "image") { index = i; break; }
    if (index < 0) break;
    const part = out[index] as ImagePart;
    dropped.push(part.label);
    out.splice(index, 1);
  }
  if (!dropped.length) return parts;
  const why = hit === "bytes" && accepted.requestBytes
    ? `a request of at most ${Math.round(accepted.requestBytes / MB)} MB`
    : `at most ${accepted.maxImages} pictures in one request`;
  out.push({ type: "text", text: `Not shown (${dropped.length}), because this API takes ${why}: ${dropped.slice(0, 30).join("; ")}${dropped.length > 30 ? "; …" : ""}.` });
  return out;
}

export interface MaxOutputLookup {
  /** The maximum output in tokens, or null when the API did not report one. */
  limit: number | null;
  /** The field of the API's answer it was read from. */
  field: string | null;
  /** What happened, in a sentence for the run form. */
  message: string;
}

const LOOKUP_TIMEOUT_MS = 20_000;

const positive = (value: unknown): number | null => (typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null);
const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

function found(limit: number, field: string, extra = ""): MaxOutputLookup {
  return { limit, field, message: `The provider's API reports ${limit.toLocaleString("en-GB")} tokens for this model (${field}).${extra} Change it if the model's own page says otherwise.` };
}

function none(message: string): MaxOutputLookup {
  return { limit: null, field: null, message };
}

export async function lookupMaxOutput(input: { api: ApiKind; baseUrl: string; modelId: string; key: string; anthropicVersion?: string }): Promise<MaxOutputLookup> {
  const modelId = input.modelId.trim();
  const key = input.key.trim();
  const clean = (text: string) => scrubProviderText(key.length >= 4 ? text.split(key).join("[redacted]") : text);
  if (input.api === "mock") return none("The mock model needs no limit.");
  if (!modelId) return none("Enter the model id first.");
  if (input.api === "openai-responses") return none("OpenAI's API does not report a model's maximum output. Enter the number from the model's page in OpenAI's documentation.");
  if (input.api !== "openai-compatible" && !key) return none("Enter the API key first: this API answers questions about a model only with a key.");

  const base = input.baseUrl.replace(/\/+$/, "");
  const host = new URL(base).host;
  const url =
    input.api === "openai-compatible" ? `${base}/models` : input.api === "gemini" ? `${base}/models/${encodeURIComponent(modelId.replace(/^models\//, ""))}` : `${base}/models/${encodeURIComponent(modelId)}`;
  const headers: Record<string, string> =
    input.api === "anthropic"
      ? { "x-api-key": key, "anthropic-version": input.anthropicVersion?.trim() || "" }
      : input.api === "gemini"
        ? { "x-goog-api-key": key }
        : key
          ? { authorization: `Bearer ${key}` }
          : {};
  if (input.api === "anthropic" && !headers["anthropic-version"]) delete headers["anthropic-version"];

  let response: Response;
  let raw: string;
  try {
    response = await fetch(url, { headers, signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) });
    raw = await response.text();
  } catch (error) {
    return none(`${host} could not be reached (${clean(error instanceof Error ? error.message : String(error))}). Enter the number by hand.`);
  }
  if (!response.ok) {
    const said = clean(raw.replace(/\s+/g, " ").trim()).slice(0, 300);
    if (response.status === 404 && input.api !== "openai-compatible") return none(`${host} does not know a model with this id (404). Check the model id.${said ? ` It said: ${said}` : ""}`);
    return none(`${host} answered ${response.status} when asked about the model, so nothing could be read.${said ? ` It said: ${said}` : ""} Enter the number by hand.`);
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return none(`${host} answered with something that is not JSON. Enter the number by hand.`);
  }

  if (input.api === "gemini") {
    const limit = positive(record(body).outputTokenLimit);
    return limit ? found(limit, "outputTokenLimit") : none("Google's API knows the model but reports no maximum output for it. Enter the number from the model's page.");
  }
  if (input.api === "anthropic") {
    const model = record(body);
    for (const field of ["max_tokens", "max_output_tokens"]) {
      const limit = positive(model[field]);
      if (limit) return found(limit, field);
    }
    return none("Anthropic's API knows the model but reports no maximum output for it. Enter the number from the model's page in Anthropic's documentation.");
  }
  const list = record(body).data;
  const entry = Array.isArray(list) ? list.map(record).find((row) => row.id === modelId) : undefined;
  if (!entry) return none(`The model list at ${host} has no model with exactly this id. Check the model id, or enter the number by hand.`);
  const top = positive(record(entry.top_provider).max_completion_tokens);
  if (top) {
    return found(top, "top_provider.max_completion_tokens", " That is the limit of the provider this reseller sends the model to first; another provider of the same model may allow less.");
  }
  return none(`${host} lists the model but reports no maximum output for it. Enter the number from the model's own page.`);
}
