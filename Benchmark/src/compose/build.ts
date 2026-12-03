/**
 * Turns a composition into the real files.
 *
 * The HTML and SVG paths are copied from Autocook, src/pipeline/composition.ts at
 * commit 9d46a1b (writeHtml, htmlEntry, placeAssets, substituteAssets, uniqueDest and
 * the svg branch of emitDocument), and so are the image kind (writeImageFile,
 * resolveSource, maybeFitImage) and the deck (pptx.ts). Generated media comes from this
 * platform's own generators (src/generators). The video edit (av.ts), the frame taken
 * from a video and the print PDF (pdf.ts) are written for this platform. Autocook's docx
 * builder is not copied: a composition that asks for one is refused before anything is
 * built, so the model can be told and can fix it.
 *
 * The rule the builder keeps: what is built is what the composition says. A field the
 * model left out is not filled in. Where a file cannot be built without a choice, the
 * build stops and says which field is missing, and the model is asked to send it.
 */
import fs from "node:fs";
import path from "node:path";
import JSZip from "jszip";
import type { MediaMaker, MediaUse } from "@/generators/media";
import { IMAGE_GENERATOR, readAspect, SPEECH_GENERATOR, VIDEO_GENERATOR } from "@/generators/settings";
import { convertImage, fitImage, formatForFilename, imageExtension, sniffImage } from "@/media/imageFormat";
import { drawSvg, svgIntrinsicSize } from "@/media/svgDraw";
import { fontNote } from "@/media/fonts";
import { mapLimit, readJson, sha256, writeJson } from "@/util";
import { avInfo, concatAudio, editVideo, encodeMediaTo, mediaExtensions, mixAudio, videoStill, type OverlayPlan } from "./av";
import { safeId, safeRel, stripExt, type Composition, type CompositionDeliverable, type MediaSource } from "./composition";
import { expandInlineFiles, lookupInlineFile } from "./inlineFiles";
import { BUILDABLE_KINDS } from "./instructions";
import { pdfFontCss, writePdf } from "./pdf";
import { slotKey, writePptx } from "./pptx";

export type BuiltFile = {
  id: string;
  kind: CompositionDeliverable["kind"];
  /** The delivered file's name. */
  filename: string;
  /** The delivered file: the page itself, the SVG, or a zip when an HTML deliverable has several files. */
  absPath: string;
  /** For HTML: the folder holding every file of the site, and the page that opens it. */
  folder?: string;
  entryPath?: string;
  /** What the platform did to this file that the model did not write. */
  notes?: string[];
};

type Media = "image" | "video" | "audio";

/** One media source of a deliverable, with words that say where it is and what kind of file it stands for. */
interface Named {
  source: MediaSource;
  what: string;
  media: Media;
}

function mediaFromName(filename: string | undefined): Media {
  if (filename && /\.(mp4|mov|m4v|webm|mkv)$/i.test(filename)) return "video";
  if (filename && /\.(wav|mp3|m4a|aac|ogg|opus|flac)$/i.test(filename)) return "audio";
  return "image";
}

const isVideoName = (name: string) => /\.(mp4|mov|m4v|webm|mkv|avi)$/i.test(name);

/** Every media source one deliverable names. */
function sourcesOf(item: CompositionDeliverable): Named[] {
  const out: Named[] = [];
  for (const asset of item.assets ?? []) out.push({ source: asset.source, what: `asset ${asset.id}`, media: asset.source.media ?? mediaFromName(asset.filename) });
  if (item.kind === "image" && item.source) out.push({ source: item.source, what: "its source", media: "image" });
  if (item.kind === "pptx") {
    for (const [index, slide] of (item.slides ?? []).entries()) {
      for (const el of slide.elements) {
        if (!el.source || el.type === "text" || el.type === "shape") continue;
        out.push({ source: el.source, what: `slide ${index + 1} ${el.type}`, media: el.type });
      }
    }
  }
  return out;
}

const list = (values: readonly string[]) => values.join(", ");

/**
 * What is asked of the picture generator. Only what the model wrote is passed on: a
 * shape it did not name is not sent, and the generator makes the shape it chooses.
 */
function imageAsk(named: Named): { prompt: string; aspect: string | null; background: "transparent" | "opaque" | null } {
  const { source } = named;
  const prompt = source.prompt?.trim();
  if (!prompt) throw new Error(`${named.what} is generated and has no prompt`);
  let aspect: string | null = null;
  if (source.aspect?.trim()) {
    aspect = readAspect(source.aspect);
    if (!aspect || !(IMAGE_GENERATOR.aspects as readonly string[]).includes(aspect)) throw new Error(`${named.what}: the picture generator makes these shapes: ${list(IMAGE_GENERATOR.aspects)}. "${source.aspect}" is not one of them`);
  }
  return { prompt, aspect, background: source.background ?? null };
}

