/**
 * Turns a file into the standard view a model can look at: text, measured facts
 * and pictures. The tested model and the judge both see files through this one
 * path, and every model gets the same view.
 *
 * Ported from gdp, src/lib/ai/media.ts (prepareFile) at commit 7722d45 (committed
 * code). Kept: the labels, the FILE FACTS block, the delivery record, the notice
 * for a file that cannot be read, and the HTML path (source in full plus browser
 * screenshots). Changed: gdp's database and bucket caches are a local folder keyed
 * by content hash. The judge always gets this one view. The tested model is sent the
 * file itself when its API accepts the type, and this view otherwise; an HTML page is photographed at two moments with its console
 * errors and network requests, and the page facts say that 3D is drawn in software,
 * so a frame rate seen in a screenshot is not read as the page's speed.
 *
 * Office files follow gdp's prepareOffice: the facts read from the package, the text,
 * and a still of every slide or page. Changed: the stills are drawn by the LibreOffice
 * that arrives with npm install, with the fonts the file names (src/media/libreoffice.ts);
 * a deck's embedded video and sound are listed slide by slide with their measured facts
 * and frames, and the still shows the poster frame where the video sits; the text is
 * given whole. A PDF is shown as page pictures with each page's size and text, and with
 * what the file says about print: its page boxes, PDF/X version, colour spaces and fonts.
 * A video is shown as sheets of frames marked with their time and number, its first and
 * last frame at full size, and its measured cuts with the first and last frame of each
 * shot; a sound through its measured facts. A
 * picture's transparency and, for flat artwork, its exact colours are measured, and a
 * transparent picture is shown over a checkerboard. An SVG is drawn by the browser that
 * arrives with npm install.
 */
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { cacheDir } from "@/config";
import { fontNote } from "@/media/fonts";
import { officeToPdf } from "@/media/libreoffice";
import { drawSvg, svgIntrinsicSize } from "@/media/svgDraw";
import { readJson, sha256, writeFileAtomic, writeJson } from "@/util";
import { fitsFile, type AcceptedFiles } from "@/providers/limits";
import { describeFileFactsAsync, imageSize } from "./fileFacts";
import { htmlVisualJudgeNote } from "./htmlJudgeNote";
import { CHECKER_NOTE, onChecker, pixelFacts } from "./imageFacts";
import { embeddedMedia, officeBytesForRender, officeEmbeddedImages, officeFontNames, officeManifest, officePreviewKind, officeTextDigest, type OfficeKind } from "./office";
import { MAX_RENDERED_PAGES, readPdf } from "./pdfPages";
import { inspectPdf, pdfPrintFacts } from "./pdfInspect";
import { clock, MAX_FRAME_SHEETS, type FrameSheet, type Shot, type VideoDetail, videoSheets } from "./videoSheets";
import { captureHtml, DESKTOP, MAX_PAGE_HEIGHT, MOBILE, SWEEP_SETTLE_MS, type HtmlCapture, type HtmlControl, type HtmlRequest } from "./htmlShots";

/** Bump when a view changes, so cached views are not reused across versions. */
export const VIEW_VERSION = "v4";
/** Longest side of a picture in the standard view. */
export const VIEW_IMAGE_MAX_SIDE = 1568;
const VIEW_IMAGE_MAX_BYTES = 1_500_000;
/** Text sent inside a label. Longer text travels as a file part, whole. */
export const SEND_TEXT_CHARS = 12_000;

export interface MediaPart {
  kind: "inline";
  mime: string;
  /** base64 */
  data: string;
  label: string;
}

/** The whole text of a file. Never clipped. */
export interface TextFilePart {
  kind: "text";
  text: string;
  label: string;
}

/** The file itself, sent only to a tested model whose API accepts the type. */
export interface FileViewPart {
  kind: "file";
  mime: string;
  filename: string;
  label: string;
  bytes: number;
  data?: string;
  path?: string;
}

export type ViewPart = string | MediaPart | TextFilePart | FileViewPart;

/** Pictures and bytes still free in the request the model is about to be sent. Shared across the files of one turn. */
export interface SendBudget {
  imagesLeft: number | null;
  bytesLeft: number | null;
}

export type Delivery = "native" | "pdf_from_office" | "page_images" | "frame_sheets" | "facts_only" | "text_digest" | "archive" | "unsupported";

export interface PreparedFile {
  id: string;
  name: string;
  parts: ViewPart[];
  /** How the file reached the model. Stored with the result. */
  delivery: Delivery;
  sha256: string;
  bytes: number;
  /** What the browser reported, for an HTML file. */
  page?: { consoleErrors: string[]; consoleErrorsFull?: string[]; requests: HtmlRequest[]; failure: string | null };
}

export interface SourceFile {
  id: string;
  name: string;
  absPath: string;
  /** An HTML deliverable: the folder with every file of the site and the page that opens it. */
  site?: { dir: string; entry: string };
}

export type Audience = "judge" | "model";

const EXT_MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", svg: "image/svg+xml",
  mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4",
  pdf: "application/pdf", txt: "text/plain", md: "text/markdown", csv: "text/csv", html: "text/html", htm: "text/html", css: "text/css",
  js: "text/javascript", mjs: "text/javascript", json: "text/plain",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  zip: "application/zip",
};

export function mimeOf(name: string): string {
  const ext = name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? "";
  return EXT_MIME[ext] || "application/octet-stream";
}

function viewCache(...parts: string[]): string {
  return path.join(cacheDir(), "views", ...parts);
}

/** One picture at the standard size: at most 1568 px on its longest side. */
async function standardImage(bytes: Uint8Array, digest: string): Promise<{ bytes: Uint8Array; mime: string; width: number; height: number; resized: boolean }> {
  const metaFile = viewCache(`img-${digest}-${VIEW_VERSION}.json`);
  const dataFile = viewCache(`img-${digest}-${VIEW_VERSION}.bin`);
  const cached = readJson<{ mime: string; width: number; height: number; resized: boolean }>(metaFile);
  if (cached && fs.existsSync(dataFile)) return { ...cached, bytes: new Uint8Array(fs.readFileSync(dataFile)) };

  const original = imageSize(bytes);
  const mime = sniffImageMime(bytes);
  const small = original && Math.max(original.width, original.height) <= VIEW_IMAGE_MAX_SIDE && bytes.byteLength <= VIEW_IMAGE_MAX_BYTES;
  let out: { bytes: Uint8Array; mime: string; width: number; height: number; resized: boolean };
  if (small && original && (mime === "image/png" || mime === "image/jpeg")) {
    out = { bytes, mime, width: original.width, height: original.height, resized: false };
  } else {
    const image = sharp(bytes, { limitInputPixels: false }).rotate().resize({ width: VIEW_IMAGE_MAX_SIDE, height: VIEW_IMAGE_MAX_SIDE, fit: "inside", withoutEnlargement: true });
    const alpha = (await sharp(bytes, { limitInputPixels: false }).metadata()).hasAlpha === true;
    const rendered = alpha ? await image.png({ compressionLevel: 9 }).toBuffer({ resolveWithObject: true }) : await image.jpeg({ quality: 85 }).toBuffer({ resolveWithObject: true });
    out = { bytes: new Uint8Array(rendered.data), mime: alpha ? "image/png" : "image/jpeg", width: rendered.info.width, height: rendered.info.height, resized: true };
  }
  writeFileAtomic(dataFile, out.bytes);
  writeJson(metaFile, { mime: out.mime, width: out.width, height: out.height, resized: out.resized });
  return out;
}

