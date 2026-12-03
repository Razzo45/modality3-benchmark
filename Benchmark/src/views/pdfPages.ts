/**
 * Pages of a PDF as pictures, with each page's text and size.
 *
 * Started from gdp, src/lib/ai/pdfPages.ts at commit 7722d45 (committed code), which
 * draws each page with pdf.js on a canvas. Changed: fonts come from the files that
 * arrive with pdf.js, never from the machine, so every machine draws the same page;
 * the text and the size of each page are read too; a page is drawn no larger than the
 * standard view allows.
 */
import fs from "node:fs";
import path from "node:path";
import { packageDir, packageVersion } from "@/setup/packages";

export interface PdfPage {
  /** 1-based. */
  index: number;
  mime: "image/jpeg";
  bytes: Uint8Array;
  /** The drawn picture, in pixels. */
  width: number;
  height: number;
  /** The page itself, in points (1/72 inch), after its rotation. */
  widthPt: number;
  heightPt: number;
  rotation: number;
  text: string;
}

export interface PdfRead {
  pageCount: number;
  pages: PdfPage[];
}

export const MAX_RENDERED_PAGES = 40;
const TARGET_WIDTH = 1280;
const MAX_SIDE = 1568;

/** A folder of pdf.js's own files (fonts, character maps). pdf.js wants the address to end in a slash. */
function folder(name: string): string {
  const dir = path.join(packageDir("pdfjs-dist"), name);
  if (!fs.existsSync(dir)) throw new Error(`pdf.js is installed without its ${name} folder (expected at ${dir}). Run "npm install" in the project folder.`);
  return `${dir.replace(/\\/g, "/")}/`;
}

export function pdfRendererVersion(): string {
  return `pdf.js ${packageVersion("pdfjs-dist")} on @napi-rs/canvas ${packageVersion("@napi-rs/canvas")}`;
}

interface TextItem {
  str?: string;
  hasEOL?: boolean;
}

/** Draw up to `maxPages` pages and read their text. Throws when the file is not a PDF pdf.js can open. */
export async function readPdf(pdf: Uint8Array, opts: { maxPages?: number } = {}): Promise<PdfRead> {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const { createCanvas } = await import("@napi-rs/canvas");
  const doc = await getDocument({
    data: Uint8Array.from(pdf),
    verbosity: 0,
    useSystemFonts: false,
    standardFontDataUrl: folder("standard_fonts"),
    cMapUrl: folder("cmaps"),
    cMapPacked: true,
    wasmUrl: folder("wasm"),
  }).promise;
  try {
    const count = Math.min(doc.numPages, opts.maxPages ?? MAX_RENDERED_PAGES);
    const pages: PdfPage[] = [];
    for (let index = 1; index <= count; index += 1) {
      const page = await doc.getPage(index);
      const base = page.getViewport({ scale: 1 });
      const scale = Math.min(2, TARGET_WIDTH / Math.max(1, base.width), MAX_SIDE / Math.max(1, base.height));
      const viewport = page.getViewport({ scale });
      const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx as never, viewport, canvas: canvas as never }).promise;
      const content = await page.getTextContent();
      let text = "";
      for (const item of content.items as TextItem[]) {
        if (typeof item.str !== "string") continue;
        text += item.str;
        if (item.hasEOL) text += "\n";
      }
      pages.push({
        index,
        mime: "image/jpeg",
        bytes: new Uint8Array(canvas.toBuffer("image/jpeg", 80)),
        width: canvas.width,
        height: canvas.height,
        widthPt: Math.round(base.width * 100) / 100,
        heightPt: Math.round(base.height * 100) / 100,
        rotation: page.rotate,
        text: text.replace(/[ \t]+\n/g, "\n").trim(),
      });
      page.cleanup();
    }
    return { pageCount: doc.numPages, pages };
  } finally {
    await doc.loadingTask.destroy();
  }
}
