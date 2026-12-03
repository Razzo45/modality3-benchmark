/**
 * A video as pictures a model without video input can look at:
 *
 * - frames taken at even steps from the first to the last, laid out on sheets, each
 *   marked with its time and its frame number;
 * - the first frame and the last frame at full view size;
 * - the places where the picture changes abruptly from one frame to the next (the cuts),
 *   measured, and for each shot between them its first and its last frame.
 *
 * Frames are cut by the ffmpeg that arrives with npm install and the marks are drawn in
 * a font that arrives with pdf.js, so every machine makes the same sheets.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ffmpeg, probe, runText } from "@/media/ffmpeg";
import { packageDir } from "@/setup/packages";
import { mapLimit } from "@/util";

export interface SheetFrame {
  /** Seconds from the start of the video. */
  time: number;
  /** The frame's number, counted from 0. */
  frame: number;
  /** For a shot sheet: which shot, and whether this is its first or its last frame. */
  shot?: number;
  edge?: "first" | "last";
}

export interface FrameSheet {
  mime: "image/jpeg";
  bytes: Uint8Array;
  /** The frames on this sheet, in reading order. */
  frames: SheetFrame[];
}

export interface Shot {
  index: number;
  firstFrame: number;
  lastFrame: number;
  startSec: number;
  endSec: number;
}

export interface VideoSheets {
  sheets: FrameSheet[];
  durationSec: number;
  fps: number;
  /** Frames in the whole video. */
  totalFrames: number;
  /** Frames shown on the sheets. */
  frameCount: number;
  /** Seconds between neighbouring frames on the sheets. */
  stepSec: number;
  /** The frame as it is shown, in pixels. */
  width: number;
  height: number;
  first: Uint8Array | null;
  last: Uint8Array | null;
  /** Null when the shot changes could not be measured. */
  shots: Shot[] | null;
  /** Shots whose first and last frames are on the shot sheets; the rest are listed in words only. */
  shotsShown: number;
  shotSheets: FrameSheet[];
}

const SHEET_WIDTH = 1536;
const SHEET_MAX_HEIGHT = 1536;
const GAP = 6;
const LABEL_HEIGHT = 30;
/** A frame every quarter of a second, as far as the sheets allowed hold. */
export const FRAME_STEP_SEC = 0.25;
/** Sheets of evenly spaced frames one video is shown on. A limit on the view, not on the video. */
export const MAX_FRAME_SHEETS = 4;
/** Shots whose first and last frame are shown. A limit on the view, not on the video. */
export const MAX_SHOTS_SHOWN = 30;
/** How much of the picture must change between two frames for a cut to be measured there (ffmpeg's scene score). */
export const SCENE_THRESHOLD = 0.3;

/** How many frames fit a sheet, for a frame of this shape: the fewest columns that give at least nine frames. */
export function sheetLayout(width: number, height: number): { columns: number; rows: number; cellWidth: number; cellHeight: number } {
  let chosen = { columns: 6, rows: 1, cellWidth: 0, cellHeight: 0 };
  for (let columns = 3; columns <= 6; columns += 1) {
    const cellWidth = Math.floor((SHEET_WIDTH - GAP * (columns + 1)) / columns);
    const cellHeight = Math.max(2, Math.round((cellWidth * height) / width / 2) * 2);
    const rows = Math.max(1, Math.floor((SHEET_MAX_HEIGHT - GAP) / (cellHeight + LABEL_HEIGHT + GAP)));
    chosen = { columns, rows, cellWidth, cellHeight };
    if (rows >= 2 && columns * rows >= 9) break;
  }
  return chosen;
}

/** How many frames a video of this length is shown in. */
export function framesFor(durationSec: number, maxSheets: number, perSheet = 9): number {
  const wanted = Math.max(1, Math.ceil(durationSec / FRAME_STEP_SEC) + 1);
  return Math.min(wanted, Math.max(1, maxSheets) * perSheet);
}

/** Minutes:seconds, to a hundredth of a second. */
export function clock(seconds: number): string {
  const whole = Math.floor(seconds / 60);
  const rest = seconds - whole * 60;
  return `${whole}:${rest < 10 ? "0" : ""}${rest.toFixed(2)}`;
}

let fontReady = false;

async function canvasKit() {
  const kit = await import("@napi-rs/canvas");
  if (!fontReady) {
    const font = path.join(packageDir("pdfjs-dist"), "standard_fonts", "LiberationSans-Bold.ttf");
    if (!fs.existsSync(font)) throw new Error(`The font for frame times is missing (expected at ${font}). Run "npm install" in the project folder.`);
    kit.GlobalFonts.registerFromPath(font, "BenchLabel");
    fontReady = true;
  }
  return kit;
}

interface Source {
  file: string;
  fps: number;
  totalFrames: number;
  durationSec: number;
  width: number;
  height: number;
}

