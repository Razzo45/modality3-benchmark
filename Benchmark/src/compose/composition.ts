/**
 * The composition format: the JSON a model writes to describe its output files.
 * The platform turns it into the real files. The model never runs code.
 *
 * Copied from Autocook, src/pipeline/composition.ts at commit 9d46a1b (branch
 * feat/pptx-embed-media): the schema, the tolerant normaliser, the parser and the
 * buildability checks, unchanged apart from the removal of the Gemini tool-session
 * hooks (write_svg / write_html staging), which this platform does not use.
 * One fix: a reply is read as a whole JSON object before any code fence is looked
 * for, so a page whose own text contains code fences is not cut at the first one.
 * One addition: "background" on a source, for a generated picture with nothing behind it.
 * The instruction text is in instructions.ts and the file builder in build.ts.
 */
import path from "node:path";
import { z } from "zod";
import { extractJsonObject } from "@/util";
import { assertInlinable, inlineNames, lookupInlineFile } from "./inlineFiles";

const colorSchema = z.object({
  /** Colour temperature in kelvin; 6500 leaves the picture as it is, lower is warmer. */
  temperature_k: z.number().positive().optional(),
  /** Added to every pixel, from -1 to 1; 0 leaves the picture as it is. */
  brightness: z.number().optional(),
  /** 1 leaves the picture as it is. */
  contrast: z.number().optional(),
  saturation: z.number().optional(),
  gamma: z.number().positive().optional(),
});
export type ColorAdjust = z.infer<typeof colorSchema>;

const sourceSchema = z.object({
  kind: z.enum(["place", "generate", "svg", "frame"]),
  /** For a frame: the video it is taken from (a video in this task's files, or an attached one), and where. */
  from: z.string().optional(),
  at_sec: z.number().min(0).optional(),
  frame: z.number().int().optional(),
  resolution: z.string().optional(),
  format: z.string().optional(),
  file: z.string().optional(),
  prompt: z.string().optional(),
  references: z.array(z.string()).optional().default([]),
  svg: z.string().optional(),
  media: z.enum(["image", "video", "audio"]).optional(),
  width: z.number().positive().optional(),
  height: z.number().positive().optional(),
  fit: z.enum(["contain", "cover", "stretch"]).optional(),
  pad_color: z.string().optional(),
  duration_sec: z.number().positive().optional(),
  aspect: z.string().optional(),
  voice: z.string().optional(),
  style: z.string().optional(),
  instrumental: z.boolean().optional(),
  /** For a generated picture: nothing behind the subject, or a filled background. */
  background: z.enum(["transparent", "opaque"]).optional(),
});
export type MediaSource = z.infer<typeof sourceSchema>;

const elementSchema = z.object({
  type: z.enum(["text", "shape", "image", "video", "audio"]),
  text: z.string().optional(),
  x: z.number().optional(),
  y: z.number().optional(),
  w: z.number().optional(),
  h: z.number().optional(),
  size: z.number().positive().optional(),
  bold: z.boolean().optional(),
  color: z.string().optional(),
  align: z.enum(["left", "center", "right"]).optional(),
  font: z.string().optional(),
  fill: z.string().optional(),
  source: sourceSchema.optional(),
});

const slideSchema = z.object({
  notes: z.string().optional(),
  background: z.string().optional(),
  font: z.string().optional(),
  elements: z.array(elementSchema).min(1),
});

const assetSchema = z.object({
  id: z.string().min(1),
  filename: z.string().optional(),
  embed: z.enum(["path", "data_uri"]).optional(),
  source: sourceSchema,
});

const cropSchema = z.object({ x: z.number().min(0), y: z.number().min(0), width: z.number().positive(), height: z.number().positive() });

