/**
 * Uploads to Anthropic's and OpenAI's file stores, so a request can name a file by its id.
 *
 * Built from each API's public documentation as read on 4 December 2026, and checked against a
 * stand-in that speaks the same format. Not yet called at api.anthropic.com or api.openai.com.
 *
 *   Anthropic   POST {base}/files   multipart, field "file"          anthropic-beta: files-api-2025-04-14
 *               a message names it as {"type": "image" | "document", "source": {"type": "file", "file_id"}}
 *   OpenAI      POST {base}/files   multipart, fields "purpose", "file"
 *               a response names it as {"type": "input_image" | "input_file", "file_id"}
 *
 * Both keep a file until it is deleted. Nothing here deletes one.
 *
 * A reseller that speaks one of these formats (OpenRouter does) has no such file store. For
 * OpenRouter nothing is uploaded; for any other address, a file store that answers "no such
 * endpoint" is remembered and the files travel inside the request, as they did before.
 */
import { attachmentsOf, fileBytes, nameOf, said, toUpload, uploadName, UploadError, uploadOnce, withRefs, type Attachment, type StoredFile } from "./fileStore";
import { settingsOf } from "./http";
import type { ModelRequest, ModelSpec, Part } from "./types";

export const ANTHROPIC_FILES_BETA = "files-api-2025-04-14";

type Store = "anthropic" | "openai";

/** Addresses whose file store answered that it does not exist. */
const absent = new Set<string>();

function hasStore(baseUrl: string): boolean {
  if (absent.has(baseUrl)) return false;
  try {
    return !/(^|\.)openrouter\.ai$/i.test(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

function headersFor(store: Store, spec: ModelSpec, key: string): Record<string, string> {
  if (store === "anthropic") return { "x-api-key": key, "anthropic-version": settingsOf(spec).anthropicVersion, "anthropic-beta": ANTHROPIC_FILES_BETA };
  return { authorization: `Bearer ${key}` };
}

async function upload(store: Store, spec: ModelSpec, key: string, part: Attachment, signal?: AbortSignal): Promise<StoredFile> {
  const base = spec.baseUrl.replace(/\/+$/, "");
  const label = store === "anthropic" ? "Anthropic's Files API" : "OpenAI's Files API";
  return uploadOnce({
    store,
    baseUrl: base,
    key,
    part,
    ttlMs: null,
    signal,
    alive: async (file) => {
      const got = await fetch(`${base}/files/${encodeURIComponent(file.ref)}`, { headers: headersFor(store, spec, key), signal });
      if (got.status === 404) return false;
      return got.ok ? true : null;
    },
    upload: async () => {
      const form = new FormData();
      // OpenAI wants the purpose before the file. A picture is "vision"; any other input file is "user_data".
      if (store === "openai") form.append("purpose", part.mime.startsWith("image/") ? "vision" : "user_data");
      form.append("file", new Blob([new Uint8Array(fileBytes(part))], { type: part.mime }), uploadName(nameOf(part), part.mime));
      const sent = await fetch(`${base}/files`, { method: "POST", headers: headersFor(store, spec, key), body: form, signal });
      const raw = await sent.text();
      if (!sent.ok) throw new UploadError(`${label} refused ${nameOf(part)} (${sent.status}: ${said(raw)}).`, sent.status);
      let id: unknown;
      try {
        id = (JSON.parse(raw) as Record<string, unknown>).id;
      } catch {
        /* handled below */
      }
      if (typeof id !== "string" || !id) throw new UploadError(`${label} answered without a file id for ${nameOf(part)}.`);
      return { ref: id };
    },
  });
}

/**
 * Upload what the shared rule says to upload and return the request naming those parts by file id.
 * The bytes stay with the part, so the size checks made before sending still see the picture.
 */
export async function stageByFileId(store: Store, spec: ModelSpec, request: ModelRequest, getKey: () => string, accepts: (part: Part) => boolean): Promise<ModelRequest> {
  if (!hasStore(spec.baseUrl)) return request;
  const sendImages = settingsOf(spec, request).sendImages;
  const chosen = toUpload(attachmentsOf(request, (part) => accepts(part) && (part.type === "file" || sendImages)), request.uploadAll);
  if (!chosen.length) return request;
  const key = getKey();
  const refs = new Map<Attachment, StoredFile>();
  for (const part of chosen) {
    try {
      refs.set(part, await upload(store, spec, key, part, request.signal));
    } catch (error) {
      // No file store at this address: send the files inside the request, now and for the rest of this process.
      if (error instanceof UploadError && (error.status === 404 || error.status === 405 || error.status === 501)) {
        absent.add(spec.baseUrl);
        return request;
      }
      throw error;
    }
  }
  return withRefs(request, refs, true);
}
