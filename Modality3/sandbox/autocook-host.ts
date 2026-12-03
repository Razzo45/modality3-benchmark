/**
 * Runs Autocook's builders from the main checkout.
 * Slide width and height are the program's values. An omitted size stays omitted
 * until the last turn, when generatePptx applies its own size.
 */
import fs from "node:fs";
import path from "node:path";
import { generateHtml } from "../autocook-main/src/autocook/generateHtml.ts";
import { generatePptx } from "../autocook-main/src/autocook/generatePptx.ts";
import { executeMediaTool, type MediaToolContext } from "../autocook-main/src/autocook/mediaTools.ts";

type Request = {
  op: string;
  plan?: Record<string, unknown>;
  name?: string;
  args?: Record<string, unknown>;
  scratch: string;
  deliverable: string;
  roots: string[];
  lastTurn?: boolean;
};

function underRoot(file: string, roots: string[]) {
  const resolved = path.resolve(file);
  return roots.some((root) => {
    const base = path.resolve(root);
    return resolved === base || resolved.startsWith(`${base}${path.sep}`);
  });
}

function assertFile(file: string, roots: string[], label: string) {
  if (!file || !path.isAbsolute(file)) throw new Error(`${label} is not a file on this machine`);
  if (!underRoot(file, roots)) throw new Error(`${label} is outside the task files`);
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new Error(`${label} is not a file on this machine`);
}

function omittedSlideSize(plan: Record<string, unknown>) {
  const missing: string[] = [];
  if (plan.width_in == null || plan.width_in === "") missing.push("width");
  if (plan.height_in == null || plan.height_in === "") missing.push("height");
  return missing;
}

async function main() {
  const request = JSON.parse(fs.readFileSync(process.argv[2], "utf8")) as Request;
  const outDir = path.join(request.scratch, "autocook");
  fs.mkdirSync(outDir, { recursive: true });
  if (request.op === "html") {
    const plan = request.plan || {};
    if (typeof plan.entry !== "string" || !plan.entry.trim()) {
      throw new Error("entry was left out. It was not filled in.");
    }
    if (!Array.isArray(plan.files) || plan.files.length === 0) {
      throw new Error("files was left out. It was not filled in.");
    }
    const result = await generateHtml({
      plan: plan as never,
      outDir,
    });
    const source = result.zipPath || result.entryPath;
    fs.copyFileSync(source, request.deliverable);
    return {
      ok: true,
      zip: Boolean(result.zipPath),
      files: result.written.map((file) => path.basename(file)),
      deliverable: request.deliverable,
    };
  }
  if (request.op === "pptx") {
    const plan = request.plan || {};
    if (!Array.isArray(plan.slides) || plan.slides.length === 0) {
      throw new Error("slides was left out. It was not filled in.");
    }
    const missing = omittedSlideSize(plan);
    if (missing.length && !request.lastTurn) {
      const named = missing.map((name) => `slide ${name}`).join(" and ");
      const verb = missing.length > 1 ? "were" : "was";
      throw new Error(`${named} ${verb} left unset. ${missing.length > 1 ? "They were" : "It was"} not filled in.`);
    }
    for (const slide of plan.slides as Array<{ elements?: Array<{ type?: string; image_file?: string }> }>) {
      for (const element of slide.elements || []) {
        if (element?.type !== "image_slot") continue;
        const file = typeof element.image_file === "string" ? element.image_file.trim() : "";
        if (file) assertFile(file, request.roots, "image_file");
      }
    }
    const result = await generatePptx({ plan: plan as never, outDir });
    fs.copyFileSync(result.pptxPath, request.deliverable);
    return { ok: true, deliverable: request.deliverable, images: result.imagePaths.length };
  }
  if (request.op === "media") {
    const name = String(request.name || "");
    const args = request.args || {};
    for (const key of ["source", "source_id", "file"]) {
      const value = args[key];
      if (typeof value === "string" && path.isAbsolute(value)) assertFile(value, request.roots, key);
    }
    for (const key of ["files", "inputs"]) {
      const value = args[key];
      if (!Array.isArray(value)) continue;
      for (const item of value) {
        if (typeof item === "string" && path.isAbsolute(item)) assertFile(item, request.roots, key);
      }
    }
    const ctx: MediaToolContext = {
      stagingDir: path.join(outDir, "compose_media"),
      staged: new Map(),
      namedReferencesOnly: true,
    };
    const result = await executeMediaTool(name, args, ctx);
    const id = String(args.id ?? "");
    const staged = ctx.staged.get(id);
    return { ok: true, ...result, absPath: staged?.absPath || "" };
  }
  throw new Error(`unknown autocook op ${request.op}`);
}

main()
  .then((result) => {
    fs.writeFileSync(process.argv[3], JSON.stringify(result));
  })
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    fs.writeFileSync(process.argv[3], JSON.stringify({ ok: false, error: message }));
  });
