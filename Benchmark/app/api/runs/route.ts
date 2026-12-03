import { listRuns } from "@/harness/read";
import { startModality3Run } from "@/harness/modality3";
import { parseModelSpec } from "@/providers";
import { fail, json, refuseForeign } from "@/server/http";
import { programVersions, setupProblem } from "@/setup/check";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return refuseForeign(request) ?? json({ runs: listRuns() });
}

export async function POST(request: Request): Promise<Response> {
  const refused = refuseForeign(request);
  if (refused) return refused;
  try {
    const body = (await request.json()) as { model?: unknown; key?: unknown; turns?: unknown; taskIds?: unknown; test?: unknown; tasksAtOnce?: unknown };
    const model = parseModelSpec(body.model);
    // Nothing starts while a required part is missing: better refused now than stopped half-way.
    const problem = await setupProblem();
    if (problem) return fail(problem);
    const key = typeof body.key === "string" ? body.key : "";
    const turns = body.turns === undefined || body.turns === "" ? 3 : Number(body.turns);
    const taskIds = Array.isArray(body.taskIds) ? body.taskIds.map(String) : [];
    const run = startModality3Run({ model, key, turns, taskIds, programs: await programVersions() });
    return json({ id: run.id });
  } catch (error) {
    return fail(error);
  }
}
