import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  aniFrames, deckFile, filmFile, forbiddenKey, gridFile, pdfPage, photoBlend, photoCurves, photoExport, photoType, vectorFile, wordFile,
} from "./craft.mjs";
import { fontStyle, locateFont } from "./fonts.mjs";

const require = createRequire("C:\\Benchmark\\package.json");
const sharp = require("sharp");

const FILE_VALUES = ["filename", "width", "height"];
const TOOL_VALUES = {
  svg: ["svg", "x", "y", "width", "height"],
  place: ["file", "x", "y", "width", "height"],
  generate: ["prompt", "aspect", "x", "y", "width", "height"],
  frame: ["from", "x", "y", "width", "height"],
  type: ["text", "font", "style", "size", "color", "align", "orientation", "antialias", "resolution", "x", "y", "width", "height"],
  curves: ["points", "pencil", "smooth"],
  blend: ["file", "mode", "opacity", "fit", "smart_object", "scale", "interpolation", "x", "y", "width", "height"],
  page: ["file", "page", "dpi", "x", "y", "width", "height"],
  export: ["format", "metadata"],
};

function isSet(value) {
  if (value === undefined || value === null) return false;
  if (typeof value === "string" && value.trim() === "") return false;
  return true;
}

function asNumber(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function missingKeys(source, keys) {
  return keys.filter((key) => !isSet(source?.[key]));
}

function safeName(name, fallback) {
  const base = path.basename(String(name || "")).replace(/[<>:"|?*]/g, "_").trim();
  return base || fallback;
}

function findInput(inputsDir, name) {
  if (!isSet(name) || !inputsDir) return "";
  const want = path.basename(String(name)).toLowerCase();
  const files = fs.readdirSync(inputsDir).filter((entry) => fs.statSync(path.join(inputsDir, entry)).isFile());
  const match = files.find((entry) => entry.toLowerCase() === want);
  return match ? path.join(inputsDir, match) : "";
}

function keepPiece(dir, index, piece) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${index}.json`);
  fs.writeFileSync(file, `${JSON.stringify(piece, null, 2)}\n`);
  return file;
}

async function rasterSvg(markup, width, height) {
  return sharp(Buffer.from(String(markup))).resize(Math.round(width), Math.round(height), { fit: "fill" }).png().toBuffer();
}

async function rasterFile(file, width, height) {
  return sharp(file).resize(Math.round(width), Math.round(height), { fit: "fill" }).png().toBuffer();
}

function ffmpegBin() {
  try {
    const bin = require("ffmpeg-static");
    return typeof bin === "string" ? bin : "";
  } catch {
    return "";
  }
}

function frameStill(source, piece, dest) {
  const bin = ffmpegBin();
  if (!bin) return "ffmpeg is not available, so the frame was not taken";
  const args = ["-y"];
  if (isSet(piece.at_sec)) args.push("-ss", String(piece.at_sec));
  args.push("-i", source);
  if (!isSet(piece.at_sec) && isSet(piece.frame)) args.push("-vf", `select=eq(n\\,${Math.trunc(asNumber(piece.frame) ?? 0)})`);
  args.push("-frames:v", "1", dest);
  const ran = spawnSync(bin, args, { windowsHide: true, timeout: 60_000 });
  if (ran.status !== 0 || !fs.existsSync(dest)) return "the frame was not taken";
  return "";
}

async function generatePicture(piece, dest, key, redact) {
  const body = { model: "microsoft/mai-image-2.7", prompt: piece.prompt };
  if (isSet(piece.aspect)) body.aspect_ratio = piece.aspect;
  const response = await fetch("https://openrouter.ai/api/v1/images", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(180_000),
  });
  const raw = await response.text();
  if (!response.ok) throw new Error(redact(raw).slice(0, 400));
  const reply = JSON.parse(raw);
  const first = reply?.data?.[0];
  let bytes = null;
  if (first?.b64_json) bytes = Buffer.from(first.b64_json, "base64");
  else if (first?.url) {
    const fetched = await fetch(first.url, { signal: AbortSignal.timeout(180_000) });
    if (!fetched.ok) throw new Error(`picture download failed: HTTP ${fetched.status}`);
    bytes = Buffer.from(await fetched.arrayBuffer());
  }
  if (!bytes) throw new Error("the picture generator answered without a picture");
  fs.writeFileSync(dest, bytes);
  const cost = reply?.usage?.cost;
  return typeof cost === "number" ? cost : 0;
}

function gapLine(fileLabel, what, missing, beside) {
  const setting = missing.length ? ` Setting ${missing.join(" and ")} would place it.` : "";
  return `${fileLabel}: ${what}.${setting} The piece is beside the file at ${beside}.`.replace("  ", " ");
}

const NUMBER_FIELDS = new Set(["size", "x", "y", "width", "height", "resolution", "opacity", "scale", "dpi", "page", "smooth", "stroke_width", "frame", "radius", "line_width", "in", "out", "duration", "at", "quality"]);

function badNumbers(piece, keys) {
  return keys.filter((key) => NUMBER_FIELDS.has(key) && isSet(piece[key]) && asNumber(piece[key]) === null);
}

const BOOL_FIELDS = new Set(["pencil", "fit", "smart_object", "closed", "vertical", "picture", "sound", "insert", "match_sequence", "object", "bold", "italic", "background"]);

function badBools(piece, keys) {
  return keys.filter((key) => BOOL_FIELDS.has(key) && isSet(piece[key]) && typeof piece[key] !== "boolean");
}

function pieceGap(gaps, label, tool, beside, missing, detail) {
  if (missing?.length) gaps.push(gapLine(label, `the ${tool} piece was not drawn`, missing, beside));
  else gaps.push(`${label}: the ${tool} piece was not drawn. ${detail} The piece is beside the file at ${beside}.`);
}

function exportFields(piece, absent) {
  const format = String(piece?.format || "").toLowerCase();
  if (format === "jpg" || format === "jpeg" || format === "webp") {
    if (!isSet(piece.quality)) absent.push("quality");
  }
  if (format === "jpg" || format === "jpeg") {
    if (!isSet(piece.jpeg_format)) absent.push("jpeg_format");
  }
  if (format === "tif" || format === "tiff") {
    if (!isSet(piece.compression)) absent.push("compression");
    if (!isSet(piece.transparency)) absent.push("transparency");
  }
}

async function fitLayer(layer, canvasW, canvasH) {
  const left = Math.round(layer.left || 0);
  const top = Math.round(layer.top || 0);
  const meta = await sharp(layer.input).metadata();
  const layerW = meta.width || 0;
  const layerH = meta.height || 0;
  const x0 = Math.max(0, left);
  const y0 = Math.max(0, top);
  const x1 = Math.min(canvasW, left + layerW);
  const y1 = Math.min(canvasH, top + layerH);
  if (x1 <= x0 || y1 <= y0) return null;
  const cropW = x1 - x0;
  const cropH = y1 - y0;
  if (x0 === left && y0 === top && cropW === layerW && cropH === layerH) return { input: layer.input, left, top };
  const input = await sharp(layer.input).extract({ left: x0 - left, top: y0 - top, width: cropW, height: cropH }).png().toBuffer();
  return { input, left: x0, top: y0 };
}

async function flatten(width, height, layers) {
  const canvasW = Math.round(width);
  const canvasH = Math.round(height);
  const fitted = (await Promise.all(layers.map((layer) => fitLayer(layer, canvasW, canvasH)))).filter(Boolean);
  let image = sharp({
    create: { width: canvasW, height: canvasH, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
  });
  if (fitted.length) image = image.composite(fitted);
  return image.png().toBuffer();
}

async function withFont(pieces, label, besideDir, inputsDir, gaps) {
  const kept = [];
  for (const piece of pieces) {
    if (piece.tool !== "type") {
      kept.push(piece);
      continue;
    }
    try {
      const face = await locateFont(piece.font, fontStyle(piece), inputsDir);
      if (face.family !== piece.font) throw new Error(`font ${piece.font} was not found`);
      kept.push({ ...piece, fontFile: face.file });
    } catch {
      const beside = keepPiece(besideDir, Number(path.basename(piece.beside || "1.json", ".json")), piece);
      gaps.push(`${label}: the type piece was not drawn. font ${piece.font} was not found. The piece is beside the file at ${beside}.`);
    }
  }
  return kept;
}

function keepAll(pieces, besideDir) {
  return pieces.map((piece, pieceIndex) => keepPiece(besideDir, pieceIndex + 1, piece));
}

async function buildKind(kind, file, pieces, label, besideDir, opts, scratch, index) {
  const gaps = [];
  const refused = forbiddenKey(file);
  if (refused) {
    gaps.push(`${label}: the file was not written. ${refused} is not used.`);
    return { gaps, out: "" };
  }
  const out = path.join(opts.deliverable, label);
  try {
    if (kind === "vector") return buildVector(file, pieces, label, besideDir, opts.inputsDir, out);
    if (kind === "video") return await buildVideo(file, pieces, label, besideDir, opts, scratch, out);
    if (kind === "frames") return await buildFrames(file, pieces, label, besideDir, opts.inputsDir, out);
    if (kind === "slides") return await buildSlides(file, pieces, label, besideDir, opts.inputsDir, out);
    if (kind === "document") return await buildDocument(file, pieces, label, besideDir, opts.inputsDir, out);
    if (kind === "sheet") return await buildSheet(file, pieces, label, besideDir, out);
    gaps.push(`${label}: the file was not written. Setting kind would place it.`);
    return { gaps, out: "" };
  } catch (error) {
    const message = opts.redact(error instanceof Error ? error.message : String(error)).slice(0, 300);
    gaps.push(`${label}: the file was not written. ${message}.`);
    if (fs.existsSync(out)) fs.rmSync(out, { recursive: true, force: true });
    return { gaps, out: "" };
  }
}

function readyPieces(pieces, spec, label, besideDir, gaps) {
  const ready = [];
  pieces.forEach((piece, pieceIndex) => {
    if (piece?.omit === true) return;
    const tool = String(piece?.tool || "").toLowerCase();
    const blocked = forbiddenKey(piece);
    const needed = spec[tool];
    const absent = needed ? missingKeys(piece, needed) : ["tool"];
    const bad = needed ? [...badNumbers(piece, needed), ...badBools(piece, needed)] : [];
    if (blocked || !needed || absent.length || bad.length) {
      const beside = keepPiece(besideDir, pieceIndex + 1, piece);
      if (blocked) gaps.push(`${label}: the ${tool || "unnamed"} piece was not drawn. ${blocked} is not used. The piece is beside the file at ${beside}.`);
      else pieceGap(gaps, label, tool || "unnamed", beside, absent, `${bad.join(" and ")} did not place it.`);
      return;
    }
    ready.push({ ...piece, tool, beside: path.join(besideDir, `${pieceIndex + 1}.json`) });
  });
  return ready;
}

async function buildVector(file, pieces, label, besideDir, inputsDir, out) {
  const gaps = [];
  const absent = missingKeys(file, ["filename", "format", "width", "height", "units", "artboards", "name"]);
  const format = String(file?.format || "").toLowerCase();
  if (format && format !== "svg" && format !== "pdf") absent.push("format");
  if (absent.length || asNumber(file?.width) === null || asNumber(file?.height) === null) {
    keepAll(pieces, besideDir);
    gaps.push(gapLine(label, "the file was not written", absent.length ? absent : ["width", "height"], besideDir));
    return { gaps, out: "" };
  }
  const ready = readyPieces(pieces, {
    path: ["d", "closed", "fill", "stroke"],
    type: ["text", "font", "style", "size", "color", "x", "y", "vertical"],
  }, label, besideDir, gaps);
  const drawn = [];
  for (const piece of ready) {
    if (piece.tool === "path" && piece.stroke !== "none") {
      const more = missingKeys(piece, ["stroke_width", "cap", "join", "align"]);
      if (more.length) {
        const beside = keepPiece(besideDir, Number(path.basename(piece.beside, ".json")), piece);
        pieceGap(gaps, label, "path", beside, more);
        continue;
      }
    }
    drawn.push(piece);
  }
  if (!drawn.length || gaps.length) return { gaps, out: "" };
  const typed = await withFont(drawn, label, besideDir, inputsDir, gaps);
  if (!typed.length) return { gaps, out: "" };
  vectorFile({
    name: file.name, width: asNumber(file.width), height: asNumber(file.height),
    units: file.units, artboards: asNumber(file.artboards), format,
  }, typed, out);
  return { gaps, out };
}

async function buildVideo(file, pieces, label, besideDir, opts, scratch, out) {
  const gaps = [];
  const absent = missingKeys(file, ["filename", "name", "width", "height", "frame_rate", "sample_rate", "video_tracks", "audio_tracks", "codec", "sound", "scale", "hardware", "range"]);
  const codec = String(file?.codec || "");
  if (codec === "h264" || codec === "hevc") {
    if (!isSet(file.bitrate_mode)) absent.push("bitrate_mode");
    if (file.bitrate_mode === "crf" && !isSet(file.crf)) absent.push("crf");
    if (file.bitrate_mode && file.bitrate_mode !== "crf" && !isSet(file.bitrate_kbps)) absent.push("bitrate_kbps");
  }
  if ((codec === "prores" || codec === "dnxhr") && !isSet(file.profile)) absent.push("profile");
  if (file.range === "custom") {
    if (!isSet(file.start)) absent.push("start");
    if (!isSet(file.end)) absent.push("end");
  }
  if (absent.length) {
    keepAll(pieces, besideDir);
    gaps.push(gapLine(label, "the file was not written", absent, besideDir));
    return { gaps, out: "" };
  }
  const ready = readyPieces(pieces, {
    clip: ["file", "in", "out", "track", "duration", "at", "picture", "sound", "insert", "match_sequence"],
  }, label, besideDir, gaps);
  if (!ready.length || gaps.length) return { gaps, out: "" };
  const clips = ready.map((piece) => {
    const source = findInput(opts.inputsDir, piece.file);
    if (!source) throw new Error(`file ${piece.file} was not attached`);
    return {
      source, track: piece.track, at: asNumber(piece.at), in: asNumber(piece.in), duration: asNumber(piece.duration),
      picture: piece.picture, sound: piece.sound, insert: piece.insert, match_sequence: piece.match_sequence,
    };
  });
  filmFile({
    name: file.name, width: asNumber(file.width), height: asNumber(file.height), frame_rate: asNumber(file.frame_rate),
    sample_rate: asNumber(file.sample_rate), video_tracks: asNumber(file.video_tracks), audio_tracks: asNumber(file.audio_tracks),
    codec, sound: file.sound, scale: asNumber(file.scale), hardware: file.hardware, range: file.range,
    bitrate_mode: file.bitrate_mode, crf: asNumber(file.crf), bitrate_kbps: asNumber(file.bitrate_kbps),
    profile: file.profile, start: asNumber(file.start), end: asNumber(file.end),
  }, clips, out, scratch);
  return { gaps: [], out };
}

async function buildFrames(file, pieces, label, besideDir, inputsDir, out) {
  const gaps = [];
  const absent = missingKeys(file, ["filename", "width", "height", "frame_rate", "scale", "background", "from", "to"]);
  if (absent.length) {
    keepAll(pieces, besideDir);
    gaps.push(gapLine(label, "the file was not written", absent, besideDir));
    return { gaps, out: "" };
  }
  const ready = readyPieces(pieces, {
    draw: ["frame", "x", "y", "width", "height", "radius", "fill", "stroke", "stroke_width", "object"],
    type: ["frame", "text", "type", "x", "y", "width", "font", "size", "bold", "italic", "color", "align"],
  }, label, besideDir, gaps);
  if (!ready.length || gaps.length) return { gaps, out: "" };
  const typed = await withFont(ready, label, besideDir, inputsDir, gaps);
  if (!typed.length) return { gaps, out: "" };
  aniFrames({
    width: asNumber(file.width), height: asNumber(file.height), frame_rate: asNumber(file.frame_rate),
    scale: asNumber(file.scale), background: file.background, from: asNumber(file.from), to: asNumber(file.to),
  }, typed.map((piece) => ({
    ...piece,
    frame: asNumber(piece.frame), x: asNumber(piece.x), y: asNumber(piece.y),
    width: asNumber(piece.width), height: asNumber(piece.height), radius: asNumber(piece.radius),
    stroke_width: asNumber(piece.stroke_width), size: asNumber(piece.size),
  })), out);
  return { gaps, out };
}

async function buildSlides(file, pieces, label, besideDir, inputsDir, out) {
  const gaps = [];
  const absent = missingKeys(file, ["filename", "width", "height"]);
  if (absent.length || asNumber(file?.width) === null || asNumber(file?.height) === null) {
    keepAll(pieces, besideDir);
    gaps.push(gapLine(label, "the file was not written", absent.length ? absent : ["width", "height"], besideDir));
    return { gaps, out: "" };
  }
  const ready = readyPieces(pieces, {
    draw: ["points", "closed", "fill", "line"],
    type: ["text", "font", "size", "color", "bold", "italic", "x", "y", "width", "height"],
  }, label, besideDir, gaps);
  const drawn = [];
  for (const piece of ready) {
    if (piece.tool === "draw" && piece.line !== "none") {
      const more = missingKeys(piece, ["line_width", "line_dash"]);
      if (more.length) {
        const beside = keepPiece(besideDir, Number(path.basename(piece.beside, ".json")), piece);
        pieceGap(gaps, label, "draw", beside, more);
        continue;
      }
    }
    drawn.push(piece);
  }
  if (!drawn.length || gaps.length) return { gaps, out: "" };
  const typed = await withFont(drawn, label, besideDir, inputsDir, gaps);
  if (!typed.length) return { gaps, out: "" };
  deckFile({ width: asNumber(file.width), height: asNumber(file.height) }, typed.map((piece) => ({
    ...piece, size: asNumber(piece.size), x: asNumber(piece.x), y: asNumber(piece.y),
    width: asNumber(piece.width), height: asNumber(piece.height), line_width: asNumber(piece.line_width),
  })), out);
  return { gaps, out };
}

async function buildDocument(file, pieces, label, besideDir, inputsDir, out) {
  const gaps = [];
  const absent = missingKeys(file, ["filename", "format", "page_width", "page_height", "margin_top", "margin_bottom", "margin_left", "margin_right", "header", "footer", "gutter", "columns", "column_gap"]);
  const format = String(file?.format || "").toLowerCase();
  if (format && !["docx", "pdf", "odt", "rtf", "html", "md", "txt"].includes(format)) absent.push("format");
  if (absent.length) {
    keepAll(pieces, besideDir);
    gaps.push(gapLine(label, "the file was not written", absent, besideDir));
    return { gaps, out: "" };
  }
  const ready = readyPieces(pieces, { type: ["text", "font", "size", "color"] }, label, besideDir, gaps);
  if (!ready.length || gaps.length) return { gaps, out: "" };
  const typed = await withFont(ready, label, besideDir, inputsDir, gaps);
  if (!typed.length) return { gaps, out: "" };
  wordFile({
    page_width: asNumber(file.page_width), page_height: asNumber(file.page_height),
    margin_top: asNumber(file.margin_top), margin_bottom: asNumber(file.margin_bottom),
    margin_left: asNumber(file.margin_left), margin_right: asNumber(file.margin_right),
    header: asNumber(file.header), footer: asNumber(file.footer), gutter: asNumber(file.gutter),
    columns: asNumber(file.columns), column_gap: asNumber(file.column_gap),
  }, typed.map((piece) => ({ ...piece, size: asNumber(piece.size) })), out);
  return { gaps, out };
}

async function buildSheet(file, pieces, label, besideDir, out) {
  const gaps = [];
  const absent = missingKeys(file, ["filename"]);
  if (isSet(file?.filename) && !String(file.filename).toLowerCase().endsWith(".xlsx")) absent.push("filename");
  if (absent.length) {
    keepAll(pieces, besideDir);
    gaps.push(gapLine(label, "the file was not written", absent, besideDir));
    return { gaps, out: "" };
  }
  const ready = readyPieces(pieces, { cell: ["cell", "value"] }, label, besideDir, gaps);
  if (!ready.length || gaps.length) return { gaps, out: "" };
  gridFile(ready, out);
  return { gaps: [], out };
}

export async function buildPlan(plan, opts) {
  const gaps = [];
  const written = [];
  let generatorCostUsd = 0;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "modality3-"));
  try {
  const files = Array.isArray(plan?.files) ? plan.files : null;
  if (!files) {
    gaps.push("The plan named no files. No file was written.");
    return { gaps, written, generatorCostUsd };
  }
  fs.mkdirSync(opts.deliverable, { recursive: true });
  let index = 0;
  for (const file of files) {
    index += 1;
    const label = isSet(file?.filename) ? safeName(file.filename, `file-${index}`) : `file-${index}`;
    const besideDir = path.join(opts.deliverable, `${label}.pieces`);
    const fileMissing = missingKeys(file, FILE_VALUES);
    const width = asNumber(file?.width);
    const height = asNumber(file?.height);
    const sizeOk = width !== null && height !== null && width > 0 && height > 0;
    const pieces = Array.isArray(file?.pieces) ? file.pieces : [];
    const kind = isSet(file?.kind) ? String(file.kind).toLowerCase() : "image";
    if (kind !== "image") {
      const built = await buildKind(kind, file, pieces, label, besideDir, opts, scratch, index);
      gaps.push(...built.gaps);
      if (built.out) written.push(built.out);
      continue;
    }
    if (fileMissing.length || !sizeOk) {
      pieces.forEach((piece, pieceIndex) => {
        if (piece?.omit === true) return;
        const beside = keepPiece(besideDir, pieceIndex + 1, piece);
        gaps.push(gapLine(label, "the file was not written", fileMissing.length ? fileMissing : ["width", "height"], beside));
      });
      if (!pieces.length) gaps.push(`${label}: the file was not written. Setting ${fileMissing.join(" and ") || "width and height"} would place it.`);
      continue;
    }
    const layers = [];
    let exportPiece = null;
    let exportBlocked = false;
    for (let pieceIndex = 0; pieceIndex < pieces.length; pieceIndex += 1) {
      const piece = pieces[pieceIndex] ?? {};
      if (piece.omit === true) continue;
      const tool = String(piece.tool || "").toLowerCase();
      const needed = TOOL_VALUES[tool];
      if (!needed) {
        const beside = keepPiece(besideDir, pieceIndex + 1, piece);
        gaps.push(gapLine(label, `the ${tool || "unnamed"} piece was not drawn`, ["tool"], beside));
        continue;
      }
      const absent = missingKeys(piece, needed);
      if (tool === "frame" && !isSet(piece.at_sec) && !isSet(piece.frame)) absent.push("at_sec or frame");
      if (tool === "export") exportFields(piece, absent);
      const numbers = ["x", "y", "width", "height", "size", "resolution", "opacity", "scale", "dpi", "page", "smooth"].filter((key) => isSet(piece[key]) && asNumber(piece[key]) === null);
      const size = ["width", "height", "size", "resolution", "dpi"].filter((key) => asNumber(piece[key]) !== null && asNumber(piece[key]) <= 0);
      const bools = badBools(piece, ["pencil", "fit", "smart_object"]);
      if (absent.length || numbers.length || size.length || bools.length) {
        const beside = keepPiece(besideDir, pieceIndex + 1, piece);
        const why = absent.length ? absent : [...numbers, ...size, ...bools];
        gaps.push(gapLine(label, `the ${tool} piece was not drawn`, absent.length ? why : [], beside));
        if (!absent.length) gaps[gaps.length - 1] = `${label}: the ${tool} piece was not drawn. ${why.join(" and ")} did not place it. The piece is beside the file at ${beside}.`;
        if (tool === "export" && String(piece.format || "").toLowerCase() !== "png") exportBlocked = true;
        continue;
      }
      const blocked = forbiddenKey(piece);
      if (blocked) {
        const beside = keepPiece(besideDir, pieceIndex + 1, piece);
        gaps.push(`${label}: the ${tool} piece was not drawn. ${blocked} is not used. The piece is beside the file at ${beside}.`);
        if (tool === "export") exportBlocked = true;
        continue;
      }
      const box = { x: asNumber(piece.x), y: asNumber(piece.y), width: asNumber(piece.width), height: asNumber(piece.height) };
      try {
        let layer = null;
        if (tool === "svg") layer = await rasterSvg(piece.svg, box.width, box.height);
        else if (tool === "place") {
          const source = findInput(opts.inputsDir, piece.file);
          if (!source) throw new Error(`file ${piece.file} was not attached`);
          layer = await rasterFile(source, box.width, box.height);
        } else if (tool === "generate") {
          const made = path.join(scratch, `${index}-${pieceIndex + 1}-generated`);
          generatorCostUsd += await generatePicture(piece, made, opts.key, opts.redact);
          layer = await rasterFile(made, box.width, box.height);
        }         else if (tool === "frame") {
          const source = findInput(opts.inputsDir, piece.from);
          if (!source) throw new Error(`from ${piece.from} was not attached`);
          const still = path.join(scratch, `${index}-${pieceIndex + 1}-frame.png`);
          const error = frameStill(source, piece, still);
          if (error) throw new Error(error);
          layer = await rasterFile(still, box.width, box.height);
        } else if (tool === "type") {
          const face = await locateFont(piece.font, fontStyle(piece), opts.inputsDir);
          if (face.family !== piece.font) throw new Error(`font ${piece.font} was not found`);
          const made = path.join(scratch, `${index}-${pieceIndex + 1}-type.png`);
          photoType({
            ...piece, fontFile: face.file, width: box.width, height: box.height,
            size: asNumber(piece.size), resolution: asNumber(piece.resolution),
          }, made);
          layer = await rasterFile(made, box.width, box.height);
        } else if (tool === "page") {
          const source = findInput(opts.inputsDir, piece.file);
          if (!source) throw new Error(`file ${piece.file} was not attached`);
          const made = path.join(scratch, `${index}-${pieceIndex + 1}-page.png`);
          pdfPage(source, { page: asNumber(piece.page), dpi: asNumber(piece.dpi) }, made);
          layer = await rasterFile(made, box.width, box.height);
        } else if (tool === "curves" || tool === "blend") {
          const flat = path.join(scratch, `${index}-${pieceIndex + 1}-flat.png`);
          const next = path.join(scratch, `${index}-${pieceIndex + 1}-${tool}.png`);
          await sharp(await flatten(width, height, layers)).toFile(flat);
          if (tool === "curves") photoCurves(flat, { points: piece.points, pencil: piece.pencil, smooth: asNumber(piece.smooth) }, next);
          else {
            const source = findInput(opts.inputsDir, piece.file);
            if (!source) throw new Error(`file ${piece.file} was not attached`);
            photoBlend(flat, {
              ...piece,
              x: box.x, y: box.y, width: box.width, height: box.height,
              opacity: asNumber(piece.opacity), scale: asNumber(piece.scale),
            }, source, next);
          }
          layers.length = 0;
          layers.push({ input: await fs.promises.readFile(next), left: 0, top: 0 });
          continue;
        } else if (tool === "export") {
          if (String(piece.format).toLowerCase() === "png") {
            const beside = keepPiece(besideDir, pieceIndex + 1, piece);
            gaps.push(`${label}: the export piece was not drawn. png is written by the file. PhotoCraft was not called. The piece is beside the file at ${beside}.`);
            continue;
          }
          exportPiece = piece;
          continue;
        }
        if (layer) layers.push({ input: layer, left: Math.round(box.x), top: Math.round(box.y) });
      } catch (error) {
        const beside = keepPiece(besideDir, pieceIndex + 1, piece);
        const message = opts.redact(error instanceof Error ? error.message : String(error)).slice(0, 300);
        gaps.push(`${label}: the ${tool} piece was not drawn. ${message}. The piece is beside the file at ${beside}.`);
      }
    }
    const out = path.join(opts.deliverable, label);
    if (exportBlocked) {
      gaps.push(`${label}: the file was not written. The export values were left out.`);
      continue;
    }
    try {
      const flat = await flatten(width, height, layers);
      if (exportPiece) {
        const held = path.join(scratch, `${index}-export-src.png`);
        await sharp(flat).toFile(held);
        photoExport(held, {
          format: String(exportPiece.format).toLowerCase(),
          metadata: exportPiece.metadata,
          quality: asNumber(exportPiece.quality),
          jpeg_format: exportPiece.jpeg_format,
          compression: exportPiece.compression,
          transparency: exportPiece.transparency,
        }, out);
      } else {
        await sharp(flat).toFile(out);
      }
      written.push(out);
    } catch (error) {
      const message = opts.redact(error instanceof Error ? error.message : String(error)).slice(0, 300);
      gaps.push(`${label}: the file was not written. ${message}.`);
    }
  }
  return { gaps, written, generatorCostUsd };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
