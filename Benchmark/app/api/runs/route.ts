import { listRuns } from "@/harness/read";
import { startRun } from "@/harness/run";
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
    const body = (await request.json()) as { model?: unknown; key?: unknown; turns?: unknown; taskIds?: unknown; test?: unknown; tasksAtOnce?: unknown; generator?: unknown };
    const model = parseModelSpec(body.model);
    // Nothing starts while a required part is missing: better refused now than stopped half-way.
    const problem = await setupProblem();
    if (problem) return fail(problem);
    const key = typeof body.key === "string" ? body.key : "";
    const turns = body.turns === undefined || body.turns === "" ? 3 : Number(body.turns);
    const taskIds = Array.isArray(body.taskIds) ? body.taskIds.map(String) : [];
    // Modality 3 (the model writes programs) unless the composition loop is asked for by name.
    const generator = body.generator === "composition" ? "composition" : "modality3";
    const run = startRun({ model, key, turns, taskIds, tasksAtOnce: body.tasksAtOnce as number | undefined, test: body.test === true, generator, programs: await programVersions() });
    return json({ id: run.id });
  } catch (error) {
    return fail(error);
  }
}
