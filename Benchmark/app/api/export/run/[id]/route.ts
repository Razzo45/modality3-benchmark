import { json, refuseForeign } from "@/server/http";
import { exportRun } from "@/results/export";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const refused = refuseForeign(request);
  if (refused) return refused;
  const { id } = await ctx.params;
  const value = exportRun(id);
  if (!value) return json({ error: "That run was not found." }, 404);
  return new Response(`${JSON.stringify(value, null, 2)}\n`, {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="benchmark-run-${id}.json"`,
      "cache-control": "no-store",
    },
  });
}
