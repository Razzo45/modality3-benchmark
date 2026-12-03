import { packsRoot } from "@/config";
import { fail, json, refuseForeign } from "@/server/http";
import { nextPackVersion, parseCsvRubric, parseRubricEvidence, parseRubricJson } from "@/tasks/draft";
import { listPackVersions, readTaskFolder } from "@/tasks/import";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const refused = refuseForeign(request);
  if (refused) return refused;
  try {
    const body = (await request.json()) as { kind?: string; text?: string; folder?: string };
    const versions = listPackVersions(packsRoot());
    const draft =
      body.kind === "folder"
        ? readTaskFolder(String(body.folder ?? ""))
        : body.kind === "csv"
          ? parseCsvRubric(String(body.text ?? ""))
          : body.kind === "json"
            ? parseRubricJson(JSON.parse(String(body.text ?? "")) as unknown)
            : body.kind === "rubric-evidence"
              ? parseRubricEvidence(JSON.parse(String(body.text ?? "")) as unknown)
              : null;
    if (!draft) return fail("Choose a folder, a CSV rubric, a JSON rubric, or a rubric-evidence file.");
    return json({ draft, suggestedVersion: nextPackVersion(versions), versions });
  } catch (error) {
    return fail(error);
  }
}
