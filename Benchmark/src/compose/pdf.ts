/**
 * kind "pdf": an HTML document printed to a PDF by the platform's browser, and, when the
 * composition asks for print settings, rewritten by Ghostscript (colours in CMYK or grey,
 * PDF/X-4, trim and bleed boxes).
 *
 * Autocook (src/pipeline/composition.ts, htmlToPdf at commit 9d46a1b) prints HTML with a
 * browser too; the page-size handling, the fetched fonts and the whole print step are
 * written for this platform. Text stays text and vector drawing stays vector: the
 * browser writes them as such and Ghostscript keeps them.
 *
 * What the platform sets, because a PDF cannot be written without it:
 *   - backgrounds are printed (a browser leaves them out of a printout unless told to);
 *   - the page has no margin of the browser's own; the HTML sets any margin it wants;
 *   - pictures are kept at the pixels they have and stored without loss;
 *   - for PDF/X-4, the output intent is Ghostscript's own CMYK (or grey) profile, the
 *     only ones that arrive with it.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { PDFDocument, PDFName } from "pdf-lib";
import { rootDir } from "@/config";
import { fixedFontFaceCss, fontNote, planFonts, requestedFamilies } from "@/media/fonts";
import { launchBrowser } from "@/setup/browser";
import { packageVersion } from "@/setup/packages";
import { allowedRenderUrl } from "@/views/htmlRender";
import type { PrintSettings } from "./composition";

const LOAD_TIMEOUT_MS = 180_000;
const PRINT_TIMEOUT_MS = 600_000;
const GHOSTSCRIPT_TIMEOUT_MS = 30 * 60_000;

export interface PdfJob {
  /** The folder the HTML and its pictures are in. */
  folder: string;
  /** The HTML file inside it. */
  entry: string;
  dest: string;
  /** The trim size in inches, when the composition gives it. Without it the HTML's own @page size is used. */
  widthIn?: number;
  heightIn?: number;
  print?: PrintSettings;
  notes: string[];
}

let active = 0;
const waiting: (() => void)[] = [];

/** The CSS that sets the fetched fonts, added to the HTML before it is printed. */
export async function pdfFontCss(html: string, notes: string[]): Promise<string> {
  const fonts = await planFonts(requestedFamilies(html));
  const note = fontNote(fonts, "The platform's browser");
  if (note && !notes.includes(note)) notes.push(note);
  return fixedFontFaceCss(fonts, html);
}

export function printerVersion(): string {
  return `Ghostscript in WebAssembly (@okathira/ghostpdl-wasm ${packageVersion("@okathira/ghostpdl-wasm")})`;
}

/**
 * The browser measures a page in units of 1/300 inch and rounds up, so a page asked for
 * at 95.2 inches comes out 95.207 inches tall. The HTML is laid out from the page's
 * top-left corner, so the sliver is at the right and the bottom. This sets each page's
 * edge where it was asked for, which cuts off the sliver and nothing else.
 */
export async function exactPageSize(file: string, widthPt: number, heightPt: number): Promise<void> {
  const doc = await PDFDocument.load(fs.readFileSync(file), { updateMetadata: false });
  let changed = false;
  for (const page of doc.getPages()) {
    const box = page.getMediaBox();
    const extraWidth = box.width - widthPt;
    const extraHeight = box.height - heightPt;
    // Only the browser's rounding is taken off: a page that differs by more was made that size on purpose.
    if (extraWidth < -0.005 || extraHeight < -0.005 || extraWidth > 1 || extraHeight > 1) continue;
    if (extraWidth < 0.005 && extraHeight < 0.005) continue;
    page.setMediaBox(box.x, box.y + extraHeight, widthPt, heightPt);
    page.node.delete(PDFName.of("CropBox"));
    changed = true;
  }
  if (changed) fs.writeFileSync(file, await doc.save({ useObjectStreams: false }));
}

