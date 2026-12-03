import path from "node:path";
import { packsRoot, writeCurrentPackVersion } from "@/config";
import { fail, json, refuseForeign } from "@/server/http";
import { asDraft } from "@/tasks/draft";
import { placeTask } from "@/tasks/import";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface SaveBody {
  version?: string;
  useForNewRuns?: boolean;
  draft?: unknown;
}

export async function POST(request: Request): Promise<Response> {
  const refused = refuseForeign(request);
  if (refused) return refused;
  try {
    const { version, useForNewRuns, draft, files } = await readBody(request);
    const saved = placeTask({ packsRoot: packsRoot(), version, draft: asDraft(draft), files });
    if (useForNewRuns) writeCurrentPackVersion(saved.version);
    return json(saved);
  } catch (error) {
    return fail(error);
  }
}

async function readBody(request: Request): Promise<{ version: string; useForNewRuns: boolean; draft: unknown; files: { filename: string; data: Buffer }[] }> {
  const type = request.headers.get("content-type") ?? "";
  if (type.includes("multipart/form-data")) {
    const form = await request.formData();
    const payload = JSON.parse(String(form.get("payload") ?? "")) as SaveBody;
    const files: { filename: string; data: Buffer }[] = [];
    for (const item of form.getAll("files")) {
      if (item instanceof File) files.push({ filename: path.basename(item.name), data: Buffer.from(await item.arrayBuffer()) });
    }
    return { version: String(payload.version ?? ""), useForNewRuns: payload.useForNewRuns === true, draft: payload.draft, files };
  }
  const body = (await request.json()) as SaveBody;
  return { version: String(body.version ?? ""), useForNewRuns: body.useForNewRuns === true, draft: body.draft, files: [] };
}
