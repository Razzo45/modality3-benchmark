/**
 * The setup check: is everything the platform depends on in place?
 *
 * The rule is that the platform runs on any machine after `npm install`, with nothing to
 * install separately. So each program arrives as an npm package, and this check proves
 * that each one actually works here. The few things npm cannot bring (Node itself, the
 * task files, the judge's key) are checked too, with what to do about each.
 *
 * The eight Craft CLIs are the other exception. They are large programs, they stay on
 * this machine, and they are not kept in git. This check runs each one and keeps the
 * text it prints.
 *
 * It runs when the app starts, on the Setup page, and before a run is accepted, so a
 * missing part is reported at once and not half-way through a run.
 */
import fs from "node:fs";
import path from "node:path";
import { ghostscript, printerVersion } from "@/compose/pdf";
import { cacheDir, currentPackVersion, judgeConfig, packDir, runsDir } from "@/config";
import { generatorSettings, IMAGE_GENERATOR, SPEECH_GENERATOR, VIDEO_GENERATOR } from "@/generators/settings";
import { ffmpegVersion, ffprobeVersion, findFfmpeg, findFfprobe } from "@/media/ffmpeg";
import { FONT_COLLECTION_REVISION, fontCacheDir, fontFetchEnabled } from "@/media/fonts";
import { findLibreOffice, libreOfficeVersion, officeToPdf, stopLibreOffice } from "@/media/libreoffice";
import { taskContentDir } from "@/tasks";
import { inspectPdf, pdfPrintFacts } from "@/views/pdfInspect";
import { pdfRendererVersion, readPdf } from "@/views/pdfPages";
import { CRAFT_CLIS, checkCraftClis, type CraftCliCheck } from "../../scripts/check-craft-clis.mjs";
import { browserVersion, findBrowser } from "./browser";

export interface SetupItem {
  id: string;
  name: string;
  /** Where it comes from. */
  arrives: "npm install" | "this machine" | "your files";
  /** What it is used for. */
  neededFor: string;
  /** required: no run starts without it. optional: the app works, with the loss stated in the detail. */
  level: "required" | "optional";
  ok: boolean;
  /** Version or place when it is there; what is missing when it is not. */
  detail: string;
  /** What to do, when it is not there. */
  fix: string | null;
}

export interface SetupReport {
  at: string;
  /** True when every required part is in place. */
  ok: boolean;
  items: SetupItem[];
}

const firstLine = (error: unknown) => (error instanceof Error ? error.message : String(error)).split("\n")[0]!.trim();

type Probe = Omit<SetupItem, "ok" | "detail" | "fix"> & { run: () => Promise<{ ok: boolean; detail: string; fix?: string }> | { ok: boolean; detail: string; fix?: string } };

const REINSTALL = 'Run "npm install" in the project folder.';

/** Filled at the start of a check, so the eight CLI probes share one real run of each program. */
let craftNow: CraftCliCheck[] = [];

/** A one-page PDF with one line of text, small enough to keep here. */
const TINY_PDF = [
  "%PDF-1.4",
  "1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj",
  "2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj",
  "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj",
  "4 0 obj<</Length 37>>stream",
  "BT /F1 12 Tf 20 50 Td (Setup) Tj ET",
  "endstream endobj",
  "5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj",
  "trailer<</Root 1 0 R>>",
  "%%EOF",
].join("\n");