/** What is asked of the video generator: the length, shape and resolution the model wrote, and nothing for a field it left out. */
function videoAsk(what: string, ask: { prompt?: string; duration_sec?: number; aspect?: string; resolution?: string }): { prompt: string; durationSec: number | null; aspect: string | null; resolution: string | null } {
  const prompt = ask.prompt?.trim();
  if (!prompt) throw new Error(`${what} is generated and has no prompt`);
  const durationSec = ask.duration_sec ?? null;
  if (durationSec !== null && (!Number.isInteger(durationSec) || durationSec < VIDEO_GENERATOR.minSeconds || durationSec > VIDEO_GENERATOR.maxSeconds)) {
    throw new Error(`${what}: the video generator makes clips of a whole number of seconds from ${VIDEO_GENERATOR.minSeconds} to ${VIDEO_GENERATOR.maxSeconds}. duration_sec ${durationSec} is not one`);
  }
  let aspect: string | null = null;
  if (ask.aspect?.trim()) {
    aspect = readAspect(ask.aspect);
    if (!aspect || !(VIDEO_GENERATOR.aspects as readonly string[]).includes(aspect)) throw new Error(`${what}: the video generator makes these shapes: ${list(VIDEO_GENERATOR.aspects)}. "${ask.aspect}" is not one of them`);
  }
  let resolution: string | null = null;
  if (ask.resolution?.trim()) {
    resolution = ask.resolution.trim().toLowerCase();
    if (!(VIDEO_GENERATOR.resolutions as readonly string[]).includes(resolution)) throw new Error(`${what}: the video generator makes these resolutions: ${list(VIDEO_GENERATOR.resolutions)}. "${ask.resolution}" is not one of them`);
  }
  return { prompt, durationSec, aspect, resolution };
}

function speechAsk(what: string, ask: { text?: string; voice?: string; format?: string }): { text: string; voice: string; format: string | null } {
  const text = ask.text?.trim();
  if (!text) throw new Error(`${what} is generated speech and has no text`);
  const voice = ask.voice?.trim().toLowerCase();
  // The generator refuses a request that names no voice, so this is the one field speech cannot leave out.
  if (!voice) throw new Error(`${what} needs "voice": the speech generator does not speak without one. Its voices: ${list(SPEECH_GENERATOR.voices)}`);
  if (!(SPEECH_GENERATOR.voices as readonly string[]).includes(voice)) throw new Error(`${what}: the speech generator has these voices: ${list(SPEECH_GENERATOR.voices)}. "${ask.voice}" is not one of them`);
  let format: string | null = null;
  if (ask.format?.trim()) {
    format = ask.format.trim().toLowerCase();
    if (!(SPEECH_GENERATOR.formats as readonly string[]).includes(format)) throw new Error(`${what}: the speech generator answers in these formats: ${list(SPEECH_GENERATOR.formats)}. "${ask.format}" is not one of them`);
  }
  return { text, voice, format };
}

const NO_MUSIC = "There is no music or sound-effect generator. Place an attached file, or leave it out";

function checkGenerate(named: Named): void {
  const { source, what } = named;
  if (named.media === "image") imageAsk(named);
  else if (named.media === "video") videoAsk(what, source);
  else {
    if (source.instrumental) throw new Error(`${what} asks for generated music. ${NO_MUSIC}`);
    speechAsk(what, { text: source.prompt, voice: source.voice, format: source.format });
  }
}

