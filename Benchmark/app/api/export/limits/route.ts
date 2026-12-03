import { json, refuseForeign } from "@/server/http";
import { rateSheet } from "@/results/limits";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const refused = refuseForeign(request);
  if (refused) return refused;
  return new Response(`${JSON.stringify(rateSheet(), null, 2)}\n`, {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": 'attachment; filename="benchmark-rate-limits.json"',
      "cache-control": "no-store",
    },
  });
}
