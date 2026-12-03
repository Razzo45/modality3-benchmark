import path from "node:path";
import { judgeConfig } from "@/config";
import { describeRun } from "@/harness/read";
import { RUN_ID, runDir } from "@/harness/store";
import { fail, json, refuseForeign } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  const refused = refuseForeign(request);
  if (refused) return refused;
  const { id } = await context.params;
  if (!RUN_ID.test(id)) return fail("Not a run id.", 404);
  try {
    const view = describeRun(id);
    if (!view) return fail("Run not found.", 404);
    const judge = judgeConfig();
    return json({ ...view, folder: path.resolve(runDir(id)), judgeNow: { mock: judge.mock, model: judge.model, locked: judge.locked } });
  } catch (error) {
    return fail(error, 500);
  }
}
