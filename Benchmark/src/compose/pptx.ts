/**
 * Builds a PowerPoint file from a composition's slides.
 *
 * Copied from Autocook, src/pipeline/composition.ts at commit 9d46a1b (writePptx,
 * packDeckMedia, videoCoverData, packDeckImage, withoutFolderEntries). The package is
 * written by pptxgenjs, which gives PowerPoint the parts it requires (theme, slide
 * master, slide layout, notes master, presentation properties).
 *
 * Changed for this platform: an SVG picture is drawn at the size of its box instead
 * of at the size its markup declares, so a small viewBox does not make a blurred
 * picture; font embedding (off by default in Autocook) is not copied; platform notes
 * are returned with the file instead of kept in a global list; a picture's description
 * (its alt text) is the name of the file placed there, because pptxgenjs otherwise
 * writes the full path of the file on the machine that built the deck.
 */
import fs from "node:fs";
import path from "node:path";
import JSZip from "jszip";
import PptxGenJS from "pptxgenjs";
import { ffmpeg } from "@/media/ffmpeg";
import { convertImage, hex6, sniffImage } from "@/media/imageFormat";
import { safeId, type CompositionDeliverable } from "./composition";

/**
 * Pixels per inch an SVG picture on a slide is drawn at when its source names no pixel
 * size. A deck holds a picture as pixels, so a number is needed; this one is twice a
 * screen's, so the drawing stays sharp when the slide fills a display.
 */
export const DECK_SVG_PPI = 192;

const DECK_VIDEO_EXT = new Set([".mp4", ".m4v", ".mov", ".mpg", ".mpeg"]);
const DECK_AUDIO_EXT = new Set([".mp3", ".wav", ".m4a"]);

/** The key of one slide element's media file: slide index and element index, both from 0. */
export const slotKey = (slide: number, element: number) => `s${slide}e${element}`;

export async function writePptx(opts: {
  item: CompositionDeliverable;
  /** The file each image, video and audio element uses, by slotKey. */
  slots: Map<string, string>;
  dest: string;
  workDir: string;
  notes: string[];
}): Promise<void> {
  const { item, slots, notes } = opts;
  const slides = item.slides ?? [];
  // The slide size and every element's box are the model's; a deck without them is refused before it gets here.
  if (!item.width_in || !item.height_in) throw new Error(`${item.filename}: a deck needs "width_in" and "height_in"`);
  const widthIn = item.width_in;
  const heightIn = item.height_in;
  const Deck = ((PptxGenJS as unknown as { default?: typeof PptxGenJS }).default ?? PptxGenJS) as typeof PptxGenJS;
  const pres = new Deck();
  pres.defineLayout({ name: "BENCH", width: widthIn, height: heightIn });
  pres.layout = "BENCH";
  if (item.font?.trim()) pres.theme = { headFontFace: item.font.trim(), bodyFontFace: item.font.trim() };

  const mediaDir = path.join(opts.workDir, ".pptx_media");
  // The model's percentages as given: below 0 or above 100 places the element past the edge.
  const inches = (pct: number | undefined, total: number) => ((pct ?? 0) / 100) * total;
  let mediaIndex = 0;

  for (let i = 0; i < slides.length; i++) {
    const slide = slides[i]!;
    const page = pres.addSlide();
    const bg = hex6(slide.background, "");
    if (bg) page.background = { color: bg };
    for (let e = 0; e < slide.elements.length; e++) {
      const el = slide.elements[e]!;
      const box = {
        x: inches(el.x, widthIn),
        y: inches(el.y, heightIn),
        w: Math.max(0.01, inches(el.w, widthIn)),
        h: Math.max(0.01, inches(el.h, heightIn)),
      };
      const where = `${item.filename} slide ${i + 1}`;
      if (el.type === "video" || el.type === "audio") {
        if (!el.source) continue;
        const abs = slots.get(slotKey(i, e));
        if (!abs) throw new Error(`${where}: the ${el.type} was not produced`);
        mediaIndex += 1;
        const id = `${safeId(item.id)}-${mediaIndex}`;
        const packed = await packDeckMedia(abs, mediaDir, id, el.type, where, notes);
        const cover = el.type === "video" ? await videoCoverData(packed, mediaDir, id, where, notes) : undefined;
        page.addMedia({ type: el.type, path: packed, ...box, ...(cover ? { cover } : {}) });
        continue;
      }
      if (el.type === "image") {
        if (!el.source) continue;
        const abs = slots.get(slotKey(i, e));
        if (!abs) throw new Error(`${where}: the image was not produced`);
        mediaIndex += 1;
        const asked = el.source.kind === "svg" && el.source.width && el.source.height ? { width: el.source.width, height: el.source.height } : undefined;
        const packed = await packDeckImage(abs, mediaDir, `${safeId(item.id)}-${mediaIndex}`, box, notes, asked);
        page.addImage({ path: packed, ...box, altText: describe(el) });
        continue;
      }
      if (el.type === "shape") {
        const fill = hex6(el.fill, "");
        page.addShape(pres.ShapeType.rect, {
          ...box,
          fill: fill ? { color: fill } : { type: "none" },
          line: { type: "none" },
        });
        continue;
      }
      const font = (el.font || slide.font || item.font || "").trim();
      page.addText(el.text ?? "", {
        ...box,
        isTextBox: true,
        valign: "top",
        // Only what the model wrote is set. A size, colour or alignment it left out is not written
        // into the slide, and the deck's own defaults apply (in PowerPoint: 18 points, black, left).
        ...(el.size ? { fontSize: el.size } : {}),
        ...(el.bold ? { bold: true } : {}),
        ...(hex6(el.color, "") ? { color: hex6(el.color, "") } : {}),
        ...(el.align ? { align: el.align } : {}),
        ...(font ? { fontFace: font } : {}),
      });
    }
    if (slide.notes?.trim()) page.addNotes(slide.notes);
  }

  let bytes = (await pres.write({ outputType: "nodebuffer" })) as Buffer;
  bytes = await withoutFolderEntries(bytes);
  fs.writeFileSync(opts.dest, bytes);
  fs.rmSync(mediaDir, { recursive: true, force: true });
}