function sniffImageMime(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return "image/png";
  if (bytes[0] === 0x47 && bytes[1] === 0x49) return "image/gif";
  if (bytes[0] === 0x52 && bytes[8] === 0x57) return "image/webp";
  return "application/octet-stream";
}

function listFiles(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const abs = path.join(dir, name);
    if (fs.statSync(abs).isDirectory()) out.push(...listFiles(abs, base));
    else out.push(path.relative(base, abs).replace(/\\/g, "/"));
  }
  return out;
}

/** The browser capture of a site, taken at most once per content. */
async function cachedCapture(site: { dir: string; entry: string }): Promise<HtmlCapture> {
  const files = listFiles(site.dir);
  const key = sha256([VIEW_VERSION, site.entry, ...files.map((rel) => `${rel}:${sha256(fs.readFileSync(path.join(site.dir, rel)))}`)].join("\n")).slice(0, 32);
  const dir = viewCache(`html-${key}`);
  const meta = readJson<{
    shots: { view: "desktop" | "mobile"; moment: 1 | 2; atMs: number; file: string }[];
    sweep?: { controls: HtmlControl[]; shots: { control: number; did: string; file: string }[]; notes: string[] } | null;
    consoleErrors: string[];
    consoleErrorsFull?: string[];
    requests: HtmlRequest[];
    failure: string | null;
  }>(path.join(dir, "capture.json"));
  if (meta && meta.shots.every((shot) => fs.existsSync(path.join(dir, shot.file))) && (meta.sweep?.shots ?? []).every((shot) => fs.existsSync(path.join(dir, shot.file)))) {
    return {
      shots: meta.shots.map((shot) => ({ view: shot.view, moment: shot.moment, atMs: shot.atMs, mime: "image/jpeg" as const, bytes: new Uint8Array(fs.readFileSync(path.join(dir, shot.file))) })),
      sweep: meta.sweep
        ? { controls: meta.sweep.controls, notes: meta.sweep.notes, shots: meta.sweep.shots.map((shot) => ({ control: shot.control, did: shot.did, mime: "image/jpeg" as const, bytes: new Uint8Array(fs.readFileSync(path.join(dir, shot.file))) })) }
        : null,
      consoleErrors: meta.consoleErrors,
      ...(meta.consoleErrorsFull ? { consoleErrorsFull: meta.consoleErrorsFull } : {}),
      requests: meta.requests,
      failure: meta.failure,
    };
  }
  const capture = await captureHtml(site);
  // A page that could not be opened is not cached: the next look tries again.
  if (!capture.shots.length) return capture;
  const shots = capture.shots.map((shot) => {
    const file = `${shot.view}-${shot.moment}.jpg`;
    writeFileAtomic(path.join(dir, file), shot.bytes);
    return { view: shot.view, moment: shot.moment, atMs: shot.atMs, file };
  });
  const sweep = capture.sweep
    ? {
        controls: capture.sweep.controls,
        notes: capture.sweep.notes,
        shots: capture.sweep.shots.map((shot, index) => {
          const file = `sweep-${index + 1}.jpg`;
          writeFileAtomic(path.join(dir, file), shot.bytes);
          return { control: shot.control, did: shot.did, file };
        }),
      }
    : null;
  writeJson(path.join(dir, "capture.json"), { shots, sweep, consoleErrors: capture.consoleErrors, consoleErrorsFull: capture.consoleErrorsFull, requests: capture.requests, failure: capture.failure });
  return capture;
}

/**
 * The screenshot browser draws WebGL with SwiftShader so that every machine renders the
 * same picture. A live run showed a three.js page reading 9 fps there, which a model and
 * the judge would otherwise take as the page's own speed.
 */
export const SOFTWARE_3D_NOTE =
  "3D drawing: this browser draws WebGL in software, without a graphics card. A frame rate shown in a screenshot is therefore far lower than on an ordinary computer and is not evidence of how fast the page runs.";

const KIND_WORDS: Record<HtmlControl["kind"], string> = { slider: "slider", number: "number box", text: "text box", select: "drop-down", checkbox: "tick box", button: "button" };

/** The control sweep in words: what was found, what was done to each, and what was not tried. */
function sweepText(capture: HtmlCapture): string {
  const sweep = capture.sweep;
  if (!sweep) return "";
  if (!sweep.controls.length) {
    return `CONTROL SWEEP: the page has no slider, number box, text box, drop-down, tick box or button that the platform could find${sweep.notes.length ? ` (${sweep.notes.join(" ")})` : ""}. Dragging on the page, hovering, scrolling and keys were not tried.`;
  }
  const lines = [
    `CONTROL SWEEP (desktop view, after the two screenshots): the platform found ${sweep.controls.length} control(s) on the page and used them one at a time. Each slider and number box was moved to each end the page gives it, a number in a box with no ends was changed by 1, each drop-down was set to its other choices and each tick box switched; the first screen was photographed ${SWEEP_SETTLE_MS / 1000} seconds after each change, and the control was then put back. After that each button was pressed once, in page order, and photographed; a button is not undone, so a later photograph shows the page after the presses before it.`,
  ];
  sweep.controls.forEach((control, index) => {
    const done = sweep.shots.filter((shot) => shot.control === index).map((shot) => shot.did);
    const facts = [KIND_WORDS[control.kind], control.range ? `${control.range}` : "", control.kind === "button" ? "" : `was ${control.was === "" ? "empty" : control.was}`].filter(Boolean).join(", ");
    lines.push(`  ${index + 1}. "${control.name}" (${facts}): ${done.length ? `photographed ${done.join("; and ")}` : control.kind === "text" ? "not changed (it does not hold a number)" : "not photographed"}`);
  });
  for (const note of sweep.notes) lines.push(note);
  lines.push("Not tried: dragging on the page, hovering, scrolling, keys, controls the page draws itself without a standard input element, two controls used together, reloading the page, and leaving it running for longer than these few seconds. A state none of the photographs shows was not reached by the platform, which does not prove the page cannot reach it.");
  return lines.join("\n");
}