async function readSource(file: string): Promise<Source | null> {
  const info = await probe(file);
  const stream = info?.streams?.find((row) => row.codec_type === "video" && row.width && row.height);
  const durationSec = Number(info?.format?.duration ?? stream?.duration ?? NaN);
  if (!stream || !Number.isFinite(durationSec) || durationSec <= 0) return null;
  const [num, den] = (stream.avg_frame_rate && stream.avg_frame_rate !== "0/0" ? stream.avg_frame_rate : stream.r_frame_rate || "25/1").split("/").map(Number);
  const fps = num && den ? num / den : 25;
  const counted = Number(stream.nb_frames);
  const totalFrames = Number.isFinite(counted) && counted > 0 ? counted : Math.max(1, Math.round(durationSec * fps));
  // A clip recorded turned on its side is shown upright, so its frame is the turned one.
  const turned = Math.abs(Number(stream.side_data_list?.find((row) => row.rotation !== undefined)?.rotation ?? stream.tags?.rotate ?? 0)) % 180 === 90;
  return { file, fps, totalFrames, durationSec, width: turned ? stream.height! : stream.width!, height: turned ? stream.width! : stream.height! };
}

/**
 * One frame, by its number, as a JPEG file scaled to the size given. The frame before is
 * tried when the one asked for cannot be read (the last frames of some files cannot).
 */
async function grab(source: Source, frame: number, out: string, width: number, height: number): Promise<number | null> {
  for (const index of [frame, frame - 1, frame - 2].filter((value) => value >= 0)) {
    // A quarter of a frame early, so the frame asked for is the first one read.
    const at = Math.max(0, (index - 0.25) / source.fps);
    try {
      fs.rmSync(out, { force: true });
      await ffmpeg([...(at > 0 ? ["-ss", at.toFixed(4)] : []), "-i", source.file, "-frames:v", "1", "-vf", `scale=${width}:${height}:flags=lanczos`, "-q:v", "2", out], 90_000);
      if (fs.existsSync(out) && fs.statSync(out).size > 0) return index;
    } catch {
      // The frame before is tried.
    }
  }
  return null;
}

async function drawSheets(cells: (SheetFrame & { file: string; label: string })[], layout: ReturnType<typeof sheetLayout>): Promise<FrameSheet[]> {
  const { createCanvas, loadImage } = await canvasKit();
  const { columns, rows, cellWidth, cellHeight } = layout;
  const perSheet = columns * rows;
  const sheets: FrameSheet[] = [];
  for (let at = 0; at < cells.length; at += perSheet) {
    const batch = cells.slice(at, at + perSheet);
    const canvas = createCanvas(SHEET_WIDTH, GAP + Math.ceil(batch.length / columns) * (cellHeight + LABEL_HEIGHT + GAP));
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#141414";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.font = `${columns >= 5 ? 17 : 20}px BenchLabel`;
    ctx.textBaseline = "middle";
    for (const [i, cell] of batch.entries()) {
      const x = GAP + (i % columns) * (cellWidth + GAP);
      const y = GAP + Math.floor(i / columns) * (cellHeight + LABEL_HEIGHT + GAP);
      ctx.drawImage(await loadImage(fs.readFileSync(cell.file)), x, y + LABEL_HEIGHT, cellWidth, cellHeight);
      ctx.fillStyle = "#ffffff";
      ctx.fillText(cell.label, x + 4, y + LABEL_HEIGHT / 2);
    }
    sheets.push({
      mime: "image/jpeg",
      bytes: new Uint8Array(canvas.toBuffer("image/jpeg", 84)),
      frames: batch.map(({ time, frame, shot, edge }) => ({ time, frame, ...(shot !== undefined ? { shot, edge } : {}) })),
    });
  }
  return sheets;
}

/**
 * The frames at which the picture changes abruptly, measured by ffmpeg's scene score on
 * a small copy of every frame. Null when the measurement could not be made.
 */
export async function shotChanges(file: string, fps: number, durationSec: number): Promise<number[] | null> {
  const timeoutMs = Math.min(30 * 60_000, Math.max(120_000, Math.ceil(durationSec * 6) * 1000));
  const log = await runText("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-an", "-vf", `scale=320:-2,select='gt(scene,${SCENE_THRESHOLD})',showinfo`, "-f", "null", "-"], "stderr", timeoutMs);
  if (log === null) return null;
  if (!/frame=|video:|Output #0/.test(log)) return null;
  const frames = new Set<number>();
  for (const match of log.matchAll(/Parsed_showinfo[^\n]*\bpts_time:\s*([\d.]+)/g)) {
    const frame = Math.round(Number(match[1]) * fps);
    if (frame > 0) frames.add(frame);
  }
  return [...frames].sort((a, b) => a - b);
}

/** Null when the file has no video stream ffprobe can read. */
export type VideoDetail = "sheets" | "shots" | "full";

/**
 * `detail` says how much is made besides the frame sheets: "shots" measures the cuts and
 * shows the first and last frame of each shot, "full" also gives the video's own first
 * and last frame at full view size.
 */
