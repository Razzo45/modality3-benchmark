/**
 * Draws an SVG to PNG pixels.
 *
 * The drawing is done by the browser that arrives with npm install, not by the SVG
 * library inside sharp. A browser is what a designer checks an SVG in, it supports the
 * whole of SVG and CSS, and it is the same build on every machine. The fonts are the
 * ones src/media/fonts.ts provides, so text is drawn the same everywhere too.
 *
 * Autocook (src/pipeline/mediaFormat.ts, convertImage and drawSvgWithFonts at commit
 * 9d46a1b) draws with sharp and fontconfig. This replaces that path; the sizing rule
 * is Autocook's: the size asked for, else the size the SVG declares.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import sharp from "sharp";
import { launchBrowser } from "@/setup/browser";
import { fontFaceCss, planFonts, requestedFamilies, type FontPlan } from "./fonts";

/**
 * The longest side the browser photographs in one piece. A picture with a longer side
 * is drawn in tiles of TILE_SIDE pixels and joined, so the platform sets no limit on
 * the size of a picture: what a machine's memory holds is the only one. Measured on
 * this machine: 16,000 x 16,000 in one piece in 13 seconds, 36,000 x 30,000 in twenty
 * tiles in 130 seconds, with no seam.
 */
export const WHOLE_MAX_SIDE = 16_000;
const TILE_SIDE = 8_192;
const DRAW_TIMEOUT_MS = 300_000;

/** Pixel size an SVG declares (width/height in px or unitless, else its viewBox). */
export function svgIntrinsicSize(svg: string): { width: number; height: number } | null {
  const tag = svg.match(/<svg\b[^>]*>/i)?.[0] ?? "";
  const num = (attr: string) => {
    const m = tag.match(new RegExp(`\\s${attr}\\s*=\\s*["']\\s*([\\d.]+)\\s*(px)?\\s*["']`, "i"));
    return m ? Number(m[1]) : NaN;
  };
  const vb = svgViewBox(svg);
  const width = num("width") || (vb ? vb.width : NaN);
  const height = num("height") || (vb ? vb.height : NaN);
  if (!(width > 0 && height > 0)) return null;
  return { width, height };
}