function pageFacts(capture: HtmlCapture): string {
  const watched = capture.shots.length ? Math.round(Math.max(...capture.shots.map((shot) => shot.atMs)) / 1000) : 0;
  const errors = capture.consoleErrors.length
    ? `Console errors (${capture.consoleErrors.length}):\n${capture.consoleErrors.map((row) => `  - ${row}`).join("\n")}`
    : "Console errors: none";
  const requests = capture.requests.length
    ? `Network requests on the desktop load (${capture.requests.length}):\n${capture.requests.map((row) => `  - ${row.url} → ${row.outcome === "blocked" ? "blocked by the platform (not a public web address)" : row.status === null ? "no answer" : row.status}`).join("\n")}`
    : "Network requests on the desktop load: none";
  const used = capture.sweep?.shots.length ? "its controls were used only in the control sweep described below, after the screenshots" : "nothing on it was clicked or typed";
  const sweep = sweepText(capture);
  return `PAGE FACTS (measured in a Chromium browser; the page was open for about ${watched} seconds in each view before any control was used, and ${used}; console errors include any that came up during the control sweep):\n${errors}\n${requests}\n${SOFTWARE_3D_NOTE}${sweep ? `\n${sweep}` : ""}`;
}

async function prepareHtml(file: SourceFile, role: string, audience: Audience, opts: { includeSource: boolean }): Promise<PreparedFile> {
  const site = file.site ?? { dir: path.dirname(file.absPath), entry: path.basename(file.absPath) };
  const entryAbs = path.join(site.dir, site.entry);
  const bytes = new Uint8Array(fs.readFileSync(file.absPath));
  const digest = sha256(bytes);
  const label = `${role}: ${file.name} (id ${file.id})`;
  const base = { id: file.id, name: file.name, sha256: digest, bytes: bytes.byteLength };
  const facts = await describeFileFactsAsync({ name: file.name, mime: mimeOf(file.name), size: bytes.byteLength, bytes });
  const members = listFiles(site.dir);
  const archive = members.length > 1;
  const capture = await cachedCapture(site).catch((error): HtmlCapture => ({ shots: [], sweep: null, consoleErrors: [], requests: [], failure: error instanceof Error ? error.message : String(error) }));

  const shotLabel = (view: "desktop" | "mobile", atMs: number) =>
    `${label} — ${view === "desktop" ? `desktop screenshot, ${DESKTOP.width}px wide` : `phone screenshot, ${MOBILE.width}px wide`}, about ${Math.round(atMs / 1000)} seconds after the page loaded`;
  const shotParts: MediaPart[] = capture.shots.map((shot) => ({ kind: "inline", mime: shot.mime, data: Buffer.from(shot.bytes).toString("base64"), label: shotLabel(shot.view, shot.atMs) }));
  for (const shot of capture.sweep?.shots ?? []) {
    const control = capture.sweep!.controls[shot.control]!;
    shotParts.push({
      kind: "inline",
      mime: shot.mime,
      data: Buffer.from(shot.bytes).toString("base64"),
      label: `${label} — control sweep, desktop first screen: ${KIND_WORDS[control.kind]} "${control.name}" ${shot.did}${control.kind === "button" ? "" : ` (it was ${control.was === "" ? "empty" : control.was})`}`,
    });
  }
  const moments = [...new Set(capture.shots.filter((shot) => shot.view === "desktop").map((shot) => Math.round(shot.atMs / 1000)))].join(" and ");
  const views = capture.shots.length
    ? `desktop ${DESKTOP.width}px wide, full page up to ${MAX_PAGE_HEIGHT}px tall; phone ${MOBILE.width}px wide, first screen; each at about ${moments} seconds after load`
    : undefined;
  const renderNote =
    audience === "judge"
      ? htmlVisualJudgeNote({ hasScreenshots: capture.shots.length > 0, views })
      : capture.shots.length
        ? `The page was opened in a browser and photographed (${views}).${capture.sweep?.shots.length ? " Its controls were then used one at a time and photographed (the control sweep below)." : " Nothing on it was clicked or typed."}`
        : `The page could not be opened in a browser, so there is no screenshot${capture.failure ? ` (${capture.failure})` : ""}.`;

  const parts: ViewPart[] = [];
  if (archive) {
    parts.push(`${label}\n${facts}\nARCHIVE with ${members.length} file(s); the page that opens it is ${site.entry}:\n${members.map((rel) => `  - ${rel}`).join("\n")}\n${renderNote}\n${pageFacts(capture)}`);
  } else {
    const text = fs.readFileSync(entryAbs, "utf8");
    parts.push(`${label}\n${facts}\n${opts.includeSource ? `HTML attached in full (${text.length} chars). Inspect the attached file, not a clipped digest.\n` : ""}${renderNote}\n${pageFacts(capture)}`);
  }
  if (opts.includeSource) {
    for (const rel of archive ? members : [site.entry]) {
      const abs = path.join(site.dir, rel);
      const mime = mimeOf(rel);
      if (mime.startsWith("text/")) {
        parts.push({ kind: "text", text: fs.readFileSync(abs, "utf8"), label: archive ? `${label} — ${rel}` : label });
      } else if (/^image\/(png|jpeg|webp|gif)$/.test(mime)) {
        const raw = new Uint8Array(fs.readFileSync(abs));
        const view = await standardImage(raw, sha256(raw));
        parts.push({ kind: "inline", mime: view.mime, data: Buffer.from(view.bytes).toString("base64"), label: `${label} — ${rel}` });
      } else {
        parts.push(`${label} — ${rel}: present in the archive (${mime}, ${fs.statSync(abs).size} bytes). Not shown as its own file.`);
      }
    }
  }
  parts.push(...shotParts);
  return { ...base, delivery: archive ? "archive" : "native", parts, page: { consoleErrors: capture.consoleErrors, ...(capture.consoleErrorsFull ? { consoleErrorsFull: capture.consoleErrorsFull } : {}), requests: capture.requests, failure: capture.failure } };
}

type Base = Pick<PreparedFile, "id" | "name" | "sha256" | "bytes">;

const inline = (bytes: Uint8Array, mime: string, label: string): MediaPart => ({ kind: "inline", mime, data: Buffer.from(bytes).toString("base64"), label });

/** Text inside the label when it is short, as a whole file part when it is long. */
function textParts(head: string, title: string, text: string, label: string): ViewPart[] {
  if (!text.trim()) return [head];
  if (text.length > SEND_TEXT_CHARS) return [`${head}\n${title} attached in full (${text.length} chars). Inspect the attached file, not a clipped digest.`, { kind: "text", text, label: `${label} — ${title.toLowerCase()}` }];
  return [`${head}\n--- ${title.toLowerCase()} (${text.length} chars) ---\n${text}\n--- end ---`];
}

interface PictureView {
  mime: string;
  width: number;
  height: number;
  resized: boolean;
  lines: string[];
  transparent: boolean;
}

/** A raster picture at the standard size, with its measured pixel facts; over a checkerboard when it is transparent. */
async function pictureView(bytes: Uint8Array, digest: string): Promise<PictureView & { bytes: Uint8Array }> {
  const metaFile = viewCache(`pic-${digest}-${VIEW_VERSION}.json`);
  const dataFile = viewCache(`pic-${digest}-${VIEW_VERSION}.bin`);
  const cached = readJson<PictureView>(metaFile);
  if (cached && fs.existsSync(dataFile)) return { ...cached, bytes: new Uint8Array(fs.readFileSync(dataFile)) };
  const view = await standardImage(bytes, digest);
  const facts = await pixelFacts(bytes).catch(() => ({ lines: [] as string[], transparent: false }));
  let shown = view.bytes;
  let mime = view.mime;
  if (facts.transparent) {
    shown = await onChecker(view.bytes, view.width, view.height);
    mime = "image/png";
    if (shown.byteLength > VIEW_IMAGE_MAX_BYTES) {
      shown = new Uint8Array(await sharp(shown).jpeg({ quality: 88 }).toBuffer());
      mime = "image/jpeg";
    }
  }
  const meta: PictureView = { mime, width: view.width, height: view.height, resized: view.resized, lines: facts.lines, transparent: facts.transparent };
  writeFileAtomic(dataFile, shown);
  writeJson(metaFile, meta);
  return { ...meta, bytes: shown };
}

