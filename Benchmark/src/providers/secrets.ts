/**
 * The tested model's key. It arrives once from the run form, lives in this
 * process's memory against the run id, and is dropped when the run stops or
 * finishes. It is never written to disk, a log, or an error message.
 */

const KEYS: Map<string, string> = ((globalThis as { __benchKeys?: Map<string, string> }).__benchKeys ??= new Map());

export function holdKey(runId: string, key: string): void {
  const value = key.trim();
  if (value) KEYS.set(runId, value);
}

export function heldKey(runId: string): string {
  return KEYS.get(runId) ?? "";
}

export function dropKey(runId: string): void {
  KEYS.delete(runId);
}

const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const KEY_SHAPED = /\b(sk|rk|pk|or|key|xai|gsk)[-_][A-Za-z0-9_-]{16,}\b/g;
/** Google API keys have no separator after their prefix. */
const GOOGLE_KEY = /\bAIza[A-Za-z0-9_-]{20,}/g;
/** A key header or a key in a query string, as an API or a proxy might repeat it back. */
const KEY_HEADER = /\b(x-api-key|x-goog-api-key|api-key)(["']?\s*[:=]\s*["']?)[^\s"',;&]{8,}/gi;
const KEY_QUERY = /([?&]key=)[^\s"'&]{8,}/gi;

/**
 * Remove every key this process holds from a piece of text, plus anything shaped
 * like a bearer token. Everything that is saved or shown after a failure goes
 * through here.
 */
export function scrub(text: string): string {
  let out = text;
  const secrets = [...KEYS.values(), process.env.OPENROUTER_API_KEY?.trim() ?? ""].filter((value) => value.length >= 4);
  // Longest first, so a key that contains another is removed whole.
  for (const secret of secrets.sort((a, b) => b.length - a.length)) out = out.split(secret).join("[redacted]");
  return out.replace(BEARER, "$1 [redacted]").replace(KEY_SHAPED, "[redacted]").replace(GOOGLE_KEY, "[redacted]");
}

/**
 * For what an API said when it failed. On top of scrub, this removes the value of
 * a key header or a key query parameter, whatever the value looks like, in case
 * the API repeats one back cut short or re-encoded. It is not used on a model's
 * reply, where such text can be part of the work.
 */
export function scrubProviderText(text: string): string {
  return scrub(text).replace(KEY_HEADER, "$1$2[redacted]").replace(KEY_QUERY, "$1[redacted]");
}

export function scrubError(error: unknown): string {
  return scrub(error instanceof Error ? error.message : String(error));
}