const clipSchema = z.object({
  prompt: z.string().optional(),
  file: z.string().optional(),
  duration_sec: z.number().positive().optional(),
  aspect: z.string().optional(),
  resolution: z.string().optional(),
  references: z.array(z.string()).optional().default([]),
  /** The part of the clip that plays, in seconds of the clip. */
  start_sec: z.number().min(0).optional(),
  end_sec: z.number().positive().optional(),
  /** The part of the clip's own frame that is used, in its pixels. */
  crop: cropSchema.optional(),
  fit: z.enum(["contain", "cover", "stretch"]).optional(),
  pad_color: z.string().optional(),
  audio: z.enum(["keep", "mute"]).optional(),
  volume_db: z.number().optional(),
  color: colorSchema.optional(),
});
export type VideoClip = z.infer<typeof clipSchema>;

const overlaySchema = z.object({
  file: z.string().optional(),
  svg: z.string().optional(),
  /** The overlay's top-left corner, in pixels of the finished frame. */
  x: z.number(),
  y: z.number(),
  width: z.number().positive().optional(),
  height: z.number().positive().optional(),
  start_sec: z.number().min(0).optional(),
  end_sec: z.number().positive().optional(),
  fade_in_sec: z.number().min(0).optional(),
  fade_out_sec: z.number().min(0).optional(),
  opacity: z.number().min(0).max(1).optional(),
});
export type VideoOverlay = z.infer<typeof overlaySchema>;

const speechSchema = z.object({
  text: z.string().min(1),
  voice: z.string().optional(),
  format: z.string().optional(),
  style: z.string().optional(),
});

const musicSchema = z.object({
  prompt: z.string().optional(),
  file: z.string().optional(),
  instrumental: z.boolean().optional(),
  duration_sec: z.number().positive().optional(),
  /** Gain on the music in dB (0 = as it is). */
  level_db: z.number().optional(),
  /** How long a speech-and-music mix runs: the speech, the music, or the longer of the two. */
  until: z.enum(["speech", "music", "longest"]).optional(),
  /** Where in the music file to begin, and when in the video it begins. */
  start_sec: z.number().min(0).optional(),
  at_sec: z.number().min(0).optional(),
  fade_in_sec: z.number().min(0).optional(),
  fade_out_sec: z.number().min(0).optional(),
});

const printSchema = z.object({
  /** How far the page runs past the trim edge on every side, in inches. */
  bleed_in: z.number().min(0).optional(),
  color_space: z.enum(["cmyk", "gray"]).optional(),
  standard: z.enum(["PDF/X-4"]).optional(),
  title: z.string().optional(),
});
export type PrintSettings = z.infer<typeof printSchema>;

const fileSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
});

export const deliverableSchema = z.object({
  id: z.string().min(1),
  filename: z.string().min(1),
  kind: z.enum(["pptx", "pdf", "docx", "html", "svg", "image", "video", "audio"]),
  font: z.string().optional(),
  width_in: z.number().positive().optional(),
  height_in: z.number().positive().optional(),
  slides: z.array(slideSchema).optional(),
  html: z.string().optional(),
  from: z.string().optional(),
  entry: z.string().optional(),
  files: z.array(fileSchema).optional(),
  assets: z.array(assetSchema).optional(),
  svg: z.string().optional(),
  source: sourceSchema.optional(),
  clips: z.array(clipSchema).optional(),
  width: z.number().positive().optional(),
  height: z.number().positive().optional(),
  fit: z.enum(["contain", "cover", "stretch"]).optional(),
  pad_color: z.string().optional(),
  /** Keep the sound the clips have, or remove it. */
  audio: z.enum(["keep", "mute"]).optional(),
  /** Frames a second of a video. */
  fps: z.number().positive().optional(),
  overlays: z.array(overlaySchema).optional(),
  color: colorSchema.optional(),
  /** Encoder settings, used instead of the platform's when given. */
  quality: z.number().min(1).max(100).optional(),
  video_bitrate_kbps: z.number().positive().optional(),
  audio_bitrate_kbps: z.number().positive().optional(),
  sample_rate: z.number().positive().optional(),
  channels: z.number().int().min(1).max(8).optional(),
  print: printSchema.optional(),
  speech: z.array(speechSchema).optional(),
  /** Gain on the speech in dB when music is mixed under it. */
  speech_level_db: z.number().optional(),
  music: musicSchema.optional(),
  places: z.array(z.string().min(1)).optional(),
});
export type CompositionDeliverable = z.infer<typeof deliverableSchema>;