interface SvgView {
  width: number;
  height: number;
  note: string | null;
  transparent: boolean;
  failure: string | null;
}

/** An SVG drawn by the platform's browser, scaled to the standard view. */
async function svgView(text: string, digest: string): Promise<SvgView & { bytes: Uint8Array | null }> {
  const metaFile = viewCache(`svg-${digest}-${VIEW_VERSION}.json`);
  const dataFile = viewCache(`svg-${digest}-${VIEW_VERSION}.png`);
  const cached = readJson<SvgView>(metaFile);
  if (cached && !cached.failure && fs.existsSync(dataFile)) return { ...cached, bytes: new Uint8Array(fs.readFileSync(dataFile)) };
  try {
    const declared = svgIntrinsicSize(text);
    if (!declared) throw new Error("the SVG declares no size (width and height, or a viewBox), so it cannot be drawn to pixels");
    const longest = Math.max(declared.width, declared.height);
    const scale = Math.min(VIEW_IMAGE_MAX_SIDE, Math.max(longest, 1024)) / longest;
    const drawn = await drawSvg(text, { width: Math.max(1, Math.round(declared.width * scale)), height: Math.max(1, Math.round(declared.height * scale)) });
    const facts = await pixelFacts(drawn.png).catch(() => ({ lines: [] as string[], transparent: false }));
    const shown = facts.transparent ? await onChecker(drawn.png, drawn.width, drawn.height) : new Uint8Array(drawn.png);
    const meta: SvgView = { width: drawn.width, height: drawn.height, note: fontNote(drawn.fonts, "The browser that drew this picture"), transparent: facts.transparent, failure: null };
    writeFileAtomic(dataFile, shown);
    writeJson(metaFile, meta);
    return { ...meta, bytes: shown };
  } catch (error) {
    // A failed drawing is not cached: the next look tries again.
    return { width: 0, height: 0, note: null, transparent: false, failure: error instanceof Error ? error.message : String(error), bytes: null };
  }
}

interface CachedPage {
  index: number;
  file: string;
  widthPt: number;
  heightPt: number;
  rotation: number;
  text: string;
}

interface PagesView {
  pageCount: number;
  pages: (CachedPage & { bytes: Uint8Array })[];
}

/** The pages of a PDF as pictures with their text, drawn at most once per content. */
async function cachedPages(pdf: Uint8Array, digest: string, maxPages = MAX_RENDERED_PAGES): Promise<PagesView> {
  const dir = viewCache(`pdf-${digest}-${VIEW_VERSION}-p${maxPages}`);
  const meta = readJson<{ pageCount: number; pages: CachedPage[] }>(path.join(dir, "pages.json"));
  if (meta && meta.pages.every((page) => fs.existsSync(path.join(dir, page.file)))) {
    return { pageCount: meta.pageCount, pages: meta.pages.map((page) => ({ ...page, bytes: new Uint8Array(fs.readFileSync(path.join(dir, page.file))) })) };
  }
  const read = await readPdf(pdf, { maxPages });
  const pages = read.pages.map((page) => {
    const file = `page-${page.index}.jpg`;
    writeFileAtomic(path.join(dir, file), page.bytes);
    return { index: page.index, file, widthPt: page.widthPt, heightPt: page.heightPt, rotation: page.rotation, text: page.text, bytes: page.bytes };
  });
  writeJson(path.join(dir, "pages.json"), { pageCount: read.pageCount, pages: pages.map(({ bytes: _bytes, ...rest }) => rest) });
  return { pageCount: read.pageCount, pages };
}

/** An Office file as the PDF LibreOffice makes of it, converted at most once per content. */
async function cachedOfficePdf(bytes: Uint8Array, digest: string, name: string): Promise<{ pdf: Uint8Array; note: string | null }> {
  const pdfFile = viewCache(`office-${digest}-${VIEW_VERSION}.pdf`);
  const metaFile = viewCache(`office-${digest}-${VIEW_VERSION}.json`);
  const cached = readJson<{ note: string | null }>(metaFile);
  if (cached && fs.existsSync(pdfFile)) return { pdf: new Uint8Array(fs.readFileSync(pdfFile)), note: cached.note };
  const [copy, families] = await Promise.all([officeBytesForRender(bytes), officeFontNames(bytes)]);
  const made = await officeToPdf(copy, name, families);
  const note = fontNote(made.fonts, "LibreOffice, which drew the stills,");
  writeFileAtomic(pdfFile, made.pdf);
  writeJson(metaFile, { note });
  return { pdf: made.pdf, note };
}

interface SheetMeta {
  file: string;
  frames: FrameSheet["frames"];
}

interface SheetsView {
  durationSec: number;
  fps: number;
  totalFrames: number;
  frameCount: number;
  stepSec: number;
  width: number;
  height: number;
  sheets: SheetMeta[];
  first: string | null;
  last: string | null;
  shots: Shot[] | null;
  shotsShown: number;
  shotSheets: SheetMeta[];
  detail: VideoDetail;
}

type LoadedSheets = SheetsView & { images: Map<string, Uint8Array> };

/** The pictures of a video (frame sheets, first and last frame, shot sheets), cut at most once per content. */
async function cachedSheets(absPath: string, digest: string, opts: { maxSheets: number; detail: VideoDetail; viewSide?: number }): Promise<LoadedSheets | null> {
  const dir = viewCache(`video-${digest}-${VIEW_VERSION}-${opts.maxSheets}-${opts.detail}-s${opts.viewSide ?? 0}`);
  const names = (view: SheetsView) => [...view.sheets, ...view.shotSheets].map((sheet) => sheet.file).concat([view.first, view.last].filter((name): name is string => Boolean(name)));
  const load = (view: SheetsView): LoadedSheets => ({ ...view, images: new Map(names(view).map((name) => [name, new Uint8Array(fs.readFileSync(path.join(dir, name)))])) });
  const meta = readJson<SheetsView>(path.join(dir, "sheets.json"));
  if (meta && names(meta).every((name) => fs.existsSync(path.join(dir, name)))) return load(meta);
  const made = await videoSheets(absPath, { maxSheets: opts.maxSheets, detail: opts.detail, viewSide: opts.viewSide ?? VIEW_IMAGE_MAX_SIDE }).catch(() => null);
  if (!made) return null;
  const keep = (name: string, bytes: Uint8Array | null) => {
    if (!bytes) return null;
    writeFileAtomic(path.join(dir, name), bytes);
    return name;
  };
  const view: SheetsView = {
    durationSec: made.durationSec,
    fps: made.fps,
    totalFrames: made.totalFrames,
    frameCount: made.frameCount,
    stepSec: made.stepSec,
    width: made.width,
    height: made.height,
    sheets: made.sheets.map((sheet, index) => ({ file: keep(`sheet-${index + 1}.jpg`, sheet.bytes)!, frames: sheet.frames })),
    first: keep("first.jpg", made.first),
    last: keep("last.jpg", made.last),
    shots: made.shots,
    shotsShown: made.shotsShown,
    shotSheets: made.shotSheets.map((sheet, index) => ({ file: keep(`shots-${index + 1}.jpg`, sheet.bytes)!, frames: sheet.frames })),
    detail: opts.detail,
  };
  writeJson(path.join(dir, "sheets.json"), view);
  return load(view);
}