/** What a picture or a video is described as inside the deck: the placed file's name, never a path on this machine. */
function describe(el: { type: string; source?: { kind?: string; file?: string } }): string {
  const name = el.source?.kind === "place" && el.source.file ? path.basename(el.source.file.replace(/\\/g, "/")) : "";
  return name || "Drawing";
}

/**
 * The file a slide media element embeds. A container PowerPoint plays is the attached
 * bytes. Anything else is rewritten to one it plays, and that rewrite is recorded.
 */
async function packDeckMedia(src: string, dir: string, id: string, kind: "video" | "audio", where: string, notes: string[]): Promise<string> {
  const ext = path.extname(src).toLowerCase();
  const video = /\.(mp4|m4v|mov|mpg|mpeg|webm|mkv|avi)$/i.test(src);
  const audio = /\.(mp3|wav|m4a|aac|ogg|flac|opus)$/i.test(src);
  if (kind === "video" && !video) throw new Error(`${where}: ${path.basename(src)} is not a video`);
  if (kind === "audio" && !audio) throw new Error(`${where}: ${path.basename(src)} is not audio`);
  if ((kind === "video" ? DECK_VIDEO_EXT : DECK_AUDIO_EXT).has(ext)) return src;
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, `${id}${kind === "video" ? ".mp4" : ".mp3"}`);
  if (kind === "video") {
    await ffmpeg(["-i", src, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart", dest]);
  } else {
    await ffmpeg(["-i", src, "-vn", "-c:a", "libmp3lame", "-q:a", "2", dest]);
  }
  notes.push(`${where}: ${path.basename(src)} was rewritten to ${path.extname(dest).slice(1)} so PowerPoint can play it`);
  return dest;
}

/** The first frame, so the slide shows the video before it plays. */
async function videoCoverData(src: string, dir: string, id: string, where: string, notes: string[]): Promise<string | undefined> {
  const dest = path.join(dir, `${id}-cover.png`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    await ffmpeg(["-ss", "0", "-i", src, "-frames:v", "1", dest], 60_000);
    const buf = fs.readFileSync(dest);
    if (!buf.length) throw new Error("empty frame");
    return `data:image/png;base64,${buf.toString("base64")}`;
  } catch {
    notes.push(`${where}: the video is embedded; its first frame could not be drawn, so the slide shows a play button until it plays`);
    return undefined;
  }
}

/** PNG or JPEG by the real bytes, so the part's content type matches what is in it. */
async function packDeckImage(src: string, dir: string, id: string, box: { w: number; h: number }, notes: string[], pixels?: { width: number; height: number }): Promise<string> {
  const actual = sniffImage(fs.readFileSync(src));
  if (actual === "png" || actual === "jpeg") return src;
  const dest = path.join(dir, `${id}.png`);
  if (actual === "svg") {
    const size = pixels ?? { width: Math.max(1, Math.round(box.w * DECK_SVG_PPI)), height: Math.max(1, Math.round(box.h * DECK_SVG_PPI)) };
    await convertImage(src, dest, "png", { ...size, notes });
  } else {
    await convertImage(src, dest, "png");
  }
  return dest;
}

/**
 * Rewrite a zip with file entries only. Directory entries make some cloud viewers and
 * co-editing services refuse the file. (Autocook's function; the content-type tidy is added here.)
 */
export async function withoutFolderEntries(bytes: Buffer): Promise<Buffer> {
  const zip = await JSZip.loadAsync(bytes);
  const out = new JSZip();
  for (const entry of Object.values(zip.files)) {
    if (entry.dir) continue;
    let data = await entry.async("nodebuffer");
    if (entry.name === "[Content_Types].xml") data = Buffer.from(withoutMissingParts(data.toString("utf8"), (part) => Boolean(zip.file(part))), "utf8");
    out.file(entry.name, data, { createFolders: false, date: entry.date });
  }
  return out.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

/**
 * The content-type list without entries for parts that are not in the package.
 * pptxgenjs lists a slide master for every slide though it writes one.
 */
export function withoutMissingParts(contentTypes: string, has: (part: string) => boolean): string {
  return contentTypes.replace(/\s*<Override\b[^>]*\bPartName="\/([^"]+)"[^>]*\/>/g, (tag, part: string) => (has(part) ? tag : ""));
}
