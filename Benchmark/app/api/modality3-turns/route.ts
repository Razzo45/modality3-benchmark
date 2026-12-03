import fs from "node:fs";
import path from "node:path";
import { rootDir } from "@/config";
import { fail, json, refuseForeign } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function capFile(): string {
  return path.join(rootDir(), "modality3-turn-cap.json");
}

function readCap(): number {
  const file = capFile();
  const fallback = 3;
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, `${JSON.stringify({ maxTurns: fallback }, null, 2)}\n`);
    return fallback;
  }
  try {
    const body = JSON.parse(fs.readFileSync(file, "utf8")) as { maxTurns?: unknown };
    const maxTurns = Number(body.maxTurns);
    if (Number.isInteger(maxTurns) && maxTurns >= 1) return maxTurns;
  } catch {
    /* the stored value is replaced below */
  }
  fs.writeFileSync(file, `${JSON.stringify({ maxTurns: fallback }, null, 2)}\n`);
  return fallback;
}

export function GET(): Response {
  return json({ maxTurns: readCap() });
}

export async function POST(request: Request): Promise<Response> {
  const refused = refuseForeign(request);
  if (refused) return refused;
  try {
    const body = (await request.json()) as { maxTurns?: unknown };
    if (body.maxTurns === null) {
      fs.writeFileSync(capFile(), `${JSON.stringify({ maxTurns: 3 }, null, 2)}\n`);
      return json({ maxTurns: 3 });
    }
    const maxTurns = Number(body.maxTurns);
    if (!Number.isInteger(maxTurns) || maxTurns < 1) throw new Error("The Modality 3 turn cap is a whole number of at least 1.");
    fs.writeFileSync(capFile(), `${JSON.stringify({ maxTurns }, null, 2)}\n`);
    return json({ maxTurns });
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}