export const compositionSchema = z.object({
  deliverables: z.array(deliverableSchema).min(1),
});
export type Composition = z.infer<typeof compositionSchema>;

const KIND_ALIASES: Record<string, CompositionDeliverable["kind"]> = {
  pptx: "pptx",
  powerpoint: "pptx",
  deck: "pptx",
  slides: "pptx",
  pdf: "pdf",
  docx: "docx",
  word: "docx",
  worddoc: "docx",
  html: "html",
  webpage: "html",
  website: "html",
  svg: "svg",
  image: "image",
  png: "image",
  jpg: "image",
  jpeg: "image",
  video: "video",
  mp4: "video",
  audio: "audio",
  wav: "audio",
  mp3: "audio",
};

export function parseComposition(
  text: string,
  opts?: {
    /** When set, every {{inline:name}} must name one of these files. */
    filesByName?: Map<string, string>;
  },
): Composition {
  let raw: unknown;
  try {
    raw = extractJsonObject(text);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Deliverable JSON did not parse: ${message}`);
  }
  return checkComposition(raw, opts);
}

/** The same checks on a composition that is already an object. */
export function checkComposition(raw: unknown, opts?: { filesByName?: Map<string, string> }): Composition {
  const parsed = compositionSchema.safeParse(normalizeComposition(raw));
  if (!parsed.success) {
    const issue = parsed.error.issues
      .slice(0, 6)
      .map((item) => `${item.path.join(".") || "deliverables"}: ${item.message}`)
      .join("; ");
    throw new Error(`Deliverable JSON did not match the file shape: ${issue}`);
  }
  const data = parsed.data;
  assertBuildable(data);
  if (opts?.filesByName) assertInlineFilesExist(data, opts.filesByName);
  return data;
}

/** Every markup string of one deliverable that may carry {{inline:...}}. */
function markupOf(item: CompositionDeliverable): string[] {
  const out: string[] = [];
  if (item.html) out.push(item.html);
  if (item.svg) out.push(item.svg);
  if (item.source?.svg) out.push(item.source.svg);
  for (const file of item.files ?? []) out.push(file.content);
  for (const asset of item.assets ?? []) if (asset.source.svg) out.push(asset.source.svg);
  for (const slide of item.slides ?? []) {
    for (const el of slide.elements) if (el.source?.svg) out.push(el.source.svg);
  }
  return out;
}

export function assertInlineFilesExist(composition: Composition, filesByName: Map<string, string>): void {
  for (const item of composition.deliverables) {
    for (const text of markupOf(item)) {
      for (const name of inlineNames(text)) {
        const abs = lookupInlineFile(filesByName, name);
        if (!abs) {
          throw new Error(`${item.filename}: {{inline:${name}}} does not match an attached filename`);
        }
        // Checked while the brain can still be asked to fix it, not at build time.
        try {
          assertInlinable(abs, name);
        } catch (err) {
          throw new Error(`${item.filename}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }
}