const PROBES: Probe[] = [
  {
    id: "node",
    name: "Node.js 24 or newer",
    arrives: "this machine",
    neededFor: "Running the app at all.",
    level: "required",
    run: () => {
      const major = Number(process.versions.node.split(".")[0]);
      return major >= 24
        ? { ok: true, detail: `Node ${process.versions.node}` }
        : { ok: false, detail: `This is Node ${process.versions.node}.`, fix: "Install Node 24 or newer from nodejs.org, then run npm install again." };
    },
  },
  {
    id: "browser",
    name: "Browser (Chrome for Testing)",
    arrives: "npm install",
    neededFor: "Opening HTML outputs to photograph them for the model's later turns and for the judge, and drawing SVG to PNG.",
    level: "required",
    run: async () => {
      const choice = await findBrowser();
      if (!choice.path) return { ok: false, detail: "Not found.", fix: choice.problem ?? 'Run "npm run setup" in the project folder with an internet connection.' };
      try {
        const version = await browserVersion();
        return { ok: true, detail: `${version}${choice.source === "BENCH_BROWSER" ? `, chosen by BENCH_BROWSER (${choice.path}). Screenshots may differ from the pinned browser's.` : ", the version pinned by this app"}` };
      } catch (error) {
        return { ok: false, detail: firstLine(error), fix: 'Run "npm run setup" in the project folder to download it again.' };
      }
    },
  },
  {
    id: "sharp",
    name: "Image library (sharp)",
    arrives: "npm install",
    neededFor: "Resizing and converting pictures for the model, the judge and built files.",
    level: "required",
    run: async () => {
      try {
        const sharp = (await import("sharp")).default;
        const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "#fff" } }).png().toBuffer();
        if (png.byteLength < 8) throw new Error("it produced no image");
        return { ok: true, detail: `sharp ${sharp.versions.sharp ?? ""} with libvips ${sharp.versions.vips ?? ""}`.trim() };
      } catch (error) {
        return { ok: false, detail: firstLine(error), fix: REINSTALL };
      }
    },
  },
  {
    id: "ffmpeg",
    name: "ffmpeg",
    arrives: "npm install",
    neededFor: "Cutting frames from videos, rewriting media a deck cannot play, and measuring sound.",
    level: "required",
    run: async () => {
      const choice = findFfmpeg();
      if (!choice.path) return { ok: false, detail: "Not found.", fix: choice.problem ?? REINSTALL };
      try {
        return { ok: true, detail: `${await ffmpegVersion()}${choice.source === "environment" ? `, chosen by BENCH_FFMPEG (${choice.path}). Results may differ from the build npm install brings.` : ""}` };
      } catch (error) {
        return { ok: false, detail: firstLine(error), fix: REINSTALL };
      }
    },
  },
  {
    id: "ffprobe",
    name: "ffprobe",
    arrives: "npm install",
    neededFor: "Measuring video and audio files: length, size, frame rate, streams.",
    level: "required",
    run: async () => {
      const choice = findFfprobe();
      if (!choice.path) return { ok: false, detail: "Not found.", fix: choice.problem ?? REINSTALL };
      try {
        return { ok: true, detail: `${await ffprobeVersion()}${choice.source === "environment" ? `, chosen by BENCH_FFPROBE (${choice.path}). Results may differ from the build npm install brings.` : ""}` };
      } catch (error) {
        return { ok: false, detail: firstLine(error), fix: REINSTALL };
      }
    },
  },
  {
    id: "libreoffice",
    name: "LibreOffice (WebAssembly build)",
    arrives: "npm install",
    neededFor: "Drawing the slides and pages of PowerPoint, Word and Excel files for the model and the judge.",
    level: "required",
    run: async () => {
      const program = findLibreOffice();
      if (!program.wasmDir) return { ok: false, detail: "Not found.", fix: program.problem ?? REINSTALL };
      try {
        const made = await officeToPdf(new TextEncoder().encode("Setup check\n"), "check.txt", []);
        await stopLibreOffice();
        const read = await readPdf(made.pdf, { maxPages: 1 });
        if (read.pageCount < 1) throw new Error("it converted a one-line document to a PDF with no page");
        return { ok: true, detail: await libreOfficeVersion() };
      } catch (error) {
        await stopLibreOffice().catch(() => undefined);
        return { ok: false, detail: firstLine(error), fix: REINSTALL };
      }
    },
  },
  {
    id: "pdf",
    name: "PDF drawing (pdf.js)",
    arrives: "npm install",
    neededFor: "Turning PDF pages, and the pages LibreOffice makes, into pictures and text.",
    level: "required",
    run: async () => {
      try {
        const read = await readPdf(new TextEncoder().encode(TINY_PDF), { maxPages: 1 });
        if (read.pages.length !== 1 || read.pages[0]!.bytes.byteLength < 100) throw new Error("it drew no page from a one-page PDF");
        return { ok: true, detail: pdfRendererVersion() };
      } catch (error) {
        return { ok: false, detail: firstLine(error), fix: REINSTALL };
      }
    },
  },
  {
    id: "ghostscript",
    name: "Ghostscript (WebAssembly build)",
    arrives: "npm install",
    neededFor: "Print PDFs: converting to CMYK or grey, writing PDF/X-4 and marking the trim and bleed edges.",
    level: "required",
    run: async () => {
      const dir = path.join(cacheDir(), "setup-check");
      const source = path.join(dir, "check.pdf");
      const made = path.join(dir, "check-cmyk.pdf");
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(source, TINY_PDF);
        fs.rmSync(made, { force: true });
        await ghostscript({ in: source, out: made, colorSpace: "cmyk", pdfx: true, bleedPt: 9, trimPt: { width: 182, height: 82 }, title: "Setup check" });
        const facts = pdfPrintFacts(await inspectPdf(new Uint8Array(fs.readFileSync(made))));
        if (!/PDF\/X-4/.test(facts.join("\n"))) throw new Error("it wrote a PDF that does not say it is PDF/X-4");
        return { ok: true, detail: printerVersion() };
      } catch (error) {
        return { ok: false, detail: firstLine(error), fix: REINSTALL };
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    id: "fonts",
    name: "Font collection",
    arrives: "this machine",
    neededFor: "Drawing text in the families a file names. Fonts are fetched once from a pinned revision of the Google Fonts collection and kept.",
    level: "optional",
    run: () => {
      const dir = fontCacheDir();
      const kept = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => !name.startsWith(".") && fs.existsSync(path.join(dir, name, ".complete"))).length : 0;
      if (!fontFetchEnabled()) {
        return { ok: false, detail: `Fetching is switched off (BENCH_FONT_FETCH). ${kept} families are kept in ${dir}; any other family is drawn in a fallback font, and the view says so.`, fix: "Remove BENCH_FONT_FETCH from .env.local to let the app fetch fonts." };
      }
      return { ok: true, detail: `${kept} families kept in ${dir}; others are fetched when first needed (internet needed then), from revision ${FONT_COLLECTION_REVISION.slice(0, 12)}. A family that cannot be had is drawn in a fallback font, and the view says so.` };
    },
  },
  {
    id: "pack",
    name: "Task pack",
    arrives: "your files",
    neededFor: "The tasks: each one's message, rubric and attached files.",
    level: "required",
    run: () => {
      const version = currentPackVersion();
      const dir = packDir(version);
      const file = path.join(dir, "pack.json");
      if (!fs.existsSync(file)) return { ok: false, detail: `No pack.json at ${dir}.`, fix: `Copy the task pack into ${dir}. Attached files are not kept in git, so they have to be copied with it.` };
      try {
        const pack = JSON.parse(fs.readFileSync(file, "utf8")) as { tasks?: { id?: string }[] };
        const tasks = pack.tasks ?? [];
        const missing: string[] = [];
        let files = 0;
        for (const task of tasks) {
          const id = String(task.id ?? "");
          let taskDir: string;
          try {
            taskDir = taskContentDir(version, id);
          } catch {
            missing.push(`${id}/task-body.md`);
            continue;
          }
          for (const name of ["task-body.md", "rubric.json", "inputs-manifest.json"]) {
            if (!fs.existsSync(path.join(taskDir, name))) missing.push(`${id}/${name}`);
          }
          const manifestFile = path.join(taskDir, "inputs-manifest.json");
          if (!fs.existsSync(manifestFile)) continue;
          for (const row of JSON.parse(fs.readFileSync(manifestFile, "utf8")) as { filename?: string }[]) {
            const name = path.basename(String(row.filename ?? ""));
            files += 1;
            if (!name || !fs.existsSync(path.join(taskDir, "inputs", name))) missing.push(`${id}/inputs/${name}`);
          }
        }
        if (!tasks.length) return { ok: false, detail: "pack.json lists no tasks.", fix: `Copy the task pack into ${dir}.` };
        if (missing.length) {
          return { ok: false, detail: `Pack ${version}: ${missing.length} file(s) missing: ${missing.slice(0, 8).join(", ")}${missing.length > 8 ? ", …" : ""}`, fix: `Copy the missing files into ${dir}. Attached files are not kept in git.` };
        }
        return { ok: true, detail: `Pack ${version}: ${tasks.length} task(s), ${files} attached file(s), all present` };
      } catch (error) {
        return { ok: false, detail: `The pack could not be read: ${firstLine(error)}`, fix: `Check ${file}.` };
      }
    },
  },
  {
    id: "runs",
    name: "Runs folder",
    arrives: "this machine",
    neededFor: "Saving everything a run produces.",
    level: "required",
    run: () => {
      const dir = runsDir();
      try {
        fs.mkdirSync(dir, { recursive: true });
        const probe = path.join(dir, `.write-test-${process.pid}`);
        fs.writeFileSync(probe, "ok");
        fs.rmSync(probe);
        return { ok: true, detail: dir };
      } catch (error) {
        return { ok: false, detail: `${dir} cannot be written: ${firstLine(error)}`, fix: "Make the folder writable, or set BENCH_RUNS_DIR to a folder that is." };
      }
    },
  },
  {
    id: "judge-key",
    name: "OpenRouter key for the judge",
    arrives: "your files",
    neededFor: "Real scores. The judge is called through OpenRouter with the platform's own key.",
    level: "optional",
    run: () => {
      const judge = judgeConfig();
      return judge.mock
        ? {
            ok: false,
            detail: "No key is set, so the judge is a stand-in that looks at nothing. Runs work, and every score is marked as a mock judge's.",
            fix: "Copy .env.example to .env.local, put the key after OPENROUTER_API_KEY=, and restart the app.",
          }
        : { ok: true, detail: `Set. Judge: ${judge.model}.` };
    },
  },
  {
    id: "generators",
    name: "Picture, video and speech generators",
    arrives: "your files",
    neededFor: "Tasks whose files hold generated pictures, video clips or speech. They are called through OpenRouter with the platform's own key, the same for every tested model.",
    level: "optional",
    run: () => {
      const settings = generatorSettings();
      const which = `Pictures: ${IMAGE_GENERATOR.model}. Video: ${VIDEO_GENERATOR.model}. Speech: ${SPEECH_GENERATOR.model}. The platform sets no limit on how much a task asks of them, and each item's cost is shown on the run page.`;
      if (settings.standIn) {
        return {
          ok: false,
          detail: `${process.env.BENCH_GENERATORS_MOCK?.trim() ? "The stand-ins were asked for (BENCH_GENERATORS_MOCK)" : "No key is set"}, so nothing is generated: a flat colour stands in for a picture, a test pattern for a clip and a tone for speech. Runs work, and every such file is marked as a stand-in.`,
          fix: process.env.BENCH_GENERATORS_MOCK?.trim() ? "Remove BENCH_GENERATORS_MOCK from .env.local and restart the app." : "Copy .env.example to .env.local, put the key after OPENROUTER_API_KEY=, and restart the app.",
        };
      }
      // Not called here: every call is paid for.
      return { ok: true, detail: `Key set. ${which} This check does not call them, because each call is paid for.` };
    },
  },
  ...CRAFT_CLIS.map((cli) => ({
    id: cli.id,
    name: `${cli.name} CLI`,
    arrives: "this machine" as const,
    neededFor: "The Modality 3 sandbox runs this program to build the files a task asks for.",
    level: "required" as const,
    run: () => {
      const found = craftNow.find((item) => item.id === cli.id);
      if (!found) return { ok: false, detail: "No response was recorded.", fix: "Run node scripts/check-craft-clis.mjs in the Benchmark folder." };
      return found.ok ? { ok: true, detail: found.response } : { ok: false, detail: found.response, fix: found.fix ?? undefined };
    },
  })),
];

