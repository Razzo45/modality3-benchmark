import { currentPackVersion } from "@/config";
import { json, refuseForeign } from "@/server/http";
import { exportLeaderboard } from "@/results/export";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const refused = refuseForeign(request);
  if (refused) return refused;
  const asked = new URL(request.url).searchParams.get("version") ?? currentPackVersion();
  if (!/^\d+(?:\.\d+)*$/.test(asked)) return json({ error: "A pack version is numbers, like 0.1." }, 400);
  const value = exportLeaderboard(asked);
  return new Response(`${JSON.stringify(value, null, 2)}\n`, {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="benchmark-leaderboard-${asked}.json"`,
      "cache-control": "no-store",
    },
  });
}
