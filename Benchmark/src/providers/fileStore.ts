/**
 * Files sent by address instead of inside the request, for every API that has a file store.
 *
 * One rule decides what is uploaded, and it is the same for Gemini, Anthropic and OpenAI. It
 * is gdp's rule (src/lib/ai/gemini.ts, shouldInlineMedia, at commit 33db3d6): video and sound
 * never travel inside a request, a PDF over 2 MB does not, and nothing over 12 MB does. If what
 * is left still adds up to more than the request has room for, the largest go next until it fits.
 * A caller can also ask for everything to be uploaded (the judge does: each statement's call
 * then carries addresses only).
 *
 * A file is uploaded once. Its address is kept in the cache folder, under the file's content,
 * the API's address and a mark of the key, and is used again after the API confirms the file is
 * still there. Calls that need the same file at the same moment share one upload.
 *
 * The mark of the key is 12 characters of a one-way hash. An address belongs to the account
 * that uploaded the file, so two keys must not share one; the mark keeps them apart. The key
 * itself is never written, and cannot be worked back from the mark.
 */
import fs from "node:fs";
import { cacheDir } from "@/config";
import { readJson, sha256, writeJson } from "@/util";
import type { FilePart, ImagePart, ModelRequest, Part } from "./types";

export type Attachment = FilePart | ImagePart;

const MB = 1024 * 1024;
/** What the pictures and files inside one request may add up to (as base64), leaving room for the request's text. */
export const INLINE_ROOM = 17 * MB;
const ONE_FILE_INLINE_BYTES = 12 * MB;
const PDF_INLINE_BYTES = 2 * MB;

/** The size a part adds to a request, which carries it as base64. */
export function partBytes(part: Attachment): number {
  if (part.type === "image") return part.data.length;
  return part.data ? part.data.length : Math.ceil((part.bytes * 4) / 3);
}

export function alwaysUploaded(part: Attachment): boolean {
  const bytes = part.type === "image" ? Math.floor((part.data.length * 3) / 4) : part.bytes;
  if (/^(video|audio)\//.test(part.mime)) return true;
  if (part.mime === "application/pdf" && bytes > PDF_INLINE_BYTES) return true;
  return bytes > ONE_FILE_INLINE_BYTES;
}

/** Which of a request's attachments are uploaded. First what is always uploaded, then the largest until the rest fits. */
export function toUpload(files: Attachment[], all = false, room = INLINE_ROOM): Attachment[] {
  if (all) return files;
  const order = [...files].sort((a, b) => Number(alwaysUploaded(b)) - Number(alwaysUploaded(a)) || partBytes(b) - partBytes(a));
  let left = files.reduce((sum, part) => sum + partBytes(part), 0);
  const out: Attachment[] = [];
  for (const part of order) {
    if (left <= room && !alwaysUploaded(part)) break;
    out.push(part);
    left -= partBytes(part);
  }
  return out;
}

/** Hashing a large picture on every call of a long judging is wasted work, so a part's content key is kept with the part. */
const keys = new WeakMap<object, string>();
function contentKey(part: Attachment): string {
  const known = keys.get(part);
  if (known) return known;
  let key: string;
  if (part.type === "image" || part.data) key = sha256(part.data!).slice(0, 32);
  else {
    const stat = fs.statSync(part.path!);
    key = sha256(`${part.path}:${stat.size}:${stat.mtimeMs}`).slice(0, 32);
  }
  keys.set(part, key);
  return key;
}

export function fileBytes(part: Attachment): Buffer {
  if (part.type === "image") return Buffer.from(part.data, "base64");
  return part.data ? Buffer.from(part.data, "base64") : fs.readFileSync(part.path!);
}

export const nameOf = (part: Attachment) => (part.type === "image" ? part.label : part.filename);

/** A file store types a file from its name, so the name is given the extension of the type it is sent as (gdp, stagedUploadName). */
const UPLOAD_EXT: Record<string, string> = {
  "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/wav": "wav",
  "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "application/pdf": "pdf",
};
export function uploadName(name: string, mime: string): string {
  const ext = UPLOAD_EXT[mime.toLowerCase().split(";")[0]!.trim()];
  const base = name.trim().replace(/[^\w .()-]+/g, "_") || "file";
  if (!ext) return base.slice(0, 120);
  return `${base.replace(/\.[a-z0-9]{1,10}$/i, "") || "file"}.${ext}`.slice(0, 120);
}

/** An upload the API refused. `status` is the HTTP status, when there was one. */
export class UploadError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "UploadError";
  }
}

