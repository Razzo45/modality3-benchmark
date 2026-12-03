import { rejudgeRun } from "@/harness/run";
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
    const body = (await request.json()) as { mode?: unknown };
    rejudgeRun(id, body.mode === "replace_mock" ? "replace_mock" : "missing");
    return json({ ok: true });
  } catch (error) {
    return fail(error);
  }
}