/** Refuse, before building and before anything is paid for, what this version of the platform cannot make. */
export function assertPlatformBuilds(composition: Composition): void {
  for (const item of composition.deliverables) {
    const fail = (message: string): never => {
      throw new Error(`${item.filename}: ${message}`);
    };
    if (!BUILDABLE_KINDS.includes(item.kind)) fail(`this version of the platform cannot build kind "${item.kind}". The kinds it builds are ${BUILDABLE_KINDS.join(", ")}`);
    try {
      for (const named of sourcesOf(item)) {
        const { source, what } = named;
        if (source.kind === "place" && !source.file?.trim()) throw new Error(`${what} names no attached file`);
        if (source.kind === "svg" && !source.svg?.trim()) throw new Error(`${what} has no svg markup`);
        if (named.media !== "image" && source.kind === "svg") throw new Error(`${what} cannot be svg markup. Place an attached file or generate it`);
        if (source.kind === "frame") {
          if (named.media !== "image") throw new Error(`${what} is a ${named.media}; a frame of a video is a picture`);
          if (!source.from?.trim()) throw new Error(`${what} is a frame and has no "from", the video it is taken from`);
          if (source.at_sec === undefined && source.frame === undefined) throw new Error(`${what} is a frame and has no "at_sec" or "frame", to say which one`);
        }
        if (source.kind === "generate") checkGenerate(named);
      }
      if (item.kind === "video") {
        for (const [index, clip] of (item.clips ?? []).entries()) if (clip.prompt?.trim()) videoAsk(`clip ${index + 1}`, clip);
        for (const [index, overlay] of (item.overlays ?? []).entries()) {
          if (!overlay.file?.trim() && !overlay.svg?.trim()) throw new Error(`overlay ${index + 1} needs "file", an attached picture, or "svg", the markup`);
        }
        if (item.music?.prompt?.trim() && !item.music.file?.trim()) throw new Error(`"music" has a prompt. ${NO_MUSIC}`);
      }
      if (item.kind === "audio") {
        if (item.source?.kind === "generate") throw new Error(`an audio file's "source" is a placed file. Put generated speech in "speech"`);
        if (item.music?.prompt?.trim() && !item.music.file?.trim()) throw new Error(`"music" has a prompt. ${NO_MUSIC}`);
        for (const [index, cue] of (item.speech ?? []).entries()) speechAsk(`speech ${index + 1}`, cue);
        const spoken = (item.speech?.length ?? 0) > 0 || (item.places?.length ?? 0) > 0 || item.source?.kind === "place";
        if (spoken && item.music?.file?.trim() && !item.music.until) {
          throw new Error(`"music" needs "until": "speech", "music" or "longest". It says how long the file runs when music is mixed with what is spoken`);
        }
      }
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  }
}

/** Every attached file a deliverable names, with the words for where, and whether it must be a picture. */
function namedFiles(item: CompositionDeliverable): { name: string; what: string; picture: boolean }[] {
  const out: { name: string; what: string; picture: boolean }[] = [];
  for (const { source, what } of sourcesOf(item)) {
    if (source.kind === "place") out.push({ name: source.file ?? "", what: `${what} places`, picture: false });
    if (source.kind === "generate") for (const name of source.references ?? []) out.push({ name, what: `${what} uses as a reference`, picture: true });
  }
  if (item.kind === "video") {
    for (const [index, clip] of (item.clips ?? []).entries()) {
      if (clip.prompt?.trim()) for (const name of clip.references ?? []) out.push({ name, what: `clip ${index + 1} uses as a reference`, picture: true });
      else if (clip.file) out.push({ name: clip.file, what: `clip ${index + 1} places`, picture: false });
    }
    for (const [index, overlay] of (item.overlays ?? []).entries()) if (overlay.file?.trim()) out.push({ name: overlay.file, what: `overlay ${index + 1} places`, picture: true });
    if (item.music?.file?.trim()) out.push({ name: item.music.file, what: "its music places", picture: false });
  }
  if (item.kind === "audio") {
    for (const name of item.places ?? []) out.push({ name, what: "it places", picture: false });
    if (item.source?.kind === "place") out.push({ name: item.source.file ?? "", what: "its source places", picture: false });
    if (item.music?.file?.trim()) out.push({ name: item.music.file, what: "its music places", picture: false });
  }
  return out;
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** The video deliverable of this composition that a frame's "from" names, by filename or id. */
function videoNamed(composition: Composition, from: string): CompositionDeliverable | undefined {
  return composition.deliverables.find((item) => item.kind === "video" && (sameName(item.filename, from) || sameName(item.id, from) || sameName(stripExt(item.filename), from)));
}

/**
 * A named file must be one that is attached, and a reference must be a picture. A frame
 * must come from a video: one of this task's own files, or an attached one. Checked
 * while the model can still be asked to fix it. `laterFiles` are files of the same task
 * that are written in another reply.
 */
export function assertPlacedFilesExist(composition: Composition, filesByName: Map<string, string>, laterFiles: string[] = []): void {
  for (const item of composition.deliverables) {
    for (const { name, what, picture } of namedFiles(item)) {
      const abs = lookupInlineFile(filesByName, name);
      if (!abs) throw new Error(`${item.filename}: ${what} "${name}", which does not match an attached filename`);
      if (picture && !sniffImage(fs.readFileSync(abs))) throw new Error(`${item.filename}: ${what} "${name}", which is not a picture (png, jpg, webp, gif, svg)`);
    }
    for (const { source, what } of sourcesOf(item)) {
      if (source.kind !== "frame") continue;
      const from = source.from ?? "";
      if (videoNamed(composition, from)) continue;
      const later = laterFiles.find((name) => sameName(name, from) || sameName(stripExt(name), from));
      if (later) {
        if (!isVideoName(later)) throw new Error(`${item.filename}: ${what} takes a frame from "${from}", which is not a video`);
        continue;
      }
      const abs = lookupInlineFile(filesByName, from);
      if (!abs) throw new Error(`${item.filename}: ${what} takes a frame from "${from}", which is neither a video among this task's files nor an attached file`);
      if (!isVideoName(abs)) throw new Error(`${item.filename}: ${what} takes a frame from "${from}", which is not a video`);
    }
  }
}

export interface BuildOptions {
  composition: Composition;
  outDir: string;
  filesByName: Map<string, string>;
  /** Makes generated media. Without it a composition that asks for generated media is refused. */
  media?: MediaMaker;
  /** The turn these files belong to, for the record of generated media. */
  turn?: number;
  /** True when the build only proves that a reply can be built. */
  trial?: boolean;
  /** Files of the same task that another reply writes. A frame taken from one of them is left for the build of the whole task. */
  laterFiles?: string[];
  /**
   * Where finished videos and PDFs are kept between builds of the same task. An entry
   * that has not changed, made from files that have not changed, is not encoded twice.
   */
  cacheDir?: string;
}

interface Ctx {
  composition: Composition;
  filesByName: Map<string, string>;
  staging: string;
  media?: MediaMaker;
  cacheDir?: string;
  laterFiles: string[];
  trial: boolean;
  use: (where: string) => MediaUse;
  /** Videos built so far in this build, by deliverable id. */
  videos: Map<string, string>;
}

/** Thrown inside a trial build for a file that can only be made once the whole task is built. */
class LeftForLater extends Error {}

export async function buildComposition(opts: BuildOptions): Promise<BuiltFile[]> {
  assertPlatformBuilds(opts.composition);
  const ctx: Ctx = {
    composition: opts.composition,
    filesByName: opts.filesByName,
    staging: path.join(opts.outDir, ".staged"),
    media: opts.media,
    cacheDir: opts.cacheDir,
    laterFiles: opts.laterFiles ?? [],
    trial: Boolean(opts.trial),
    use: (where) => ({ turn: opts.turn ?? 0, where, ...(opts.trial ? { trial: true } : {}) }),
    videos: new Map(),
  };
  fs.mkdirSync(opts.outDir, { recursive: true });
  const items = opts.composition.deliverables;
  const built = new Map<CompositionDeliverable, BuiltFile>();
  const named = async (item: CompositionDeliverable, make: () => Promise<BuiltFile>) => {
    try {
      built.set(item, await make());
    } catch (error) {
      if (error instanceof LeftForLater) return;
      const message = error instanceof Error ? error.message : String(error);
      throw message.startsWith(`${item.filename}:`) ? error : Object.assign(error instanceof Error ? error : new Error(message), { message: `${item.filename}: ${message}` });
    }
  };
  // Videos first: a picture may be a frame of one.
  for (const item of items) {
    if (item.kind !== "video") continue;
    await named(item, async () => {
      const file = await writeVideo(item, opts.outDir, ctx);
      ctx.videos.set(item.id, file.absPath);
      return file;
    });
  }
  for (const item of items) {
    if (item.kind === "video") continue;
    await named(item, async () => {
      if (item.kind === "html") return writeHtml(item, opts.outDir, ctx);
      if (item.kind === "svg") {
        const svg = expandInlineFiles(item.svg ?? "", opts.filesByName);
        const dest = uniqueDest(opts.outDir, item.filename, ".svg");
        fs.writeFileSync(dest, svg, "utf8");
        return { id: item.id, kind: item.kind, filename: path.basename(dest), absPath: dest };
      }
      if (item.kind === "image") return writeImage(item, opts.outDir, ctx);
      if (item.kind === "pptx") return writeDeck(item, opts.outDir, ctx);
      if (item.kind === "audio") return writeAudio(item, opts.outDir, ctx);
      if (item.kind === "pdf") return writePdfFile(item, opts.outDir, ctx);
      throw new Error(`unsupported kind ${item.kind}`);
    });
  }
  fs.rmSync(ctx.staging, { recursive: true, force: true });
  return items.map((item) => built.get(item)).filter((file): file is BuiltFile => Boolean(file));
}

function needMaker(ctx: Ctx, where: string): MediaMaker {
  if (!ctx.media) throw new Error(`${where}: generated media was asked for, and this build was given no generator`);
  return ctx.media;
}

function attached(ctx: Ctx, name: string): string {
  const abs = lookupInlineFile(ctx.filesByName, name);
  if (!abs) throw new Error(`Attached file not found: ${name}`);
  return abs;
}

const references = (ctx: Ctx, names: string[] | undefined) => (names ?? []).map((name) => attached(ctx, name));

function stage(ctx: Ctx, name: string): string {
  fs.mkdirSync(ctx.staging, { recursive: true });
  return path.join(ctx.staging, name);
}

/** What identifies a large file that stays where it is (an attached or generated clip): its place, size and time of writing. */
function fileFacts(abs: string): string {
  const stat = fs.statSync(abs);
  return `${abs}|${stat.size}|${Math.round(stat.mtimeMs)}`;
}

/** What identifies a file that is written afresh for each build (a drawn overlay, a placed picture): its bytes. */
const bytesOf = (abs: string) => sha256(fs.readFileSync(abs));

/**
 * A finished file from the build cache, or made now and kept there. The key covers the
 * composition entry and every file it is made from, so anything that changes makes a new file.
 */
async function kept(ctx: Ctx, entry: unknown, inputs: string[], ext: string, notes: string[], make: (dest: string, notes: string[]) => Promise<string | void>): Promise<string> {
  if (!ctx.cacheDir) {
    const dest = stage(ctx, `built-${sha256(JSON.stringify(entry)).slice(0, 16)}${ext}`);
    return (await make(dest, notes)) ?? dest;
  }
  const key = sha256(JSON.stringify({ v: 1, entry, inputs })).slice(0, 32);
  const dest = path.join(ctx.cacheDir, `${key}${ext}`);
  const record = path.join(ctx.cacheDir, `${key}.json`);
  const saved = readJson<{ file: string; notes: string[] }>(record);
  if (saved && fs.existsSync(saved.file)) {
    notes.push(...saved.notes);
    return saved.file;
  }
  fs.mkdirSync(ctx.cacheDir, { recursive: true });
  const own: string[] = [];
  const file = (await make(dest, own)) ?? dest;
  writeJson(record, { file, notes: own });
  notes.push(...own);
  return file;
}

/** One frame of a video, as a PNG exactly as the video holds it. */
async function resolveFrame(named: Named, id: string, ctx: Ctx, filename: string, notes: string[]): Promise<string> {
  const { source } = named;
  const from = source.from ?? "";
  const own = videoNamed(ctx.composition, from);
  let video: string | undefined = own ? ctx.videos.get(own.id) : undefined;
  if (!video && !own) {
    if (ctx.laterFiles.some((name) => sameName(name, from) || sameName(stripExt(name), from))) {
      if (ctx.trial) throw new LeftForLater();
      throw new Error(`${named.what} takes a frame from "${from}", which was not built`);
    }
    video = attached(ctx, from);
  }
  if (!video) throw new Error(`${named.what} takes a frame from "${from}", which was not built`);
  const dest = stage(ctx, `${safeId(id)}-frame.png`);
  const got = await videoStill(video, dest, { atSec: source.at_sec, frame: source.frame });
  if (got.clamped) {
    notes.push(`${filename}: ${named.what} asks for ${source.frame !== undefined ? `frame ${source.frame}` : `the frame at ${source.at_sec} seconds`} of "${from}", which has ${got.frames} frames (${(got.frames / got.fps).toFixed(2)} seconds). Frame ${got.frame}, the nearest there is, was taken.`);
  }
  return dest;
}

/** The file a source stands for: the attached file, the SVG written out, a frame of a video, or the generated picture, clip or speech. */
async function resolveAsset(named: Named, id: string, ctx: Ctx, filename: string, notes: string[]): Promise<string> {
  const { source } = named;
  if (source.kind === "place") return attached(ctx, source.file ?? "");
  if (source.kind === "svg") {
    const dest = stage(ctx, `${safeId(id)}.svg`);
    fs.writeFileSync(dest, expandInlineFiles(source.svg ?? "", ctx.filesByName), "utf8");
    return dest;
  }
  if (source.kind === "frame") return resolveFrame(named, id, ctx, filename, notes);
  const where = `${filename}: ${named.what}`;
  const maker = needMaker(ctx, where);
  if (named.media === "video") return maker.video({ ...videoAsk(named.what, source), references: references(ctx, source.references) }, ctx.use(where));
  if (named.media === "audio") return maker.speech(speechAsk(named.what, { text: source.prompt, voice: source.voice, format: source.format }), ctx.use(where));
  return maker.image({ ...imageAsk(named), references: references(ctx, source.references) }, ctx.use(where));
}

/**
 * The file a source stands for, at the size the source asks for. A picture (placed,
 * generated or a frame) with width and height is brought to those exact pixels, as a
 * PNG: scaled when the shape is the same, and by "fit" when it is not.
 */
async function resolveSource(named: Named, id: string, ctx: Ctx, filename: string, notes: string[]): Promise<string> {
  const abs = await resolveAsset(named, id, ctx, filename, notes);
  const { source } = named;
  if (source.kind === "svg" || named.media !== "image" || !(source.width && source.height)) return abs;
  const actual = sniffImage(fs.readFileSync(abs));
  if (!actual || actual === "svg") return abs;
  const dest = stage(ctx, `${safeId(id)}-fit.png`);
  return fitImage(abs, dest, { width: source.width, height: source.height, fit: source.fit, padColor: source.pad_color }, named.what);
}

/**
 * kind "image": a picture file under this name, from a source the model chose. Writing
 * it in the format its name declares is part of building it. The size is the one the
 * model gave (on the deliverable, on the source or in its SVG); the platform does not pick one.
 * What cannot be made is not corrected: a photo named .svg is written as given, and that is recorded.
 */
async function writeImage(item: CompositionDeliverable, outDir: string, ctx: Ctx): Promise<BuiltFile> {
  if (!item.source) throw new Error("an image needs a source");
  const named = sourcesOf(item).find((entry) => entry.what === "its source")!;
  const notes: string[] = [];
  const src = await resolveSource(named, item.id, ctx, item.filename, notes);
  const actual = sniffImage(fs.readFileSync(src));
  if (!actual) throw new Error(`${item.source.kind === "place" ? `"${item.source.file}"` : "its source"} is not a picture this platform can read (png, jpg, webp, gif, svg)`);
  const wanted = formatForFilename(item.filename);
  const dest = uniqueDest(outDir, item.filename, imageExtension(actual));
  if (wanted && wanted !== "svg") {
    await convertImage(src, dest, wanted, { width: item.width, height: item.height, fit: item.fit, padColor: item.pad_color, quality: wanted === "jpeg" || wanted === "webp" ? item.quality : undefined, notes });
  } else {
    if (wanted === "svg" && actual !== "svg") notes.push(`${item.filename}: the picture is ${actual}, not svg, and a picture made of pixels cannot be turned into svg. It was written as given`);
    else if (!wanted) notes.push(`${item.filename}: the filename does not name a picture format the platform writes (png, jpg, webp, gif, svg). The ${actual} was written as given`);
    fs.copyFileSync(src, dest);
  }
  return { id: item.id, kind: item.kind, filename: path.basename(dest), absPath: dest, ...(notes.length ? { notes } : {}) };
}

/** kind "pptx": every image, video and audio element's file is resolved first, then the deck is written. */
async function writeDeck(item: CompositionDeliverable, outDir: string, ctx: Ctx): Promise<BuiltFile> {
  const slots = new Map<string, string>();
  const named = sourcesOf(item);
  const notes: string[] = [];
  let next = 0;
  for (const [i, slide] of (item.slides ?? []).entries()) {
    for (const [e, el] of slide.elements.entries()) {
      if (!el.source || el.type === "text" || el.type === "shape") continue;
      slots.set(slotKey(i, e), await resolveSource(named[(item.assets ?? []).length + next]!, `${item.id}-${slotKey(i, e)}`, ctx, item.filename, notes));
      next += 1;
    }
  }
  const dest = uniqueDest(outDir, item.filename, ".pptx");
  await writePptx({ item, slots, dest, workDir: ctx.staging, notes });
  return { id: item.id, kind: item.kind, filename: path.basename(dest), absPath: dest, ...(notes.length ? { notes } : {}) };
}

/** An overlay's picture as a file ffmpeg reads: a raster as it is, an SVG drawn to a PNG at the size the overlay gives or the SVG declares. */
async function overlayPicture(overlay: NonNullable<CompositionDeliverable["overlays"]>[number], index: number, item: CompositionDeliverable, ctx: Ctx, notes: string[]): Promise<OverlayPlan> {
  const what = `overlay ${index + 1}`;
  const plan = {
    what,
    x: overlay.x,
    y: overlay.y,
    startSec: overlay.start_sec,
    endSec: overlay.end_sec,
    fadeInSec: overlay.fade_in_sec,
    fadeOutSec: overlay.fade_out_sec,
    opacity: overlay.opacity,
  };
  let markup = overlay.svg?.trim() ? expandInlineFiles(overlay.svg, ctx.filesByName) : null;
  let file = overlay.file?.trim() ? attached(ctx, overlay.file) : null;
  if (file && sniffImage(fs.readFileSync(file)) === "svg") {
    markup = fs.readFileSync(file, "utf8");
    file = null;
  }
  if (markup) {
    // An SVG has no pixels of its own: it is drawn at the size the overlay names, keeping its shape when only one side is named.
    const declared = svgIntrinsicSize(markup);
    let width = overlay.width;
    let height = overlay.height;
    if (declared && width !== undefined && height === undefined) height = (width * declared.height) / declared.width;
    if (declared && height !== undefined && width === undefined) width = (height * declared.width) / declared.height;
    const drawn = await drawSvg(markup, width !== undefined && height !== undefined ? { width, height } : {});
    const note = fontNote(drawn.fonts, "The platform's browser");
    if (note && !notes.includes(note)) notes.push(note);
    const dest = stage(ctx, `${safeId(item.id)}-overlay-${index + 1}.png`);
    fs.writeFileSync(dest, drawn.png);
    return { ...plan, file: dest };
  }
  if (!file) throw new Error(`${what} needs "file" or "svg"`);
  if (!sniffImage(fs.readFileSync(file))) throw new Error(`${what}: "${overlay.file}" is not a picture (png, jpg, webp, gif, svg)`);
  return { ...plan, file, width: overlay.width, height: overlay.height };
}

/**
 * kind "video": the clips in play order, placed or generated, each cut, cropped and
 * fitted as the composition says, with overlays, music and colour. One placed clip
 * with nothing asked of it is delivered as it is.
 */
async function writeVideo(item: CompositionDeliverable, outDir: string, ctx: Ctx): Promise<BuiltFile> {
  const clips = item.clips ?? [];
  const notes: string[] = [];
  // Clips are made a few at a time: each one is a job of a minute or more at the generator.
  const files = await mapLimit(clips, 3, async (clip, index) => {
    const what = `clip ${index + 1}`;
    if (!clip.prompt?.trim()) return attached(ctx, clip.file ?? "");
    const where = `${item.filename}: ${what}`;
    return needMaker(ctx, where).video({ ...videoAsk(what, clip), references: references(ctx, clip.references) }, ctx.use(where));
  });
  const overlays: OverlayPlan[] = [];
  for (const [index, overlay] of (item.overlays ?? []).entries()) overlays.push(await overlayPicture(overlay, index, item, ctx, notes));
  const music = item.music?.file?.trim() ? attached(ctx, item.music.file) : undefined;
  const { id: _id, filename: _filename, ...entry } = item;
  const made = await kept(ctx, entry, [...files.map(fileFacts), ...overlays.map((overlay) => bytesOf(overlay.file)), ...(music ? [fileFacts(music)] : [])], ".mp4", notes, async (dest, own) => {
    const result = await editVideo(
      {
        clips: clips.map((clip, index) => ({
          file: files[index]!,
          what: `clip ${index + 1}`,
          startSec: clip.start_sec,
          endSec: clip.end_sec,
          crop: clip.crop,
          fit: clip.fit,
          padColor: clip.pad_color,
          mute: clip.audio === "mute",
          volumeDb: clip.volume_db,
          color: clip.color,
        })),
        width: item.width,
        height: item.height,
        fps: item.fps,
        fit: item.fit,
        padColor: item.pad_color,
        mute: item.audio === "mute",
        color: item.color,
        overlays,
        music: music ? { file: music, startSec: item.music?.start_sec, atSec: item.music?.at_sec, levelDb: item.music?.level_db, fadeInSec: item.music?.fade_in_sec, fadeOutSec: item.music?.fade_out_sec } : undefined,
        videoBitrateKbps: item.video_bitrate_kbps,
        audioBitrateKbps: item.audio_bitrate_kbps,
        sampleRate: item.sample_rate,
        channels: item.channels,
      },
      dest,
      own,
    );
    return result.file;
  });
  return writeMedia(item, "video", made, outDir, notes);
}

/**
 * kind "audio": attached files play first, then the speech, and attached music is
 * mixed with that. Pieces that are joined take the sample rate and channel count of
 * the first piece unless the composition names others.
 */
async function writeAudio(item: CompositionDeliverable, outDir: string, ctx: Ctx): Promise<BuiltFile> {
  const notes: string[] = [];
  const names = [...(item.places ?? [])];
  if (item.source?.kind === "place" && item.source.file && !names.some((name) => name.toLowerCase() === item.source!.file!.toLowerCase())) names.push(item.source.file);
  const pieces = names.map((name) => attached(ctx, name));
  for (const [index, cue] of (item.speech ?? []).entries()) {
    const what = `speech ${index + 1}`;
    const where = `${item.filename}: ${what}`;
    if (cue.style?.trim()) notes.push(`${what}: "style" is not used: the speech generator has no style setting. The text was spoken as written.`);
    pieces.push(await needMaker(ctx, where).speech(speechAsk(what, cue), ctx.use(where)));
  }
  const music = item.music?.file?.trim() ? attached(ctx, item.music.file) : undefined;
  const first = pieces[0] ?? music;
  if (!first) throw new Error("audio needs speech, attached music, or a placed file");
  const own = await avInfo(first);
  if (!own.hasAudio) throw new Error(`"${path.basename(first)}" has no sound`);
  const format = { sampleRate: item.sample_rate ?? own.sampleRate ?? 44_100, channels: item.channels ?? own.channels ?? 2 };
  const reshape = item.sample_rate !== undefined || item.channels !== undefined;
  let spoken: string | undefined;
  if (pieces.length === 1 && !reshape) spoken = pieces[0];
  else if (pieces.length) {
    spoken = stage(ctx, `${safeId(item.id)}-speech.wav`);
    await concatAudio(pieces, spoken, format);
  }
  let current = spoken ?? music!;
  if (spoken && music) {
    current = stage(ctx, `${safeId(item.id)}-mix.wav`);
    await mixAudio(spoken, music, current, item, format);
  } else if (!spoken && reshape) {
    current = stage(ctx, `${safeId(item.id)}-music.wav`);
    await concatAudio([music!], current, format);
  }
  return writeMedia(item, "audio", current, outDir, notes);
}

/** Write a built video or sound file under its name, in the format the name says. */
async function writeMedia(item: CompositionDeliverable, kind: "video" | "audio", src: string, outDir: string, notes: string[]): Promise<BuiltFile> {
  const dest = uniqueDest(outDir, item.filename, path.extname(src) || (kind === "video" ? ".mp4" : ".wav"));
  const result = await encodeMediaTo(kind, src, dest, { audioBitrateKbps: item.audio_bitrate_kbps, videoBitrateKbps: item.video_bitrate_kbps });
  if (result === "unsupported") {
    notes.push(`${path.extname(dest) || "This name"} is not a ${kind === "video" ? "video" : "sound"} format the platform writes (${mediaExtensions(kind).join(", ")}). The ${path.extname(src).slice(1)} file was written under this name as it is.`);
  }
  return { id: item.id, kind: item.kind, filename: path.basename(dest), absPath: dest, ...(notes.length ? { notes } : {}) };
}

/**
 * kind "pdf": the HTML printed by the platform's browser, with its pictures beside it
 * and the fonts it names fetched. Print settings, when given, are applied by Ghostscript.
 */
async function writePdfFile(item: CompositionDeliverable, outDir: string, ctx: Ctx): Promise<BuiltFile> {
  const notes: string[] = [];
  const folder = path.join(ctx.staging, `${safeId(item.id)}-pdf`);
  fs.rmSync(folder, { recursive: true, force: true });
  fs.mkdirSync(folder, { recursive: true });
  const placed = await placeAssets(item, folder, ctx, notes);
  const body = expandInlineFiles(substituteAssets(item.html ?? "", placed, folder), ctx.filesByName);
  const css = await pdfFontCss(body, notes);
  const style = css ? `<style>${css.replace(/<\/style/gi, "<\\/style")}</style>` : "";
  const html = !style ? body : /<head[^>]*>/i.test(body) ? body.replace(/<head[^>]*>/i, (tag) => `${tag}${style}`) : /<html[^>]*>/i.test(body) ? body.replace(/<html[^>]*>/i, (tag) => `${tag}<head>${style}</head>`) : `${style}${body}`;
  fs.writeFileSync(path.join(folder, "index.html"), html, "utf8");
  const { id: _id, filename: _filename, ...entry } = item;
  const made = await kept(ctx, { entry, html: sha256(html) }, [...placed.values()].map((asset) => bytesOf(asset.abs)), ".pdf", notes, async (dest, own) => {
    await writePdf({ folder, entry: "index.html", dest, widthIn: item.width_in, heightIn: item.height_in, print: item.print, notes: own });
  });
  const dest = uniqueDest(outDir, item.filename, ".pdf");
  fs.copyFileSync(made, dest);
  return { id: item.id, kind: item.kind, filename: path.basename(dest), absPath: dest, ...(notes.length ? { notes } : {}) };
}

async function writeHtml(item: CompositionDeliverable, outDir: string, ctx: Ctx): Promise<BuiltFile> {
  const folder = path.join(outDir, `${safeId(item.id)}-html`);
  fs.mkdirSync(folder, { recursive: true });
  const notes: string[] = [];
  const placed = await placeAssets(item, folder, ctx, notes);
  const written: string[] = [...placed.values()].map((asset) => asset.abs);
  for (const file of item.files ?? []) {
    const rel = safeRel(file.path);
    const dest = path.join(folder, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, expandInlineFiles(substituteAssets(file.content, placed, path.dirname(dest)), ctx.filesByName), "utf8");
    written.push(dest);
  }
  const entryPath = htmlEntry(item, folder, written);
  const extra = notes.length ? { notes } : {};
  if (written.length === 1 && !(item.assets ?? []).length) {
    const only = written[0]!;
    const dest = uniqueDest(outDir, item.filename, path.extname(only) || ".html");
    fs.copyFileSync(only, dest);
    return { id: item.id, kind: item.kind, filename: path.basename(dest), absPath: dest, folder, entryPath, ...extra };
  }
  const zipName = item.filename.toLowerCase().endsWith(".zip") ? item.filename : `${stripExt(item.filename)}.zip`;
  const dest = uniqueDest(outDir, zipName, ".zip");
  const zip = new JSZip();
  for (const abs of written) {
    const rel = path.relative(folder, abs).replace(/\\/g, "/");
    zip.file(rel, fs.readFileSync(abs), { createFolders: false });
  }
  fs.writeFileSync(dest, await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }));
  return { id: item.id, kind: item.kind, filename: path.basename(dest), absPath: dest, folder, entryPath, ...extra };
}

