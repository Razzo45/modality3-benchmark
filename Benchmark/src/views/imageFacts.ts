/**
 * Facts about a picture's pixels that a model cannot read off a scaled-down view:
 * whether it is transparent and where, its colour space and resolution tag, and, for
 * flat artwork, its exact colours. Measured from the file, so they are added to FILE FACTS.
 */
import sharp from "sharp";

const MAX_MEASURED_PIXELS = 36_000_000;
const MAX_DISTINCT_COLOURS = 60_000;

export interface PixelFacts {
  lines: string[];
  /** True when at least one pixel is not fully opaque. */
  transparent: boolean;
}

const hex = (value: number) => `#${value.toString(16).padStart(6, "0").toUpperCase()}`;
const share = (part: number, whole: number) => `${((part / whole) * 100).toFixed(part / whole < 0.1 ? 2 : 1)}%`;

export async function pixelFacts(bytes: Uint8Array): Promise<PixelFacts> {
  const meta = await sharp(bytes, { limitInputPixels: false }).metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  const lines: string[] = [];
  if (meta.space) lines.push(`Colour space: ${meta.space === "srgb" ? "RGB (sRGB assumed where no profile is embedded)" : meta.space}`);
  lines.push(`Embedded colour profile: ${meta.icc ? "yes" : "none"}`);
  if (meta.density) lines.push(`Resolution tag: ${meta.density} pixels per inch${width && height ? ` (${(width / meta.density).toFixed(2)} x ${(height / meta.density).toFixed(2)} in at that resolution)` : ""}`);
  else lines.push("Resolution tag: none in the file");
  if (!width || !height) return { lines, transparent: false };

  // Above the limit the picture is thinned by whole steps, taking pixels as they are, so colours stay exact.
  const step = Math.max(1, Math.ceil(Math.sqrt((width * height) / MAX_MEASURED_PIXELS)));
  let image = sharp(bytes, { limitInputPixels: false }).toColourspace("srgb").ensureAlpha();
  if (step > 1) image = image.resize({ width: Math.max(1, Math.floor(width / step)), height: Math.max(1, Math.floor(height / step)), kernel: "nearest", fit: "fill" });
  const { data, info } = await image.raw().toBuffer({ resolveWithObject: true });
  const total = info.width * info.height;
  let clear = 0;
  let partial = 0;
  const colours = new Map<number, number>();
  let flat = true;
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3]!;
    if (alpha === 0) {
      clear += 1;
      continue;
    }
    if (alpha < 255) partial += 1;
    if (!flat) continue;
    const key = (data[i]! << 16) | (data[i + 1]! << 8) | data[i + 2]!;
    colours.set(key, (colours.get(key) ?? 0) + 1);
    if (colours.size > MAX_DISTINCT_COLOURS) flat = false;
  }
  const corner = (x: number, y: number) => data[(y * info.width + x) * 4 + 3]! === 0;
  const corners = [corner(0, 0), corner(info.width - 1, 0), corner(0, info.height - 1), corner(info.width - 1, info.height - 1)].filter(Boolean).length;
  if (!meta.hasAlpha) lines.push("Transparency: none (the file has no alpha channel)");
  else if (clear === 0 && partial === 0) lines.push("Transparency: none (the file has an alpha channel, and every pixel is opaque)");
  else lines.push(`Transparency: ${share(clear, total)} of pixels fully transparent, ${share(partial, total)} partly transparent; ${corners === 4 ? "all four corners are transparent" : corners === 0 ? "no corner is transparent" : `${corners} of the four corners are transparent`}`);

  const visible = total - clear;
  if (flat && visible > 0) {
    const top = [...colours.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
    const covered = top.reduce((sum, [, count]) => sum + count, 0);
    if (covered / visible >= 0.6) {
      lines.push(`Most common colours of the visible pixels${step > 1 ? ` (measured on every ${step}th pixel each way)` : ""}: ${top.filter(([, count]) => count / visible >= 0.002).map(([key, count]) => `${hex(key)} ${share(count, visible)}`).join(", ")}`);
    }
  }
  return { lines, transparent: clear > 0 || partial > 0 };
}

const CHECKER_SQUARE = 24;
export const CHECKER_NOTE =
  "Transparent areas are shown here as a grey checkerboard. The checkerboard is not in the file: those pixels are transparent.";

/** The picture laid over a grey checkerboard, so transparent areas can be told from white or black ones. */
export async function onChecker(bytes: Uint8Array, width: number, height: number): Promise<Uint8Array> {
  const cells = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><defs><pattern id="c" width="${CHECKER_SQUARE * 2}" height="${CHECKER_SQUARE * 2}" patternUnits="userSpaceOnUse"><rect width="${CHECKER_SQUARE * 2}" height="${CHECKER_SQUARE * 2}" fill="#8a8a8a"/><rect width="${CHECKER_SQUARE}" height="${CHECKER_SQUARE}" fill="#747474"/><rect x="${CHECKER_SQUARE}" y="${CHECKER_SQUARE}" width="${CHECKER_SQUARE}" height="${CHECKER_SQUARE}" fill="#747474"/></pattern></defs><rect width="100%" height="100%" fill="url(#c)"/></svg>`;
  return new Uint8Array(await sharp(Buffer.from(cells)).composite([{ input: Buffer.from(bytes) }]).removeAlpha().png({ compressionLevel: 9 }).toBuffer());
}