/** Shots listed in words. A longer list says how many more there are. */
const MAX_SHOTS_LISTED = 200;

function sheetsText(view: SheetsView): string {
  const lines: string[] = [];
  const step = view.frameCount > 1 ? `, one every ${view.stepSec.toFixed(view.stepSec < 10 ? 2 : 1)} seconds from the first frame to the last` : "";
  lines.push(
    `The video is shown as ${view.frameCount} frame(s)${step}, on ${view.sheets.length} sheet(s). Each frame carries its time as minutes:seconds and its frame number (f0 is the first frame; the video has ${view.totalFrames} frames, so the last is f${view.totalFrames - 1}).`,
  );
  if (view.first || view.last) lines.push(`The first frame and the last frame are also shown on their own, at ${view.width > VIEW_IMAGE_MAX_SIDE || view.height > VIEW_IMAGE_MAX_SIDE ? "the size pictures are shown at" : "the video's own size"}.`);
  if (view.shots) {
    if (view.shots.length === 1) {
      lines.push("Cuts, measured: none. No frame differs abruptly from the frame before it, so the video is one shot, or its shots are joined by fades or dissolves, which this measurement does not find.");
    } else {
      lines.push(
        `Cuts, measured: the picture changes abruptly from one frame to the next at ${view.shots.length - 1} place(s), which makes ${view.shots.length} shots. A fade or dissolve between two shots is not found by this measurement, and a sudden change inside one shot (a flash, a light switched on) can be counted as a cut.`,
      );
      for (const shot of view.shots.slice(0, MAX_SHOTS_LISTED)) {
        lines.push(`  Shot ${shot.index}: frames ${shot.firstFrame} to ${shot.lastFrame} (${clock(shot.startSec)} to ${clock(shot.endSec)}, ${(shot.endSec - shot.startSec).toFixed(2)} s)`);
      }
      if (view.shots.length > MAX_SHOTS_LISTED) lines.push(`  (${view.shots.length - MAX_SHOTS_LISTED} more shots not listed)`);
      if (view.shotSheets.length) {
        lines.push(
          `The first and the last frame of ${view.shotsShown < view.shots.length ? `the first ${view.shotsShown} shots` : "each shot"} are shown on ${view.shotSheets.length} shot sheet(s), marked with the shot's number.`,
        );
      }
    }
  } else if (view.detail !== "sheets") lines.push("Cuts could not be measured for this video.");
  lines.push("Motion between the frames shown and the sound are not shown; FILE FACTS give the measured length, frame rate and audio levels.");
  return lines.join("\n");
}

function sheetParts(view: LoadedSheets, label: string): MediaPart[] {
  const parts: MediaPart[] = [];
  if (view.first) parts.push(inline(view.images.get(view.first)!, "image/jpeg", `${label} — the first frame (f0, 0:00.00)`));
  if (view.last) parts.push(inline(view.images.get(view.last)!, "image/jpeg", `${label} — the last frame (f${view.totalFrames - 1}, ${clock((view.totalFrames - 1) / view.fps)})`));
  for (const [index, sheet] of view.sheets.entries()) {
    const from = sheet.frames[0]!;
    const to = sheet.frames[sheet.frames.length - 1]!;
    parts.push(inline(view.images.get(sheet.file)!, "image/jpeg", `${label} — frames ${clock(from.time)} to ${clock(to.time)} (sheet ${index + 1} of ${view.sheets.length})`));
  }
  for (const [index, sheet] of view.shotSheets.entries()) {
    const from = sheet.frames[0]!;
    const to = sheet.frames[sheet.frames.length - 1]!;
    parts.push(inline(view.images.get(sheet.file)!, "image/jpeg", `${label} — first and last frame of ${from.shot === to.shot ? `shot ${from.shot}` : `shots ${from.shot} to ${to.shot}`} (shot sheet ${index + 1} of ${view.shotSheets.length})`));
  }
  return parts;
}

/** What the PDF says about print, read from the file at most once per content. Empty when it cannot be read. */
async function cachedPrintFacts(bytes: Uint8Array, digest: string): Promise<string[]> {
  const file = viewCache(`pdf-${digest}-${VIEW_VERSION}`, "print.json");
  const cached = readJson<{ lines: string[] }>(file);
  if (cached) return cached.lines;
  const lines = await inspectPdf(bytes).then(pdfPrintFacts).catch(() => []);
  writeJson(file, { lines });
  return lines;
}

async function preparePdf(bytes: Uint8Array, label: string, facts: string, base: Base, maxPages = MAX_RENDERED_PAGES): Promise<PreparedFile> {
  let view: PagesView;
  try {
    view = await cachedPages(bytes, base.sha256, maxPages);
  } catch (error) {
    return { ...base, delivery: "unsupported", parts: [`${label}\n${facts}\nNOT ATTACHED: the PDF could not be opened (${error instanceof Error ? error.message.split("\n")[0] : String(error)}). Statements that depend on its content must be answered No, with that reason as evidence.`] };
  }
  const print = await cachedPrintFacts(bytes, base.sha256);
  const printText = print.length ? `\nPRINT FACTS, read from the file itself (the page pictures do not show these):\n${print.join("\n")}` : "";
  // The scale of each page picture, so a distance on the page can be read off its picture.
  const sizes = await Promise.all(
    view.pages.map(async (page) => {
      const picture = await sharp(page.bytes).metadata().catch(() => null);
      const scale = picture?.width && page.widthPt > 0 ? `; its picture below is ${picture.width} x ${picture.height} px and shows the whole page, edge to edge, at ${(picture.width / (page.widthPt / 72)).toFixed(1)} px to the inch` : "";
      return `  Page ${page.index}: ${page.widthPt} x ${page.heightPt} pt (${(page.widthPt / 72).toFixed(2)} x ${(page.heightPt / 72).toFixed(2)} in)${page.rotation ? `, rotated ${page.rotation} degrees` : ""}${scale}`;
    }),
  );
  const extra = view.pageCount > view.pages.length ? ` Only the first ${view.pages.length} of ${view.pageCount} pages are shown.` : "";
  const text = view.pages.map((page) => `[Page ${page.index}]\n${page.text || "(no text on this page)"}`).join("\n\n");
  const hasText = view.pages.some((page) => page.text);
  const head = `${label}\n${facts}${printText}\nPage sizes as displayed:\n${sizes.join("\n")}\nThe ${view.pages.length} JPEG image(s) below are pictures of its pages, drawn by the platform in RGB for viewing; they are not the file's own format, and their colours are a screen rendering of the file's colours.${extra}${hasText ? "" : "\nThe PDF has no text that can be read out: what it says is in the page pictures only."}`;
  return {
    ...base,
    delivery: "page_images",
    parts: [...textParts(head, "Text of the pages", hasText ? text : "", label), ...view.pages.map((page) => inline(page.bytes, "image/jpeg", `${label} — page ${page.index} of ${view.pageCount}`))],
  };
}

