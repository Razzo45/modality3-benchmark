import fs from "node:fs";
import path from "node:path";
import { RUN_ID, taskDir } from "@/harness/store";
import { fail, refuseForeign } from "@/server/http";
import { safeJoin } from "@/util";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "text/plain; charset=utf-8",
  ".jsonl": "text/plain; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".zip": "application/zip",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
};

/**
 * Serves one file from a run folder. A page a model wrote is served sandboxed: it
 * can run its scripts, but it has no access to this app's pages or API.
 */
export async function GET(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  const refused = refuseForeign(request);
  if (refused) return refused;
  const { id } = await context.params;
  const url = new URL(request.url);
  const task = url.searchParams.get("task") ?? "";
  const rel = url.searchParams.get("path") ?? "";
  if (!RUN_ID.test(id) || !/^[a-z0-9][a-z0-9-]*$/.test(task) || !rel) return fail("Not found.", 404);
  const abs = safeJoin(taskDir(id, task), rel);
  if (!abs || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) return fail("Not found.", 404);
  const ext = path.extname(abs).toLowerCase();
  const type = TYPES[ext] ?? "application/octet-stream";
  const headers: Record<string, string> = {
    "content-type": type,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": "sandbox allow-scripts allow-pointer-lock",
  };
  if (type === "application/octet-stream" || ext === ".zip") headers["content-disposition"] = `attachment; filename="${path.basename(abs).replace(/[^\w.\-]+/g, "_")}"`;
  return new Response(new Uint8Array(fs.readFileSync(abs)), { headers });
}
