/**
 * Does a delivered file open as what its name says it is?
 *
 * This is the one thing the platform checks about a deliverable other than a page before a turn
 * ends, and it is a fact about the file, not a view on its quality: a .png whose bytes are a
 * video, a deck that is not a readable .pptx, a video no player can read. A page is checked
 * elsewhere, by opening it in the browser.
 *
 * Each check reads the file the way the program that would open it does. A kind this file does
 * not know is not checked, and a check that cannot be made on this machine is skipped, never failed.
 */
import fs from "node:fs";
import path from "node:path";
import JSZip from "jszip";
import sharp from "sharp";
import { ffprobeVersion, probe } from "@/media/ffmpeg";

let ffprobeRuns: Promise<boolean> | null = null;
/** True when ffprobe starts on this machine. Asked once. */
export function canProbe(): Promise<boolean> {
  ffprobeRuns ??= ffprobeVersion().then(
    () => true,
    () => false,
  );
  return ffprobeRuns;
}

/** What a file's first bytes say it is, in words, or null when they say nothing this knows. */
export function bytesAre(head: Buffer): string | null {
  const ascii = (from: number, to: number) => head.toString("latin1", from, to);
  if (head.length >= 8 && head.readUInt32BE(0) === 0x89504e47) return "a PNG picture";
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "a JPEG picture";
  if (ascii(0, 4) === "GIF8") return "a GIF picture";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "a WebP picture";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE") return "a WAV sound file";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "AVI ") return "an AVI video";
  if (ascii(0, 5) === "%PDF-") return "a PDF";
  if (ascii(4, 8) === "ftyp") return /^(M4A|M4B)/.test(ascii(8, 12)) ? "an M4A sound file" : ascii(8, 10) === "qt" ? "a QuickTime video" : "an MP4 video";
  if (head.length >= 4 && head.readUInt32BE(0) === 0x1a45dfa3) return "a WebM or Matroska video";
  if (ascii(0, 3) === "ID3" || (head.length >= 2 && head[0] === 0xff && (head[1]! & 0xe0) === 0xe0)) return "an MP3 sound file";
  if (ascii(0, 4) === "OggS") return "an Ogg sound file";
  if (ascii(0, 4) === "fLaC") return "a FLAC sound file";
  if (ascii(0, 2) === "PK") return "a zip archive (which is also what an office file is)";
  const text = head.toString("utf8", 0, Math.min(head.length, 600)).replace(/^\uFEFF/, "").trimStart().toLowerCase();
  if (text.startsWith("<!doctype html") || text.startsWith("<html")) return "an HTML page";
  if (text.startsWith("<svg") || (text.startsWith("<?xml") && text.includes("<svg"))) return "an SVG drawing";
  return null;
}

const PICTURES: Record<string, string> = { png: "png", jpg: "jpeg", jpeg: "jpeg", webp: "webp", gif: "gif", tif: "tiff", tiff: "tiff" };
const OFFICE: Record<string, string> = { pptx: "ppt/presentation.xml", docx: "word/document.xml", xlsx: "xl/workbook.xml" };
const VIDEO = new Set(["mp4", "m4v", "mov", "webm", "mkv", "avi"]);
const SOUND = new Set(["mp3", "wav", "m4a", "aac", "ogg", "opus", "flac"]);

/** Null when the file opens as what its name says. Otherwise one sentence saying what is wrong, as a fact. */
export async function opensAs(absPath: string, filename: string): Promise<string | null> {
  const ext = path.extname(filename).slice(1).toLowerCase();
  const size = fs.statSync(absPath).size;
  if (size === 0) return `${filename} is empty: it holds 0 bytes.`;
  const fd = fs.openSync(absPath, "r");
  const head = Buffer.alloc(Math.min(size, 4096));
  fs.readSync(fd, head, 0, head.length, 0);
  fs.closeSync(fd);
  const actually = bytesAre(head);
  const named = (what: string) => `${filename} is named as ${what}, but ${actually ? `its bytes are ${actually}` : "its bytes are not that"}. A program that opens it by its name will not be able to read it.`;

  if (PICTURES[ext]) {
    let format: string | undefined;
    try {
      format = (await sharp(absPath, { limitInputPixels: false }).metadata()).format;
    } catch {
      return actually && !actually.includes("picture") ? named(`a ${ext.toUpperCase()} picture`) : `${filename} cannot be read as a picture: the file is damaged or cut short.`;
    }
    if (format !== PICTURES[ext]) return named(`a ${ext.toUpperCase()} picture`);
    return null;
  }
  if (ext === "svg") {
    const text = fs.readFileSync(absPath, "utf8");
    if (!/<svg[\s>]/i.test(text)) return named("an SVG drawing");
    try {
      await sharp(Buffer.from(text)).metadata();
    } catch (error) {
      return `${filename} is not a well-formed SVG: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`;
    }
    return null;
  }
  if (ext === "pdf") {
    if (head.toString("latin1", 0, 5) !== "%PDF-") return named("a PDF");
    const end = fs.readFileSync(absPath).subarray(-2048).toString("latin1");
    return end.includes("%%EOF") ? null : `${filename} starts as a PDF but has no end marker: the file is cut short.`;
  }
  if (OFFICE[ext] || ext === "zip") {
    let zip: JSZip;
    try {
      zip = await JSZip.loadAsync(fs.readFileSync(absPath));
    } catch {
      return OFFICE[ext] ? named(`a .${ext} office file`) : `${filename} cannot be opened as a zip archive.`;
    }
    if (OFFICE[ext] && (!zip.file("[Content_Types].xml") || !zip.file(OFFICE[ext]!))) return `${filename} is a zip archive but not a .${ext} file: it has no ${OFFICE[ext]}.`;
    return null;
  }
  if (VIDEO.has(ext) || SOUND.has(ext)) {
    // Where ffprobe does not run on this machine the check cannot be made, and that is not the file's fault.
    if (!(await canProbe())) return null;
    const found = await probe(absPath);
    const kinds = new Set((found?.streams ?? []).map((stream) => stream.codec_type));
    const still = actually?.includes("picture");
    if (VIDEO.has(ext)) return kinds.has("video") && !still ? null : named(`a .${ext} video`).replace("its bytes are not that", "no video could be read from it");
    return kinds.has("audio") ? null : named(`a .${ext} sound file`).replace("its bytes are not that", "no sound could be read from it");
  }
  if (ext === "json") {
    try {
      JSON.parse(fs.readFileSync(absPath, "utf8"));
      return null;
    } catch (error) {
      return `${filename} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  return null;
}