export async function videoSheets(file: string, opts: { maxSheets?: number; detail?: VideoDetail; viewSide?: number } = {}): Promise<VideoSheets | null> {
  const source = await readSource(file);
  if (!source) return null;
  const detail = opts.detail ?? "full";
  const layout = sheetLayout(source.width, source.height);
  const lastFrame = source.totalFrames - 1;
  const count = Math.max(1, Math.min(framesFor(source.durationSec, opts.maxSheets ?? MAX_FRAME_SHEETS, layout.columns * layout.rows), source.totalFrames));
  const picks = [...new Set(Array.from({ length: count }, (_, i) => (count > 1 ? Math.round((i * lastFrame) / (count - 1)) : 0)))];

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-frames-"));
  try {
    const label = (frame: number) => `${clock(frame / source.fps)}  f${frame}`;
    const cut = async (frame: number, name: string) => {
      const out = path.join(dir, name);
      const got = await grab(source, frame, out, layout.cellWidth, layout.cellHeight);
      return got === null ? null : { file: out, frame: got, time: Math.round((got / source.fps) * 1000) / 1000 };
    };
    const frames = (await mapLimit(picks, 3, (frame, i) => cut(frame, `f${i}.jpg`))).filter((frame): frame is NonNullable<typeof frame> => frame !== null);
    if (!frames.length) return null;
    const sheets = await drawSheets(frames.map((frame) => ({ ...frame, label: label(frame.frame) })), layout);
    const stepSec = frames.length > 1 ? (frames[frames.length - 1]!.time - frames[0]!.time) / (frames.length - 1) : 0;
    const base = { sheets, durationSec: source.durationSec, fps: source.fps, totalFrames: source.totalFrames, frameCount: frames.length, stepSec, width: source.width, height: source.height };
    if (detail === "sheets") return { ...base, first: null, last: null, shots: null, shotsShown: 0, shotSheets: [] };

    // The first and the last frame at the size a picture is shown at, never enlarged.
    const side = opts.viewSide ?? 1568;
    const scale = Math.min(1, side / Math.max(source.width, source.height));
    const fullWidth = Math.max(2, Math.round((source.width * scale) / 2) * 2);
    const fullHeight = Math.max(2, Math.round((source.height * scale) / 2) * 2);
    const full = async (frame: number, name: string) => {
      const out = path.join(dir, name);
      return (await grab(source, frame, out, fullWidth, fullHeight)) === null ? null : new Uint8Array(fs.readFileSync(out));
    };
    const [first, last, changes] = await Promise.all([
      detail === "full" ? full(0, "first.jpg") : null,
      detail === "full" ? full(lastFrame, "last.jpg") : null,
      shotChanges(file, source.fps, source.durationSec),
    ]);

    let shots: Shot[] | null = null;
    let shotSheets: FrameSheet[] = [];
    let shotsShown = 0;
    if (changes) {
      const starts = [0, ...changes.filter((frame) => frame <= lastFrame)];
      shots = starts.map((firstFrame, index) => {
        const end = index + 1 < starts.length ? starts[index + 1]! - 1 : lastFrame;
        return { index: index + 1, firstFrame, lastFrame: end, startSec: Math.round((firstFrame / source.fps) * 1000) / 1000, endSec: Math.round(((end + 1) / source.fps) * 1000) / 1000 };
      });
      // One shot needs no shot sheet: its first and last frames are the video's.
      if (shots.length > 1) {
        const shown = shots.slice(0, MAX_SHOTS_SHOWN);
        shotsShown = shown.length;
        const edges = shown.flatMap((shot) => [
          { shot: shot.index, edge: "first" as const, frame: shot.firstFrame },
          ...(shot.lastFrame > shot.firstFrame ? [{ shot: shot.index, edge: "last" as const, frame: shot.lastFrame }] : []),
        ]);
        const cells = (
          await mapLimit(edges, 3, async (edge, i) => {
            const got = await cut(edge.frame, `s${i}.jpg`);
            return got ? { ...got, shot: edge.shot, edge: edge.edge, label: `shot ${edge.shot} ${edge.edge}  ${label(got.frame)}` } : null;
          })
        ).filter((cell): cell is NonNullable<typeof cell> => cell !== null);
        shotSheets = await drawSheets(cells, layout);
      }
    }
    return { ...base, first, last, shots, shotsShown, shotSheets };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** One frame of a video as a JPEG, or null when ffmpeg cannot cut it. */
export async function videoFrame(file: string, timeSec: number, width: number): Promise<Uint8Array | null> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-frame-"));
  const out = path.join(dir, "frame.jpg");
  try {
    await ffmpeg(["-ss", Math.max(0, timeSec).toFixed(3), "-i", file, "-frames:v", "1", "-vf", `scale=${width}:-2`, "-q:v", "3", out], 60_000);
    return fs.existsSync(out) ? new Uint8Array(fs.readFileSync(out)) : null;
  } catch {
    return null;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