export function assertBuildable(composition: Composition): void {
  const seen = new Set<string>();
  for (const item of composition.deliverables) {
    const name = item.filename.toLowerCase();
    if (seen.has(name)) throw new Error(`Two deliverables use the filename ${item.filename}`);
    seen.add(name);
    if (item.kind === "pptx" && !item.slides?.length) throw new Error(`${item.filename}: a deck needs slides`);
    // The platform chooses no slide size and no position: a deck that leaves them out cannot be built.
    if (item.kind === "pptx" && !(item.width_in && item.height_in)) throw new Error(`${item.filename}: a deck needs "width_in" and "height_in", the slide size in inches`);
    if (item.kind === "pdf" && !item.html?.trim()) throw new Error(`${item.filename}: a PDF needs "html", the complete HTML document that is printed`);
    if (item.kind === "pdf" && !(item.width_in && item.height_in) && !/@page\b[^{]*\{[^}]*\bsize\s*:/i.test(item.html ?? "")) {
      throw new Error(`${item.filename}: a PDF needs a page size: "width_in" and "height_in" on the deliverable, or an @page rule with a size in its HTML`);
    }
    if (item.kind === "pdf" && item.print?.bleed_in !== undefined && !(item.width_in && item.height_in)) {
      throw new Error(`${item.filename}: "bleed_in" needs "width_in" and "height_in", the trim size it is added to`);
    }
    if (item.kind === "pdf" && item.print?.standard === "PDF/X-4" && !item.print.color_space) {
      throw new Error(`${item.filename}: "standard":"PDF/X-4" needs "color_space":"cmyk" or "gray"; the platform writes PDF/X-4 in one of those`);
    }
    if (item.kind === "docx" && !item.html?.trim() && !item.from?.trim()) {
      throw new Error(`${item.filename}: a Word file needs html, or from set to an html file in this reply`);
    }
    if (item.kind === "html" && !item.files?.length) throw new Error(`${item.filename}: HTML needs files`);
    if (item.kind === "svg" && !item.svg?.trim()) throw new Error(`${item.filename}: SVG needs the document`);
    if (item.kind === "image" && !item.source) throw new Error(`${item.filename}: an image needs a source`);
    if (item.kind === "image" && item.source?.kind === "frame") {
      if (!item.source.from?.trim()) throw new Error(`${item.filename}: a frame source needs "from", the video the frame is taken from`);
      if (item.source.at_sec === undefined && item.source.frame === undefined) throw new Error(`${item.filename}: a frame source needs "at_sec" or "frame", to say which frame`);
    }
    if (item.kind === "video" && !item.clips?.length) throw new Error(`${item.filename}: a video needs clips`);
    if (item.kind === "video") {
      for (const [index, clip] of (item.clips ?? []).entries()) {
        if (!clip.prompt?.trim() && !clip.file?.trim()) {
          throw new Error(`${item.filename} clip ${index + 1}: needs a prompt or an attached file`);
        }
      }
    }
    const placedAudio =
      item.source?.kind === "place" || (item.places?.length ?? 0) > 0 || Boolean(item.music?.file?.trim());
    const generatedAudio = (item.speech?.length ?? 0) > 0 || Boolean(item.music?.prompt?.trim());
    if (item.kind === "audio" && !placedAudio && !generatedAudio) {
      throw new Error(`${item.filename}: audio needs speech, music, or a placed file`);
    }
    if (item.kind === "pptx") {
      for (const [index, slide] of (item.slides ?? []).entries()) {
        for (const [at, el] of slide.elements.entries()) {
          const missing = (["x", "y", "w", "h"] as const).filter((key) => el[key] === undefined);
          if (missing.length) throw new Error(`${item.filename} slide ${index + 1}, element ${at + 1} (${el.type}): needs ${missing.map((key) => `"${key}"`).join(", ")}. Every element says where it sits and how large it is`);
          if (el.type === "image" && !el.source) {
            throw new Error(`${item.filename} slide ${index + 1}: an image needs place, generate, or svg`);
          }
          if ((el.type === "video" || el.type === "audio") && !el.source) {
            throw new Error(`${item.filename} slide ${index + 1}: a ${el.type} needs a file or a prompt`);
          }
        }
      }
    }
  }
}

export function normalizeComposition(raw: unknown): unknown {
  const root = raw && typeof raw === "object" ? (raw as { deliverables?: unknown }) : {};
  const list = Array.isArray(root.deliverables) ? root.deliverables : [];
  return {
    deliverables: list.map((item, index) => normalizeDeliverable(item, index)).filter(Boolean),
  };
}

function normalizeDeliverable(raw: unknown, index: number): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const kindRaw = String(row.kind ?? row.type ?? row.deliverable ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
  const kind = KIND_ALIASES[kindRaw];
  if (!kind) throw new Error(`Unknown deliverable kind "${kindRaw || "missing"}"`);
  const filename = String(row.filename ?? row.file ?? row.name ?? "").trim();
  const id = safeId(String(row.id ?? "").trim() || filename.replace(/\.[^.]+$/, "") || `file${index + 1}`);
  const base: Record<string, unknown> = {
    id,
    filename: filename || `${id}.${extensionFor(kind)}`,
    kind,
    font: str(row.font) || str(row.typeface) || str(row.font_family),
    width_in: num(row.width_in),
    height_in: num(row.height_in),
    html: str(row.html),
    from: str(row.from),
    entry: str(row.entry),
    svg: str(row.svg),
    width: num(row.width),
    height: num(row.height),
    fit: fitOf(row.fit),
    pad_color: str(row.pad_color),
    audio: row.audio === "mute" || row.audio === "keep" ? row.audio : undefined,
    places: strings(row.places),
    fps: num(row.fps),
    color: colorOf(row.color),
    quality: num(row.quality),
    video_bitrate_kbps: num(row.video_bitrate_kbps),
    audio_bitrate_kbps: num(row.audio_bitrate_kbps),
    sample_rate: num(row.sample_rate),
    channels: num(row.channels),
  };
  if (row.print && typeof row.print === "object") {
    const print = row.print as Record<string, unknown>;
    const space = String(print.color_space ?? print.colour_space ?? "").trim().toLowerCase();
    const standard = String(print.standard ?? "").trim().toUpperCase().replace(/\s+/g, "");
    base.print = {
      bleed_in: num(print.bleed_in),
      color_space: space === "cmyk" ? "cmyk" : space === "gray" || space === "grey" || space === "grayscale" ? "gray" : space ? space : undefined,
      standard: standard === "PDF/X-4" || standard === "PDFX-4" || standard === "PDFX4" ? "PDF/X-4" : standard ? String(print.standard) : undefined,
      title: str(print.title),
    };
  }
  if (Array.isArray(row.overlays)) {
    base.overlays = row.overlays
      .map((overlay) => {
        if (!overlay || typeof overlay !== "object") return null;
        const o = overlay as Record<string, unknown>;
        return {
          file: str(o.file),
          svg: str(o.svg),
          x: num(o.x),
          y: num(o.y),
          width: num(o.width),
          height: num(o.height),
          start_sec: num(o.start_sec),
          end_sec: num(o.end_sec),
          fade_in_sec: num(o.fade_in_sec),
          fade_out_sec: num(o.fade_out_sec),
          opacity: num(o.opacity),
        };
      })
      .filter(Boolean);
  }
  if (Array.isArray(row.slides)) {
    base.slides = row.slides.map((slide) => normalizeSlide(slide)).filter(Boolean);
  }
  if (Array.isArray(row.files)) {
    base.files = row.files
      .map((file) => {
        if (!file || typeof file !== "object") return null;
        const f = file as Record<string, unknown>;
        const rel = str(f.path);
        if (!rel) return null;
        return { path: rel, content: String(f.content ?? "") };
      })
      .filter(Boolean);
  }
  if (Array.isArray(row.assets)) {
    base.assets = row.assets
      .map((asset, assetIndex) => normalizeAsset(asset, assetIndex))
      .filter(Boolean);
  }
  if (row.source && typeof row.source === "object") base.source = normalizeSource(row.source);
  if (Array.isArray(row.clips)) {
    base.clips = row.clips
      .map((clip) => {
        if (!clip || typeof clip !== "object") return null;
        const c = clip as Record<string, unknown>;
        const prompt = str(c.prompt);
        let file = str(c.file);
        if (!file && c.source && typeof c.source === "object") {
          const src = c.source as Record<string, unknown>;
          if (String(src.kind ?? src.type ?? "").trim().toLowerCase() === "place") file = str(src.file);
        }
        if (!prompt && !file) return null;
        const crop = c.crop && typeof c.crop === "object" ? (c.crop as Record<string, unknown>) : null;
        return {
          prompt,
          file,
          duration_sec: num(c.duration_sec),
          aspect: str(c.aspect),
          resolution: str(c.resolution),
          references: strings(c.references),
          start_sec: num(c.start_sec),
          end_sec: num(c.end_sec),
          crop: crop ? { x: num(crop.x), y: num(crop.y), width: num(crop.width ?? crop.w), height: num(crop.height ?? crop.h) } : undefined,
          fit: fitOf(c.fit),
          pad_color: str(c.pad_color),
          audio: c.audio === "mute" || c.audio === "keep" ? c.audio : undefined,
          volume_db: num(c.volume_db),
          color: colorOf(c.color),
        };
      })
      .filter(Boolean);
  }
  if (Array.isArray(row.speech)) {
    base.speech = row.speech
      .map((cue) => {
        if (!cue || typeof cue !== "object") return null;
        const c = cue as Record<string, unknown>;
        const text = str(c.text);
        if (!text) return null;
        return { text, voice: str(c.voice), format: str(c.format), style: str(c.style) };
      })
      .filter(Boolean);
  }
  if (row.music && typeof row.music === "object") {
    const music = row.music as Record<string, unknown>;
    const prompt = str(music.prompt);
    const file = str(music.file);
    if (prompt || file) {
      base.music = {
        prompt,
        file,
        instrumental: bool(music.instrumental),
        duration_sec: num(music.duration_sec),
        level_db: num(music.level_db),
        until: ["speech", "music", "longest"].includes(String(music.until ?? "").trim().toLowerCase())
          ? (String(music.until).trim().toLowerCase() as "speech" | "music" | "longest")
          : undefined,
        start_sec: num(music.start_sec),
        at_sec: num(music.at_sec),
        fade_in_sec: num(music.fade_in_sec),
        fade_out_sec: num(music.fade_out_sec),
      };
    }
  }
  if (num(row.speech_level_db) !== undefined) base.speech_level_db = num(row.speech_level_db);
  return base;
}

function normalizeSlide(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object") return null;
  const slide = raw as Record<string, unknown>;
  const elements = Array.isArray(slide.elements) ? slide.elements : [];
  return {
    notes: str(slide.notes),
    background: str(slide.background),
    font: str(slide.font) || str(slide.typeface),
    elements: elements.map((el) => normalizeElement(el)).filter(Boolean),
  };
}

function normalizeElement(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object") return null;
  const el = raw as Record<string, unknown>;
  const typeRaw = String(el.type ?? "text").trim().toLowerCase();
  const type = elementType(typeRaw);
  let source = el.source && typeof el.source === "object" ? normalizeSource(el.source) : undefined;
  if (!source && (type === "image" || type === "video" || type === "audio")) {
    const prompt = str(el.image_prompt) || str(el.prompt);
    const file = str(el.file) || str(el.image_file);
    const svg = type === "image" ? str(el.svg) : "";
    if (svg) source = normalizeSource({ kind: "svg", svg });
    else if (file && !prompt) source = normalizeSource({ kind: "place", file });
    else if (prompt) {
      source = normalizeSource({
        kind: "generate",
        prompt,
        references: strings(el.references),
        width: num(el.width),
        height: num(el.height),
        fit: el.fit,
      });
    }
  }
  if (source && (type === "video" || type === "audio") && !source.media) source = { ...source, media: type };
  return {
    type,
    text: str(el.text),
    x: num(el.x),
    y: num(el.y),
    w: num(el.w),
    h: num(el.h),
    size: num(el.size),
    bold: bool(el.bold),
    color: str(el.color),
    font: str(el.font) || str(el.typeface) || str(el.font_family),
    align: el.align === "center" || el.align === "right" || el.align === "left" ? el.align : undefined,
    fill: str(el.fill),
    source,
  };
}

function normalizeAsset(raw: unknown, index: number): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object") return null;
  const asset = raw as Record<string, unknown>;
  const source = asset.source && typeof asset.source === "object" ? normalizeSource(asset.source) : undefined;
  if (!source) return null;
  const id = str(asset.id) || `asset${index + 1}`;
  return {
    id,
    filename: str(asset.filename),
    embed: asset.embed === "data_uri" ? "data_uri" : "path",
    source,
  };
}

