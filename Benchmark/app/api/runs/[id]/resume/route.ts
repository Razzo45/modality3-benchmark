import { resumeRun } from "@/harness/run";
import { RUN_ID } from "@/harness/store";
import { fail, json, refuseForeign } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  const refused = refuseForeign(request);
  if (refused) return refused;
  const { id } = await context.params;
  if (!RUN_ID.test(id)) return fail("Not a run id.", 404);
  try {
    const body = (await request.json()) as { action?: unknown; key?: unknown };
    if (body.action !== "retry" && body.action !== "judge_last_good") return fail("Choose retry or judge_last_good.");
    resumeRun(id, body.action, typeof body.key === "string" ? body.key : "");
    return json({ ok: true });
  } catch (error) {
    return fail(error);
  }
}
