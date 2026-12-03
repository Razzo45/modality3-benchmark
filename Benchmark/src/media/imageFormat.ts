/**
 * The bytes of a delivered picture match its file extension.
 *
 * Copied from Autocook, src/pipeline/mediaFormat.ts at commit 9d46a1b (sniffImage,
 * formatForFilename, extensionFor, convertImage) and the fit_image tool in
 * src/autocook/mediaTools.ts. Changed: an SVG is drawn by the bundled browser
 * (svgDraw.ts) with fetched fonts, not by sharp with the machine's fonts; and the
 * platform chooses no fit, no padding colour and no largest size. A picture is brought
 * to another shape only the way the composition says.
 */
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { fontNote } from "./fonts";
import { drawSvg } from "./svgDraw";

export type ImageFormat = "png" | "jpeg" | "webp" | "gif" | "svg";
export type Fit = "contain" | "cover" | "stretch";

const EXT_FORMAT: Record<string, ImageFormat> = {
  ".png": "png",
  ".jpg": "jpeg",
  ".jpeg": "jpeg",
  ".webp": "webp",
  ".gif": "gif",
  ".svg": "svg",
};

const FORMAT_EXT: Record<ImageFormat, string> = { png: ".png", jpeg: ".jpg", webp: ".webp", gif: ".gif", svg: ".svg" };

/**
 * JPEG and WebP cannot be written without a quality. 92 is high enough that the
 * encode is not what a viewer sees; "quality" on the deliverable replaces it.
 */
export const LOSSY_QUALITY = 92;

/** What the bytes are, from their first bytes. */
export function sniffImage(buf: Buffer): ImageFormat | null {
  if (buf.length >= 8 && buf.readUInt32BE(0) === 0x89504e47) return "png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpeg";
  if (buf.length >= 12 && buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") return "webp";
  if (buf.length >= 6 && buf.toString("latin1", 0, 4) === "GIF8") return "gif";
  const head = buf.subarray(0, 2048).toString("utf8").replace(/^\uFEFF/, "").trimStart();
  if (/^(<\?xml[\s\S]*?\?>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE svg[\s\S]*?>\s*)?<svg[\s>]/i.test(head)) return "svg";
  return null;
}

export function formatForFilename(filename: string): ImageFormat | null {
  return EXT_FORMAT[path.extname(filename).toLowerCase()] ?? null;
}

export function imageExtension(format: ImageFormat): string {
  return FORMAT_EXT[format];
}

export function hex6(value: string | undefined, fallback: string): string {
  if (!value) return fallback;
  const raw = value.trim().replace(/^#/, "");
  if (/^[0-9A-Fa-f]{6}$/.test(raw)) return raw.toUpperCase();
  if (/^[0-9A-Fa-f]{3}$/.test(raw)) return raw.split("").map((ch) => ch + ch).join("").toUpperCase();
  return fallback;
}

type Picture = ReturnType<typeof sharp>;

export interface SizeAsk {
  width: number;
  height: number;
  fit?: Fit;
  padColor?: string;
}

/** Two sizes have the same shape when scaling one to the other moves no edge by more than a pixel. */
export function sameShape(aw: number, ah: number, bw: number, bh: number): boolean {
  return Math.abs(aw * bh - bw * ah) <= Math.max(bw, bh);
}

/**
 * A raster picture brought to exact pixels. The same shape is scaled. Another shape
 * needs "fit": the platform does not choose between cropping, bars and distortion.
 * "contain" pads with the colour named, and with transparency when none is named.
 */
function resized(image: Picture, have: { width: number; height: number }, ask: SizeAsk, what: string): Picture {
  const width = Math.round(ask.width);
  const height = Math.round(ask.height);
  if (have.width === width && have.height === height) return image;
  if (sameShape(have.width, have.height, width, height) || ask.fit === "stretch") return image.resize(width, height, { fit: "fill" });
  if (!ask.fit) {
    throw new Error(`${what} is ${have.width} x ${have.height} pixels and ${width} x ${height} is asked for, a different shape. Name "fit": "cover" fills the size and cuts off what does not fit, "contain" shows the whole picture with space around it, "stretch" distorts it`);
  }
  if (ask.fit === "cover") return image.resize(width, height, { fit: "cover", position: "centre" });
  const pad = ask.padColor ? hex6(ask.padColor, "") : "";
  return image.ensureAlpha().resize(width, height, { fit: "contain", background: pad ? `#${pad}` : { r: 0, g: 0, b: 0, alpha: 0 } });
}

export type ConvertOptions = Partial<SizeAsk> & {
  /** JPEG or WebP quality, 1 to 100, when the composition names one. */
  quality?: number;
  /** Receives what the platform did that the model did not write (font stand-ins). */
  notes?: string[];
};

/**
 * Write src to dest in the target format. Same format and no resize: a plain copy.
 * An SVG is drawn to pixels at the size asked for, else at the size it declares.
 * A raster cannot become SVG: null is returned and nothing is written.
 */
export async function convertImage(src: string, dest: string, target: ImageFormat, options: ConvertOptions = {}): Promise<string | null> {
  const buf = fs.readFileSync(src);
  const actual = sniffImage(buf);
  if (!actual) throw new Error(`${path.basename(src)} is not a picture this platform can read (png, jpg, webp, gif, svg)`);
  const resize = Boolean(options.width && options.height);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (actual === target && !resize && options.quality === undefined) {
    if (path.resolve(src) !== path.resolve(dest)) fs.copyFileSync(src, dest);
    return dest;
  }
  if (target === "svg") return null;

  let input: Picture;
  if (actual === "svg") {
    const drawn = await drawSvg(buf.toString("utf8"), resize ? { width: options.width, height: options.height } : {});
    const note = fontNote(drawn.fonts, "The platform's browser");
    if (note && options.notes && !options.notes.includes(note)) options.notes.push(note);
    if (target === "png") {
      fs.writeFileSync(dest, drawn.png);
      return dest;
    }
    input = sharp(drawn.png, { limitInputPixels: false });
  } else {
    input = sharp(buf, { animated: false, limitInputPixels: false });
    if (resize) {
      const meta = await input.metadata();
      input = resized(input, { width: meta.width ?? 0, height: meta.height ?? 0 }, { width: options.width!, height: options.height!, fit: options.fit, padColor: options.padColor }, "the picture");
    }
  }
  const quality = Math.round(options.quality ?? LOSSY_QUALITY);
  if (target === "png") input = input.png();
  // JPEG has no transparency: what is see-through is written on white, as a browser shows it.
  else if (target === "jpeg") input = input.flatten({ background: "#ffffff" }).jpeg({ quality });
  else if (target === "webp") input = input.webp({ quality });
  else input = input.gif();
  fs.writeFileSync(dest, await input.toBuffer());
  return dest;
}

/** A raster picture at exact pixels, as a PNG, by the rules of `resized`. */
export async function fitImage(src: string, dest: string, ask: SizeAsk, what = "the picture"): Promise<string> {
  const image = sharp(fs.readFileSync(src), { animated: false, limitInputPixels: false });
  const meta = await image.metadata();
  const sized = resized(image, { width: meta.width ?? 0, height: meta.height ?? 0 }, ask, what);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, await sized.png().toBuffer());
  return dest;
}