function normalizeSource(raw: unknown): MediaSource | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const src = raw as Record<string, unknown>;
  const kindRaw = String(src.kind ?? src.type ?? "generate").trim().toLowerCase();
  const kind = kindRaw === "place" || kindRaw === "file" ? "place" : kindRaw === "svg" ? "svg" : kindRaw === "frame" || kindRaw === "still" ? "frame" : "generate";
  const mediaRaw = String(src.media ?? "").trim().toLowerCase();
  const media = mediaRaw === "video" || mediaRaw === "audio" || mediaRaw === "image" ? mediaRaw : undefined;
  return {
    kind,
    from: str(src.from),
    at_sec: num(src.at_sec),
    frame: num(src.frame),
    resolution: str(src.resolution),
    format: str(src.format),
    file: str(src.file),
    prompt: str(src.prompt),
    references: strings(src.references),
    svg: str(src.svg),
    media,
    width: num(src.width),
    height: num(src.height),
    fit: fitOf(src.fit),
    pad_color: str(src.pad_color),
    duration_sec: num(src.duration_sec),
    aspect: str(src.aspect),
    voice: str(src.voice),
    style: str(src.style),
    instrumental: bool(src.instrumental),
    background: backgroundOf(src.background),
  };
}

function colorOf(value: unknown): ColorAdjust | undefined {
  if (!value || typeof value !== "object") return undefined;
  const c = value as Record<string, unknown>;
  const out = { temperature_k: num(c.temperature_k ?? c.temperature), brightness: num(c.brightness), contrast: num(c.contrast), saturation: num(c.saturation), gamma: num(c.gamma) };
  return Object.values(out).some((item) => item !== undefined) ? out : undefined;
}