/** Print the HTML to `dest`. */
export async function writePdf(job: PdfJob): Promise<void> {
  const bleed = job.print?.bleed_in ?? 0;
  const sized = job.widthIn !== undefined && job.heightIn !== undefined;
  const needsPrint = Boolean(job.print && (job.print.bleed_in !== undefined || job.print.color_space || job.print.standard || job.print.title));
  const plain = needsPrint ? path.join(job.folder, ".browser.pdf") : job.dest;

  if (active >= 1) await new Promise<void>((resolve) => waiting.push(resolve));
  active += 1;
  try {
    const browser = await launchBrowser();
    try {
      const root = pathToFileURL(path.resolve(job.folder) + path.sep).href;
      const context = await browser.newContext({ deviceScaleFactor: 1 });
      await context.route("**/*", (route) => (allowedRenderUrl(route.request().url(), root) ? route.continue() : route.abort()));
      const page = await context.newPage();
      page.setDefaultTimeout(PRINT_TIMEOUT_MS);
      await page.goto(pathToFileURL(path.resolve(job.folder, job.entry)).href, { waitUntil: "load", timeout: LOAD_TIMEOUT_MS });
      await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined);
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      fs.mkdirSync(path.dirname(plain), { recursive: true });
      await page.pdf({
        path: plain,
        printBackground: true,
        margin: { top: "0", right: "0", bottom: "0", left: "0" },
        ...(sized ? { width: `${job.widthIn! + 2 * bleed}in`, height: `${job.heightIn! + 2 * bleed}in` } : { preferCSSPageSize: true }),
      });
    } catch (error) {
      throw new Error(`the HTML could not be printed to a PDF: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
    } finally {
      await browser.close().catch(() => undefined);
    }
    if (sized) await exactPageSize(plain, round((job.widthIn! + 2 * bleed) * 72), round((job.heightIn! + 2 * bleed) * 72));
    if (!needsPrint) return;
    const warnings = await ghostscript({
      in: plain,
      out: job.dest,
      colorSpace: job.print?.color_space ?? null,
      pdfx: job.print?.standard === "PDF/X-4",
      bleedPt: job.print?.bleed_in !== undefined ? round(bleed * 72) : null,
      trimPt: sized && job.print?.bleed_in !== undefined ? { width: round(job.widthIn! * 72), height: round(job.heightIn! * 72) } : null,
      title: job.print?.title ?? null,
    });
    for (const warning of warnings) job.notes.push(`Ghostscript: ${warning}`);
    fs.rmSync(plain, { force: true });
  } finally {
    active -= 1;
    waiting.shift()?.();
  }
}

const round = (value: number) => Math.round(value * 1000) / 1000;

interface GhostscriptJob {
  in: string;
  out: string;
  colorSpace: "cmyk" | "gray" | null;
  pdfx: boolean;
  bleedPt: number | null;
  trimPt: { width: number; height: number } | null;
  title: string | null;
}

/** Run scripts/print-pdf.mjs in its own process. Returns what Ghostscript warned about. */
export async function ghostscript(job: GhostscriptJob): Promise<string[]> {
  const script = path.join(rootDir(), "scripts", "print-pdf.mjs");
  if (!fs.existsSync(script)) throw new Error(`the print step is missing (expected ${script})`);
  const jobFile = `${job.out}.job.json`;
  fs.mkdirSync(path.dirname(job.out), { recursive: true });
  fs.writeFileSync(jobFile, JSON.stringify(job));
  try {
    const { code, stdout, stderr } = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      // The command is the Node this app runs on and a script of this project; no shell reads it.
      const child = spawn(process.execPath, [script, jobFile], { cwd: rootDir(), stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => child.kill(), GHOSTSCRIPT_TIMEOUT_MS);
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
      child.stderr.on("data", (chunk: Buffer) => (stderr = (stderr + chunk.toString("utf8")).slice(-4000)));
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });
    let result: { ok?: boolean; error?: string; warnings?: string[] } = {};
    try {
      result = JSON.parse(stdout.trim().split("\n").pop() ?? "{}") as typeof result;
    } catch {
      /* No answer: the process ended without one. */
    }
    if (result.ok && fs.existsSync(job.out)) return result.warnings ?? [];
    const memory = /out of memory|memory access|Cannot enlarge|allocation failed|RangeError/i.test(`${result.error ?? ""} ${stderr}`);
    throw new Error(
      memory
        ? "Ghostscript ran out of memory converting this PDF (this build has 2 GB to work in). Fewer or smaller pictures in the file would fit"
        : `Ghostscript could not write the print PDF: ${result.error ?? (stderr.trim().split("\n").pop() || `it ended with code ${code}`)}`,
    );
  } finally {
    fs.rmSync(jobFile, { force: true });
  }
}