export function svgViewBox(svg: string): { width: number; height: number } | null {
  const tag = svg.match(/<svg\b[^>]*>/i)?.[0] ?? "";
  const vb = tag.match(/\sviewBox\s*=\s*["']\s*[-\d.eE]+[\s,]+[-\d.eE]+[\s,]+([\d.eE]+)[\s,]+([\d.eE]+)/i);
  if (!vb) return null;
  const width = Number(vb[1]);
  const height = Number(vb[2]);
  return width > 0 && height > 0 ? { width, height } : null;
}

/** The root tag with the pixel size to draw at, a viewBox so the content scales to it, and the font rules as its first child. */
function prepared(svg: string, width: number, height: number, css: string): string {
  const match = svg.match(/<svg\b[^>]*>/i);
  if (!match || match.index === undefined) throw new Error("the markup has no <svg> element");
  let tag = match[0];
  const declared = svgIntrinsicSize(svg);
  const strip = (attr: string) => {
    tag = tag.replace(new RegExp(`\\s${attr}\\s*=\\s*("[^"]*"|'[^']*')`, "i"), "");
  };
  if (!svgViewBox(svg) && declared) tag = tag.replace(/<svg\b/i, `<svg viewBox="0 0 ${declared.width} ${declared.height}"`);
  strip("width");
  strip("height");
  tag = tag.replace(/<svg\b/i, `<svg width="${width}" height="${height}"`);
  if (!/\sxmlns\s*=/.test(tag)) tag = tag.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  const style = css ? `<style>${css.replace(/<\/style/gi, "<\\/style")}</style>` : "";
  return `${svg.slice(0, match.index)}${tag}${style}${svg.slice(match.index + match[0].length)}`;
}

/**
 * The drawing inside an outer <svg> one tile in size. Moving the outer viewBox shows
 * another part of the drawing at the same scale, so the page is loaded once.
 */
function tiled(markup: string, tileWidth: number, tileHeight: number): string {
  const start = markup.search(/<svg\b/i);
  const end = markup.toLowerCase().lastIndexOf("</svg>");
  if (start < 0 || end < 0) throw new Error("the markup has no complete <svg> element");
  const close = end + "</svg>".length;
  return `${markup.slice(0, start)}<svg xmlns="http://www.w3.org/2000/svg" width="${tileWidth}" height="${tileHeight}" viewBox="0 0 ${tileWidth} ${tileHeight}">${markup.slice(start, close)}</svg>${markup.slice(close)}`;
}

let active = 0;
const waiting: (() => void)[] = [];

export interface DrawnSvg {
  png: Buffer;
  width: number;
  height: number;
  fonts: FontPlan;
}

/**
 * The SVG as a PNG with a transparent background, at `width` x `height` pixels when
 * both are given, else at the size the SVG declares. Nothing is loaded from the web or
 * from the machine while it is drawn: what the SVG needs must be inside it.
 */
export async function drawSvg(svg: string, size: { width?: number; height?: number } = {}): Promise<DrawnSvg> {
  const declared = svgIntrinsicSize(svg);
  const width = Math.round(size.width && size.height ? size.width : (declared?.width ?? 0));
  const height = Math.round(size.width && size.height ? size.height : (declared?.height ?? 0));
  if (!(width > 0 && height > 0)) throw new Error("the SVG declares no size (width and height, or a viewBox) and none was given, so it cannot be drawn to pixels");
  const fonts = await planFonts(requestedFamilies(svg));
  const whole = width <= WHOLE_MAX_SIDE && height <= WHOLE_MAX_SIDE;
  const tileWidth = whole ? width : Math.min(width, TILE_SIDE);
  const tileHeight = whole ? height : Math.min(height, TILE_SIDE);
  const drawing = prepared(svg, width, height, fontFaceCss(fonts));
  const markup = whole ? drawing : tiled(drawing, tileWidth, tileHeight);

  if (active >= 1) await new Promise<void>((resolve) => waiting.push(resolve));
  active += 1;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-svg-"));
  const file = path.join(dir, "drawing.svg");
  fs.writeFileSync(file, markup, "utf8");
  const target = pathToFileURL(file).href;
  const browser = await launchBrowser().catch((error: unknown) => {
    active -= 1;
    waiting.shift()?.();
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  });
  try {
    const context = await browser.newContext({ viewport: { width: tileWidth, height: tileHeight }, deviceScaleFactor: 1 });
    await context.route("**/*", (route) => {
      const url = route.request().url();
      return url === target || url.startsWith("data:") || url.startsWith("blob:") ? route.continue() : route.abort();
    });
    const page = await context.newPage();
    await page.goto(target, { waitUntil: "load", timeout: DRAW_TIMEOUT_MS });
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    if (whole) {
      const png = await page.screenshot({ type: "png", omitBackground: true, clip: { x: 0, y: 0, width, height }, timeout: DRAW_TIMEOUT_MS });
      return { png, width, height, fonts };
    }
    const tiles: { input: Buffer; left: number; top: number }[] = [];
    for (let top = 0; top < height; top += tileHeight) {
      for (let left = 0; left < width; left += tileWidth) {
        await page.evaluate(([x, y, w, h]) => document.documentElement.setAttribute("viewBox", `${x} ${y} ${w} ${h}`), [left, top, tileWidth, tileHeight]);
        const clip = { x: 0, y: 0, width: Math.min(tileWidth, width - left), height: Math.min(tileHeight, height - top) };
        tiles.push({ input: await page.screenshot({ type: "png", omitBackground: true, clip, timeout: DRAW_TIMEOUT_MS }), left, top });
      }
    }
    const png = await sharp({ create: { width, height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } }, limitInputPixels: false })
      .composite(tiles)
      .png({ compressionLevel: 3 })
      .toBuffer();
    return { png, width, height, fonts };
  } catch (error) {
    throw new Error(`the SVG could not be drawn: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
  } finally {
    await browser.close().catch(() => undefined);
    fs.rmSync(dir, { recursive: true, force: true });
    active -= 1;
    waiting.shift()?.();
  }
}