function backgroundOf(value: unknown): "transparent" | "opaque" | undefined {
  const text = String(value ?? "").trim().toLowerCase();
  if (text === "transparent" || text === "none" || text === "alpha") return "transparent";
  if (text === "opaque" || text === "solid") return "opaque";
  return undefined;
}

function elementType(typeRaw: string): "text" | "shape" | "image" | "video" | "audio" {
  if (typeRaw === "shape") return "shape";
  if (typeRaw === "image" || typeRaw === "image_slot" || typeRaw === "picture") return "image";
  if (typeRaw === "video" || typeRaw === "movie" || typeRaw === "clip") return "video";
  if (typeRaw === "audio" || typeRaw === "sound") return "audio";
  return "text";
}

export function extensionFor(kind: CompositionDeliverable["kind"]): string {
  if (kind === "pptx") return "pptx";
  if (kind === "pdf") return "pdf";
  if (kind === "docx") return "docx";
  if (kind === "svg") return "svg";
  if (kind === "video") return "mp4";
  if (kind === "audio") return "wav";
  if (kind === "image") return "png";
  return "html";
}

export function safeRel(rel: string): string {
  const norm = rel.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!norm || norm.split("/").includes("..")) throw new Error(`Unsafe path: ${rel}`);
  return norm;
}

export function safeId(raw: string): string {
  const id = raw.replace(/[^\w.-]+/g, "_").replace(/^_+/, "").slice(0, 60);
  return id || "file";
}

export function stripExt(filename: string): string {
  const base = path.basename(filename);
  const ext = path.extname(base);
  return ext ? base.slice(0, -ext.length) : base;
}

function str(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function num(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function bool(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  return undefined;
}

function strings(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  if (typeof value === "string" && value.trim()) return [value.trim()];
  return [];
}

function fitOf(value: unknown): "contain" | "cover" | "stretch" | undefined {
  const fit = String(value ?? "").trim().toLowerCase();
  if (fit === "contain" || fit === "cover" || fit === "stretch") return fit;
  return undefined;
}