async function prepareOffice(bytes: Uint8Array, kind: OfficeKind, name: string, label: string, facts: string, base: Base, maxPages = MAX_RENDERED_PAGES): Promise<PreparedFile> {
  const [manifest, text, media] = await Promise.all([
    officeManifest(bytes, kind).catch(() => null),
    officeTextDigest(bytes, kind).catch(() => ""),
    kind === "pptx" ? embeddedMedia(bytes).catch(() => []) : Promise.resolve([]),
  ]);
  const unit = kind === "pptx" ? "slide" : "page";
  const KIND = kind.toUpperCase();
  const allFacts = `${facts}${manifest ? `\n${manifest.replace(/^Kind: [^\n]*\n/, "")}` : ""}`;

  const mediaParts: ViewPart[] = [];
  const mediaLines: string[] = [];
  for (const [index, item] of media.entries()) {
    const where = item.box ? `, placed ${item.box.x}% from the left and ${item.box.y}% from the top, ${item.box.w}% of the slide wide and ${item.box.h}% tall` : "";
    mediaLines.push(`  Slide ${item.slide}: ${item.kind} ${item.name}${where}`);
    const mediaLabel = `${label} — slide ${item.slide}, embedded ${item.kind} ${item.name}`;
    const mediaFacts = await describeFileFactsAsync({ name: item.name, mime: mimeOf(item.name), size: item.bytes.byteLength, bytes: item.bytes });
    let sheets: Awaited<ReturnType<typeof cachedSheets>> = null;
    if (item.kind === "video") {
      const temp = path.join(viewCache("tmp"), `${sha256(item.bytes).slice(0, 24)}-${index}${path.extname(item.name).toLowerCase()}`);
      writeFileAtomic(temp, item.bytes);
      try {
        sheets = await cachedSheets(temp, sha256(item.bytes), { maxSheets: 1, detail: "sheets" });
      } finally {
        fs.rmSync(temp, { force: true });
      }
    }
    mediaParts.push(`${mediaLabel}\n${mediaFacts}\n${sheets ? sheetsText(sheets) : item.kind === "video" ? "No frame could be cut from this video, so it is described by its facts only." : "The sound is described by its measured facts only."}`);
    if (sheets) mediaParts.push(...sheetParts(sheets, mediaLabel));
  }
  const mediaText = mediaLines.length ? `\nEmbedded video and sound, read from the package (they play inside the deck):\n${mediaLines.join("\n")}` : "";

  let rendered: { pdf: Uint8Array; note: string | null } | null = null;
  let pages: PagesView | null = null;
  let failure = "";
  try {
    rendered = await cachedOfficePdf(bytes, base.sha256, name);
    pages = await cachedPages(rendered.pdf, sha256(rendered.pdf), maxPages);
  } catch (error) {
    failure = error instanceof Error ? error.message.split("\n")[0]! : String(error);
  }

  if (pages && pages.pages.length > 0) {
    const extra = pages.pageCount > pages.pages.length ? ` First ${pages.pages.length} ${unit}s only.` : "";
    const posterNote = media.length ? " Where a slide holds a video, the still shows the video's poster picture in its place; the frames of each embedded video follow the stills." : "";
    const head = `${label}\n${allFacts}${mediaText}\nThis is a ${KIND} file. The ${pages.pages.length} JPEG image(s) below are rendered ${unit} stills of that file, drawn by LibreOffice; they are not the file's own format, and PowerPoint, Word or Excel may break lines slightly differently. FILE FACTS decide kind, ${unit} count, packaged size, and whether embedded pictures are stretched. Inspect each still for layout, colour, typography and photographs. Stills may crop instead of stretch; FILE FACTS Pictures lines are authoritative for stretch/squash. Animations and transitions are not in the stills.${posterNote}${extra}${rendered?.note ? `\nFonts: ${rendered.note}` : ""}`;
    return {
      ...base,
      delivery: "pdf_from_office",
      parts: [
        ...textParts(head, "Text digest", text, label),
        ...pages.pages.map((page) => inline(page.bytes, "image/jpeg", `${label} — ${unit} ${page.index} of ${pages.pageCount}`)),
        ...mediaParts,
      ],
    };
  }

  const embedded = await officeEmbeddedImages(bytes, kind).catch(() => []);
  const imageParts: MediaPart[] = [];
  for (const [index, image] of embedded.entries()) {
    try {
      const view = await standardImage(image.bytes, sha256(image.bytes));
      imageParts.push(inline(view.bytes, view.mime, `${label} — embedded ${image.name} (${index + 1}/${embedded.length})`));
    } catch {
      // A picture that cannot be read is left out; the count below is of those shown.
    }
  }
  const why = failure ? ` (${failure})` : "";
  const renderNote = imageParts.length
    ? `NO FULL-PAGE RENDER: LibreOffice did not produce ${unit} stills${why}. ${imageParts.length} embedded image(s) from the package are attached. FILE FACTS are authoritative for counts, fonts, aspect and media presence. Judge photograph/asset claims from the attached images. Only answer No with "no render available" for ${unit}-level layout, spacing or typography you cannot see.`
    : `NO RENDER AVAILABLE${why}: only the text content below was extracted. Visual statements that need a page layout, colour or typography appearance cannot be verified and must be answered No with evidence "no render available". FILE FACTS still support format counts and embedded-media presence.`;
  return {
    ...base,
    delivery: "text_digest",
    parts: [...textParts(`${label}\n${allFacts}${mediaText}\n${renderNote}`, "Text digest", text || "(the package could not be read)", label), ...imageParts, ...mediaParts],
  };
}

/** A file kept inline only up to this size; a larger one is read from disk when the request is built. */
const KEEP_INLINE_BYTES = 32 * 1024 * 1024;

function spend(view: PreparedFile, budget?: SendBudget): void {
  if (!budget) return;
  for (const part of view.parts) {
    if (typeof part === "string" || part.kind === "text") continue;
    const bytes = part.kind === "inline" ? part.data.length : Math.ceil((part.bytes * 4) / 3);
    if (part.kind === "inline" && budget.imagesLeft !== null) budget.imagesLeft = Math.max(0, budget.imagesLeft - 1);
    if (budget.bytesLeft !== null) budget.bytesLeft = Math.max(0, budget.bytesLeft - bytes);
  }
}