function htmlEntry(item: CompositionDeliverable, folder: string, written: string[]): string | undefined {
  const wanted = item.entry?.trim();
  if (wanted) {
    const abs = path.join(folder, safeRel(wanted));
    if (fs.existsSync(abs)) return abs;
  }
  return written.find((abs) => /\.html?$/i.test(abs));
}

async function placeAssets(item: CompositionDeliverable, folder: string, ctx: Ctx, notes: string[]): Promise<Map<string, { abs: string; embed?: "path" | "data_uri" }>> {
  const placed = new Map<string, { abs: string; embed?: "path" | "data_uri" }>();
  const named = sourcesOf(item);
  for (const [index, asset] of (item.assets ?? []).entries()) {
    const abs = await resolveSource(named[index]!, `${item.id}-${asset.id}`, ctx, item.filename, notes);
    const rel = safeRel(asset.filename || `assets/${safeId(asset.id)}${path.extname(abs) || ".bin"}`);
    const dest = path.join(folder, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (path.resolve(abs) !== path.resolve(dest)) fs.copyFileSync(abs, dest);
    placed.set(asset.id, { abs: dest, embed: asset.embed });
  }
  return placed;
}

function substituteAssets(content: string, placed: Map<string, { abs: string; embed?: "path" | "data_uri" }>, fromDir: string): string {
  let out = content;
  for (const [id, asset] of placed) {
    const token = `{{asset:${id}}}`;
    const replacement =
      asset.embed === "data_uri" && /\.(png|jpe?g|svg|webp|gif)$/i.test(asset.abs)
        ? `data:${mimeForPath(asset.abs)};base64,${fs.readFileSync(asset.abs).toString("base64")}`
        : path.relative(fromDir, asset.abs).replace(/\\/g, "/");
    out = out.split(token).join(replacement);
  }
  return out;
}

function mimeForPath(abs: string): string {
  if (/\.png$/i.test(abs)) return "image/png";
  if (/\.jpe?g$/i.test(abs)) return "image/jpeg";
  if (/\.svg$/i.test(abs)) return "image/svg+xml";
  if (/\.webp$/i.test(abs)) return "image/webp";
  if (/\.gif$/i.test(abs)) return "image/gif";
  return "application/octet-stream";
}

function uniqueDest(dir: string, filename: string, fallbackExt: string): string {
  const base = path.basename(filename).replace(/[^\w.\-()+ ]+/g, "_") || `file${fallbackExt}`;
  const ext = path.extname(base) ? "" : fallbackExt;
  let dest = path.join(dir, `${base}${ext}`);
  if (!fs.existsSync(dest)) return dest;
  const stem = path.basename(dest, path.extname(dest));
  const useExt = path.extname(dest);
  let n = 2;
  while (fs.existsSync(dest)) {
    dest = path.join(dir, `${stem}-${n}${useExt}`);
    n += 1;
  }
  return dest;
}