export interface StoredFile {
  /** What a request names the file by: a URI for Gemini, a file id for Anthropic and OpenAI. */
  ref: string;
  at: number;
  /** The type the API recorded for the file. */
  mime?: string;
  /** The API's own name for the file, where asking about it needs one (Gemini's files/abc). */
  name?: string;
}

const cacheFile = () => `${cacheDir()}/uploaded-files.json`;
const readStore = () => readJson<Record<string, StoredFile>>(cacheFile()) ?? {};

/** Uploads under way, and addresses confirmed in this process, by slot. */
const uploading = new Map<string, Promise<StoredFile>>();
const confirmed = new Map<string, { file: StoredFile; at: number }>();
const CONFIRM_EVERY_MS = 10 * 60_000;

export interface UploadOnce {
  /** gemini | anthropic | openai */
  store: string;
  baseUrl: string;
  key: string;
  part: Attachment;
  /** How long an address is trusted. Null when the API keeps a file until it is deleted. */
  ttlMs: number | null;
  upload(): Promise<Omit<StoredFile, "at">>;
  /**
   * Ask the API about a stored address. False for a clear "gone"; true when it is there; null when
   * the answer is unclear, which keeps the address (gdp, cachedGeminiUriDecision): a passing network
   * fault must not cause a second upload.
   */
  alive(stored: StoredFile): Promise<boolean | null>;
  signal?: AbortSignal;
}

export function uploadOnce(opts: UploadOnce): Promise<StoredFile> {
  const origin = opts.baseUrl.replace(/\/+$/, "");
  const slot = sha256(`${opts.store}\n${origin}\n${sha256(`benchmark file cache\n${opts.key}`).slice(0, 12)}\n${contentKey(opts.part)}\n${opts.part.mime}`).slice(0, 40);
  const sure = confirmed.get(slot);
  if (sure && Date.now() - sure.at < CONFIRM_EVERY_MS) return Promise.resolve(sure.file);
  const under = uploading.get(slot);
  if (under) return under;
  const work = (async () => {
    const cached = readStore()[slot];
    if (cached && (opts.ttlMs === null || Date.now() - cached.at < opts.ttlMs)) {
      let there: boolean | null = null;
      try {
        there = await opts.alive(cached);
      } catch (error) {
        if (opts.signal?.aborted) throw error;
      }
      if (there !== false) {
        if (there) confirmed.set(slot, { file: cached, at: Date.now() });
        return cached;
      }
    }
    const file: StoredFile = { ...(await opts.upload()), at: Date.now() };
    const all = readStore();
    all[slot] = file;
    writeJson(cacheFile(), all);
    confirmed.set(slot, { file, at: Date.now() });
    return file;
  })().finally(() => uploading.delete(slot));
  uploading.set(slot, work);
  return work;
}

/** The attachments of a request that are not uploaded yet. */
export function attachmentsOf(request: ModelRequest, wanted: (part: Part) => boolean): Attachment[] {
  return request.turns.flatMap((turn) => turn.parts.filter((part): part is Attachment => part.type !== "text" && !part.uri && wanted(part)));
}

/** The request with each uploaded part naming its address. */
export function withRefs(request: ModelRequest, refs: Map<Attachment, StoredFile>, keepBytes: boolean): ModelRequest {
  if (!refs.size) return request;
  return {
    ...request,
    turns: request.turns.map((turn) => ({
      ...turn,
      parts: turn.parts.map((part) => {
        const up = part.type === "text" ? undefined : refs.get(part);
        if (!up || part.type === "text") return part;
        if (part.type === "file") return { ...part, uri: up.ref, mime: up.mime ?? part.mime, ...(keepBytes ? {} : { data: undefined }) };
        return { ...part, uri: up.ref, mime: up.mime ?? part.mime, ...(keepBytes ? {} : { data: "" }) };
      }),
    })),
  };
}

/** A short text of what an API answered, for an error message. */
export const said = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 300);
