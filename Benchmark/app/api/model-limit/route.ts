import { AVAILABLE_APIS, checkBaseUrl, lookupMaxOutput, type ApiKind } from "@/providers";
import { fail, json, refuseForeign } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Asks the provider's API for a model's maximum output, for the run form to offer.
 * The key in the request is used for that one question. It is not kept, logged or written.
 */
export async function POST(request: Request): Promise<Response> {
  const refused = refuseForeign(request);
  if (refused) return refused;
  let key = "";
  try {
    const body = (await request.json()) as { api?: unknown; baseUrl?: unknown; modelId?: unknown; key?: unknown; anthropicVersion?: unknown };
    key = typeof body.key === "string" ? body.key.trim() : "";
    const api = String(body.api ?? "") as ApiKind;
    if (!AVAILABLE_APIS.includes(api)) throw new Error("Choose an API first.");
    const baseUrl = api === "mock" ? "" : checkBaseUrl(api, body.baseUrl);
    return json(await lookupMaxOutput({ api, baseUrl, modelId: String(body.modelId ?? ""), key, anthropicVersion: typeof body.anthropicVersion === "string" ? body.anthropicVersion : undefined }));
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    return fail(key.length >= 4 ? text.split(key).join("[redacted]") : text);
  }
}