function noted(view: PreparedFile, note: string): PreparedFile {
  const first = view.parts[0];
  if (typeof first === "string") view.parts[0] = `${note}\n\n${first}`;
  else view.parts.unshift(note);
  return view;
}

function itself(file: SourceFile, bytes: Uint8Array, mime: string, label: string, head: string, base: Base): PreparedFile {
  const part: FileViewPart = {
    kind: "file", mime, filename: file.name, label, bytes: bytes.byteLength, path: file.absPath,
    ...(bytes.byteLength <= KEEP_INLINE_BYTES ? { data: Buffer.from(bytes).toString("base64") } : {}),
  };
  return { ...base, delivery: "native", parts: [head, part] };
}

function limitText(bytes: number, send: AcceptedFiles): string {
  const limit = send.maxFileBytes ?? send.requestBytes ?? 0;
  return `The file is ${(bytes / 1024 / 1024).toFixed(1)} MB and this API takes at most ${(limit / 1024 / 1024).toFixed(0)} MB for one file in a request, so the file itself was not sent. What follows is a converted view.`;
}

/**
 * The standard view of one file.
 * `includeSource: false` leaves out an HTML file's own text, for the tested model's
 * inspection turn, where the same text already sits in the composition entry.
 * `delivered: true` marks a file the tested model made, as against one the task attached:
 * a delivered video is also shown by its first and last frame at full size.
 * `send` is for the tested model. The judge keeps this view, except on a direct route to an
 * API that takes video (`judgeSend`), where a delivered video or sound is attached as itself.
 */
/** How many squares of `size` pixels a picture of this size covers, counted the way OpenAI documents: each side rounded up. */
export const patchCount = (width: number, height: number, size: number) => Math.ceil(width / size) * Math.ceil(height / size);

/**
 * A picture scaled down to the largest size that stays within an API's count of squares, or null
 * when it is within it already. The shape is kept. A picture with transparency stays a PNG, so
 * what is transparent in the file is still transparent in what the model is shown.
 */
async function fitPatches(bytes: Uint8Array, width: number, height: number, alpha: boolean, limit: { size: number; max: number }): Promise<{ bytes: Uint8Array; mime: string; width: number; height: number } | null> {
  if (patchCount(width, height, limit.size) <= limit.max) return null;
  let scale = Math.sqrt(limit.max / patchCount(width, height, limit.size));
  let w = Math.floor(width * scale);
  let h = Math.floor(height * scale);
  // Rounding each side up to whole squares can still pass the limit by a row or a column.
  while (patchCount(w, h, limit.size) > limit.max) {
    scale *= 0.995;
    w = Math.floor(width * scale);
    h = Math.floor(height * scale);
  }
  const resized = sharp(bytes).rotate().resize({ width: w, height: h, fit: "inside", withoutEnlargement: true });
  const out = await (alpha ? resized.png() : resized.jpeg({ quality: 92 })).toBuffer({ resolveWithObject: true });
  return { bytes: new Uint8Array(out.data), mime: alpha ? "image/png" : "image/jpeg", width: out.info.width, height: out.info.height };
}