let last: Promise<SetupReport> | null = null;

async function runAll(): Promise<SetupReport> {
  try {
    craftNow = checkCraftClis();
  } catch (error) {
    craftNow = CRAFT_CLIS.map((cli) => ({ ...cli, ok: false, response: firstLine(error), fix: "Run node scripts/check-craft-clis.mjs in the Benchmark folder." }));
  }
  const items: SetupItem[] = [];
  for (const { run, ...about } of PROBES) {
    let result: Awaited<ReturnType<Probe["run"]>>;
    try {
      result = await run();
    } catch (error) {
      result = { ok: false, detail: firstLine(error), fix: REINSTALL };
    }
    items.push({ ...about, ok: result.ok, detail: result.detail, fix: result.ok ? null : (result.fix ?? null) });
  }
  return { at: new Date().toISOString(), ok: items.every((item) => item.ok || item.level === "optional"), items };
}

/** The report. Kept for the life of the process unless a fresh one is asked for; a failed one is always taken again. */
export async function setupReport(fresh = false): Promise<SetupReport> {
  if (!fresh && last) {
    const kept = await last;
    if (kept.ok) return kept;
  }
  last = runAll();
  return last;
}

/** What is missing, in one message, or null when a run can start. */
export async function setupProblem(): Promise<string | null> {
  const report = await setupReport();
  if (report.ok) return null;
  const missing = report.items.filter((item) => !item.ok && item.level === "required");
  return `The app is not fully set up, so no run was started. ${missing.map((item) => `${item.name}: ${item.detail}${item.fix ? ` ${item.fix}` : ""}`).join(" ")} The Setup page lists every part.`;
}

/** The programs npm install brought, with their versions, for the run record. */
export async function programVersions(): Promise<Record<string, string>> {
  const report = await setupReport();
  return Object.fromEntries(report.items.filter((item) => item.ok && item.arrives === "npm install").map((item) => [item.id, item.detail]));
}

/** Printed when the app starts. */
export function setupLines(report: SetupReport): string[] {
  const lines: string[] = [];
  const missing = report.items.filter((item) => !item.ok);
  lines.push(report.ok ? `Setup check: every required part is in place (${report.items.filter((item) => item.ok).length} of ${report.items.length} checks passed).` : "Setup check: something is missing. No run can start until it is fixed.");
  for (const item of missing) {
    lines.push(`  ${item.level === "required" ? "MISSING" : "optional"}  ${item.name}: ${item.detail}`);
    if (item.fix) lines.push(`           ${item.fix}`);
  }
  return lines;
}
