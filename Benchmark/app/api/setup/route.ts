import { setupReport } from "@/setup/check";
import { json, refuseForeign } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return refuseForeign(request) ?? json(await setupReport(true));
}