export async function prepareFile(file: SourceFile, role: string, audience: Audience = "judge", opts: { includeSource?: boolean; delivered?: boolean; send?: AcceptedFiles; budget?: SendBudget; judgeSend?: boolean } = {}): Promise<PreparedFile> {
  const mime = mimeOf(file.name);
  if (file.site || mime === "text/html") return prepareHtml(file, role, audience, { includeSource: opts.includeSource ?? true });

  const bytes = new Uint8Array(fs.readFileSync(file.absPath));
  const digest = sha256(bytes);
  const label = `${role}: ${file.name} (id ${file.id})`;
  const base: Base = { id: file.id, name: file.name, sha256: digest, bytes: bytes.byteLength };
  if (bytes.byteLength === 0) return { ...base, delivery: "unsupported", parts: [`${label}\nNOT ATTACHED: the file is empty.`] };
  const facts = await describeFileFactsAsync({ name: file.name, mime, size: bytes.byteLength, bytes });
  // The judge is given `send` only on a direct route, and only for a video or a sound: the two things a converted view cannot show.
  const send = audience === "model" || opts.judgeSend ? opts.send : undefined;
  const budget = send ? opts.budget : undefined;
  const done = (view: PreparedFile, note?: string): PreparedFile => {
    const out = note ? noted(view, note) : view;
    spend(out, budget);
    return out;
  };

  if (mime === "image/svg+xml") {
    const text = Buffer.from(bytes).toString("utf8");
    const declared = svgIntrinsicSize(text);
    const sizeLine = declared ? `Declared size: ${declared.width} x ${declared.height} (an SVG is a vector drawing and has no pixel size of its own)` : "Declared size: none (no width and height, and no viewBox)";
    const drawn = await svgView(text, digest);
    const drawnNote = drawn.bytes
      ? `The picture below is the SVG drawn by the platform's browser at ${drawn.width} x ${drawn.height} px for viewing.${drawn.transparent ? ` ${CHECKER_NOTE}` : ""}${drawn.note ? ` Fonts: ${drawn.note}` : ""}`
      : `The SVG could not be drawn as a picture (${drawn.failure}); only its markup is attached.`;
    const head = `${label}\n${facts}\n${sizeLine}\n${drawnNote}`;
    const parts: ViewPart[] =
      text.length > SEND_TEXT_CHARS
        ? [`${head}\nSVG attached in full (${text.length} chars). Inspect the attached file, not a clipped digest.`, { kind: "text", text, label }]
        : [`${head}\nSVG markup:\n${text}\n--- end ---`];
    if (drawn.bytes) parts.push(inline(drawn.bytes, "image/png", `${label} — the SVG drawn as a picture`));
    return { ...base, delivery: "native", parts };
  }

  if (/^image\/(png|jpeg|webp|gif)$/.test(mime)) {
    if (send?.image && fitsFile(bytes.byteLength, send) && budget?.imagesLeft !== 0) {
      const meta = await sharp(bytes).metadata().catch(() => null);
      const side = Math.max(meta?.width ?? 0, meta?.height ?? 0);
      const used = send.maxImages !== null && budget?.imagesLeft !== null && budget?.imagesLeft !== undefined ? send.maxImages - budget.imagesLeft : 0;
      const limit = send.manyImages && used >= send.manyImages.over ? send.manyImages.side : send.imageSide;
      if (limit && side > limit) {
        const scaled = await sharp(bytes).rotate().resize({ width: limit, height: limit, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 90 }).toBuffer({ resolveWithObject: true });
        const why = send.manyImages && limit === send.manyImages.side ? ` once a request holds more than ${send.manyImages.over} pictures` : "";
        return done({ ...base, delivery: "native", parts: [`${label}\n${facts}\nThe picture is ${meta?.width} x ${meta?.height} px. This API takes at most ${limit} px on the longer side${why}, so it was sent at ${scaled.info.width} x ${scaled.info.height} px.`, inline(new Uint8Array(scaled.data), "image/jpeg", label)] });
      }
      const fitted = send.imagePatches && meta?.width && meta.height ? await fitPatches(bytes, meta.width, meta.height, Boolean(meta.hasAlpha), send.imagePatches) : null;
      if (fitted) {
        return done({
          ...base,
          delivery: "native",
          parts: [
            `${label}\n${facts}\nThe picture is ${meta!.width} x ${meta!.height} px. This API refuses a picture that covers more than ${send.imagePatches!.max.toLocaleString("en-US")} squares of ${send.imagePatches!.size} px, so it was sent at ${fitted.width} x ${fitted.height} px, the largest size it takes. FILE FACTS give the size of the file itself.`,
            inline(fitted.bytes, fitted.mime, label),
          ],
        });
      }
      return done({ ...base, delivery: "native", parts: [`${label}\n${facts}\nThe picture is attached as itself, at its own size.`, inline(bytes, mime, label)] });
    }
    try {
      const view = await pictureView(bytes, digest);
      const notes = [
        ...view.lines,
        ...(view.resized ? [`The picture is shown at ${view.width} x ${view.height} px, scaled down for viewing. FILE FACTS give the size of the file itself.`] : []),
        ...(view.transparent ? [CHECKER_NOTE] : []),
      ];
      const built = { ...base, delivery: "native" as const, parts: [`${label}\n${facts}${notes.length ? `\n${notes.join("\n")}` : ""}`, inline(view.bytes, view.mime, label)] };
      const note = !send ? undefined : budget?.imagesLeft === 0 ? `The picture was not sent at its own size: this request already holds as many pictures as this API takes (${send.maxImages}).` : send.image ? limitText(bytes.byteLength, send) : "This API does not accept the picture as itself, so what follows is a converted view.";
      return done(built, note);
    } catch {
      return { ...base, delivery: "unsupported", parts: [`${label}\n${facts}\nNOT ATTACHED: the picture could not be read.`] };
    }
  }

  if (mime.startsWith("text/")) {
    const text = Buffer.from(bytes).toString("utf8");
    if (text.length > SEND_TEXT_CHARS) {
      return { ...base, delivery: "native", parts: [`${label}\n${facts}\nText attached in full (${text.length} chars). Inspect the attached file, not a clipped digest.`, { kind: "text", text, label }] };
    }
    return { ...base, delivery: "native", parts: [`${label}\n${facts}\n--- file text (${text.length} chars) ---\n${text}\n--- end ---`] };
  }

  if (mime === "application/pdf") {
    if (send?.pdf && fitsFile(bytes.byteLength, send)) {
      return done(itself(file, bytes, mime, label, `${label}\n${facts}\nThe PDF is attached as itself. No page of it was rendered in its place.`, base));
    }
    const maxPages = send ? Math.max(1, budget?.imagesLeft ?? send.maxImages ?? MAX_RENDERED_PAGES) : MAX_RENDERED_PAGES;
    const view = await preparePdf(bytes, label, facts, base, maxPages);
    return done(view, send ? (send.pdf ? limitText(bytes.byteLength, send) : "This API does not accept PDF files, so the file itself was not sent. What follows is a converted view.") : undefined);
  }

  const office = officePreviewKind(file.name, mime);
  if (office === "pptx" || office === "docx" || office === "xlsx") {
    if (send?.office && fitsFile(bytes.byteLength, send)) {
      const how = send.officeTextOnly
        ? "The file is attached as itself. This API reads its text and does not pass its pictures, so anything that is only in a picture is not shown."
        : "The file is attached as itself.";
      return done(itself(file, bytes, mime, label, `${label}\n${facts}\n${how}`, base));
    }
    const maxPages = send ? Math.max(1, budget?.imagesLeft ?? send.maxImages ?? MAX_RENDERED_PAGES) : MAX_RENDERED_PAGES;
    const view = await prepareOffice(bytes, office, file.name, label, facts, base, maxPages);
    return done(view, send ? (send.office ? limitText(bytes.byteLength, send) : `This API does not accept ${office} files, so the file itself was not sent. What follows is a converted view.`) : undefined);
  }

  if (mime.startsWith("video/")) {
    if (send?.video && fitsFile(bytes.byteLength, send)) {
      return done(itself(file, bytes, mime, label, `${label}\n${facts}\nThe video is attached as itself, with its sound. No frame was sampled in its place.`, base));
    }
    if (send && budget?.imagesLeft === 0) {
      return done({ ...base, delivery: "facts_only", parts: [`${label}\n${facts}\nThis API does not accept video files, and this request already holds as many pictures as it takes (${send.maxImages}), so no frame of it was sent.`] });
    }
    const maxSheets = send ? Math.max(1, Math.ceil((budget?.imagesLeft ?? send.maxImages ?? MAX_FRAME_SHEETS * 9) / 9)) : MAX_FRAME_SHEETS;
    const sheets = await cachedSheets(file.absPath, digest, { maxSheets, detail: opts.delivered ? "full" : "shots", viewSide: send?.imageSide ?? VIEW_IMAGE_MAX_SIDE });
    const note = send ? (send.video ? limitText(bytes.byteLength, send) : "This API does not accept video files, so the file itself, including its sound, was not sent. What follows is a converted view.") : undefined;
    if (!sheets) return done({ ...base, delivery: "facts_only", parts: [`${label}\n${facts}\nNo frame could be cut from this video, so it is described by its measured facts only. Statements that depend on what it shows must be answered No, with that reason as evidence.`] }, note);
    return done({ ...base, delivery: "frame_sheets", parts: [`${label}\n${facts}\n${sheetsText(sheets)}`, ...sheetParts(sheets, label)] }, note);
  }

  if (mime.startsWith("audio/")) {
    if (send?.audio && fitsFile(bytes.byteLength, send)) {
      return done(itself(file, bytes, mime, label, `${label}\n${facts}\nThe sound is attached as itself.`, base));
    }
    const view: PreparedFile = { ...base, delivery: "facts_only", parts: [`${label}\n${facts}\nThe sound itself is not attached: this version of the platform shows an audio file through its measured facts only. Statements that depend on hearing it cannot be verified from them.`] };
    return done(view, send ? (send.audio ? limitText(bytes.byteLength, send) : "This API does not accept audio files, so the sound itself was not sent.") : undefined);
  }

  return {
    ...base,
    delivery: "unsupported",
    parts: [`${label}\n${facts}\nNOT ATTACHED: this version of the platform cannot yet show a ${mime} file to a model. Statements that depend on its content must be answered No, with that reason as evidence.`],
  };
}

/** Save the pictures of a prepared view into a folder, for the run page. Returns what was written. */
export function saveViewImages(prepared: PreparedFile, dir: string, stem: string): { file: string; label: string }[] {
  const out: { file: string; label: string }[] = [];
  let n = 0;
  for (const part of prepared.parts) {
    if (typeof part === "string" || part.kind !== "inline") continue;
    n += 1;
    const ext = part.mime === "image/png" ? "png" : part.mime === "image/jpeg" ? "jpg" : "bin";
    const file = `${stem}-${n}.${ext}`;
    writeFileAtomic(path.join(dir, file), Buffer.from(part.data, "base64"));
    out.push({ file, label: part.label });
  }
  return out;
}
