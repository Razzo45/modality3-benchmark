import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { publishFont } from "./fonts.mjs";

const BINS = {
  photocraft: "C:\\Modality3\\engines\\photocraft\\photocraft-cli.exe",
  vectorcraft: "C:\\Modality3\\engines\\vectorcraft\\vectorcraft-0.25.1-windows-x64-portable\\vectorcraft-cli.exe",
  filmcraft: "C:\\Modality3\\engines\\filmcraft\\filmcraft-0.21.0-windows-x64-portable\\filmcraft-cli.exe",
  anicraft: "C:\\Modality3\\engines\\anicraft\\anicraft-cli.exe",
  deckcraft: "C:\\Modality3\\engines\\deckcraft\\deckcraft-0.20.0-windows-x64-portable\\deckcraft-cli.exe",
  wordcraft: "C:\\Modality3\\engines\\wordcraft\\wordcraft-0.19.1-windows-x64-portable\\wordcraft-cli.exe",
  gridcraft: "C:\\Modality3\\engines\\gridcraft\\gridcraft-0.20.0-windows-x64-portable\\gridcraft-cli.exe",
  pdfcraft: "C:\\Modality3\\engines\\pdfcraft\\pdfcraft-0.23.2-windows-x64-portable\\pdfcraft-cli.exe",
};

const FAMILIES = new Set([
  "Shippori Mincho", "BIZ UDPGothic", "BIZ UDMincho", "Noto Sans CJK SC", "Noto Sans Arabic",
  "Noto Sans Thai", "Noto Sans Lao", "Noto Sans Georgian", "NanumGothic", "Noto Sans Symbols",
  "Noto Sans Symbols 2", "Noto Sans Hebrew", "Noto Sans Devanagari", "Noto Sans Bengali",
  "Noto Sans Gurmukhi", "Noto Sans Gujarati", "Noto Sans Oriya", "Noto Sans Tamil",
  "Noto Sans Telugu", "Noto Sans Kannada", "Noto Sans Malayalam", "Inter", "Carlito", "Caladea",
  "Liberation Sans", "Liberation Serif", "Liberation Mono", "Montserrat", "Lato", "Open Sans",
  "Roboto", "Merriweather", "Playfair Display", "Poppins", "Nunito Sans", "Noto Sans",
]);

const FORBIDDEN = ["preset", "template", "theme", "layout", "sample", "ease", "easing", "subject"];

export function engineBin(name) {
  const file = BINS[name];
  return file && fs.existsSync(file) ? file : "";
}

export function familyAllowed(name) {
  return FAMILIES.has(String(name || ""));
}

export function forbiddenKey(source) {
  if (!source || typeof source !== "object") return "";
  return FORBIDDEN.find((key) => Object.prototype.hasOwnProperty.call(source, key)) || "";
}

function call(bin, args) {
  const ran = spawnSync(bin, args, { encoding: "utf8", windowsHide: true, timeout: 180000 });
  return { status: ran.status, stdout: ran.stdout || "", stderr: ran.stderr || "" };
}

function packageText(file) {
  const data = fs.readFileSync(file);
  const parts = [];
  let offset = 0;
  while (offset + 30 <= data.length && data.readUInt32LE(offset) === 0x04034b50) {
    const flags = data.readUInt16LE(offset + 6);
    const method = data.readUInt16LE(offset + 8);
    let compressed = data.readUInt32LE(offset + 18);
    const nameLength = data.readUInt16LE(offset + 26);
    const extraLength = data.readUInt16LE(offset + 28);
    const start = offset + 30 + nameLength + extraLength;
    if (flags & 0x8) {
      const marker = data.indexOf(Buffer.from([0x50, 0x4b, 0x07, 0x08]), start);
      compressed = marker < 0 ? data.length - start : marker - start;
    }
    const bytes = data.subarray(start, start + compressed);
    const text = method === 0 ? bytes : method === 8 ? zlib.inflateRawSync(bytes) : Buffer.alloc(0);
    parts.push(text.toString("utf8"));
    offset = start + compressed + ((flags & 0x8) ? 16 : 0);
  }
  return parts.join("\n");
}

function fail(engine, detail) {
  const text = String(detail || "").replace(/\s+/g, " ").trim();
  throw new Error(text ? `${engine} could not be called. ${text}` : `${engine} could not be called.`);
}

function requireBin(name, label) {
  const bin = engineBin(name);
  if (!bin) fail(label, "the program is not on this machine");
  return bin;
}

function jsonLines(stdout) {
  const rows = [];
  for (const line of String(stdout || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
      /* a progress line is not a result */
    }
  }
  return rows;
}

function photoHasFont(family) {
  const bin = requireBin("photocraft", "PhotoCraft");
  const created = JSON.stringify({
    width: 8, height: 8, mode: "rgb", depth: 8, background: "transparent",
    resolution: 72, name: "fonts", artboard: false, profile: "working",
  });
  const ran = call(bin, ["run", "--no-gpu", "--metadata", "none", "--new", created, "--cmd", "type.fonts", "--params", JSON.stringify({ family })]);
  const row = jsonLines(ran.stdout).find((entry) => entry.command === "type.fonts");
  return (row?.result?.faces || []).some((face) => face.family === family);
}

function assertFamily(engine, family, present) {
  if (!familyAllowed(family)) fail(engine, `font ${family} is not a listed family`);
  if (present === false) fail(engine, `font ${family} is not in the engine`);
}

export function photoType(piece, dest) {
  const bin = requireBin("photocraft", "PhotoCraft");
  if (!piece.fontFile) fail("PhotoCraft", `font ${piece.font} was not found`);
  if (!photoHasFont(piece.font)) publishFont(piece.fontFile, piece.font, piece.style || "Regular");
  if (!photoHasFont(piece.font)) fail("PhotoCraft", `font ${piece.font} was not found`);
  const alias = { none: "type.antiAlias.none", sharp: "type.antiAlias.sharp", crisp: "type.antiAlias.crisp", strong: "type.antiAlias.strong", smooth: "type.antiAlias.smooth" }[piece.antialias];
  if (!alias) fail("PhotoCraft", "antialias was not one of none, sharp, crisp, strong, smooth");
  const created = JSON.stringify({
    width: piece.width, height: piece.height, mode: "rgb", depth: 8, background: "transparent",
    resolution: piece.resolution, name: "type", artboard: false, profile: "working",
  });
  const typed = JSON.stringify({
    text: piece.text, font: piece.font, fontStyle: piece.style, size: piece.size, color: piece.color,
    align: piece.align, orientation: piece.orientation, box: [0, 0, piece.width, piece.height],
  });
  const style = JSON.stringify({
    font: piece.font, fontStyle: piece.style, size: piece.size, color: piece.color, align: piece.align,
  });
  const ran = call(bin, [
    "run", "--no-gpu", "--metadata", "none", "--new", created,
    "--cmd", "type.create", "--params", typed,
    "--cmd", "type.setStyle", "--params", style,
    "--cmd", alias,
    "--out", dest,
  ]);
  if (ran.status !== 0 || !fs.existsSync(dest)) fail("PhotoCraft", ran.stderr || ran.stdout);
}

export function photoCurves(source, piece, dest) {
  const bin = requireBin("photocraft", "PhotoCraft");
  const params = JSON.stringify({ points: piece.points, pencil: piece.pencil, smooth: piece.smooth });
  const ran = call(bin, [
    "run", "--no-gpu", "--metadata", "none", source,
    "--cmd", "image.adjustments.curves", "--params", params,
    "--out", dest,
  ]);
  if (ran.status !== 0 || !fs.existsSync(dest)) fail("PhotoCraft", ran.stderr || ran.stdout);
}

export function photoBlend(canvas, piece, source, dest) {
  const bin = requireBin("photocraft", "PhotoCraft");
  const place = JSON.stringify({
    path: source, fit: piece.fit, smartObject: piece.smart_object, scale: piece.scale,
    center: [piece.x + piece.width / 2, piece.y + piece.height / 2],
  });
  const props = JSON.stringify({ blend: piece.mode, opacity: piece.opacity });
  const quad = [
    [piece.x, piece.y],
    [piece.x + piece.width, piece.y],
    [piece.x + piece.width, piece.y + piece.height],
    [piece.x, piece.y + piece.height],
  ];
  const transform = JSON.stringify({ quad, interpolation: piece.interpolation });
  const ran = call(bin, [
    "run", "--no-gpu", "--metadata", "none", canvas,
    "--cmd", "file.placeEmbedded", "--params", place,
    "--cmd", "layer.setProps", "--params", props,
    "--cmd", "edit.transform", "--params", transform,
    "--out", dest,
  ]);
  if (ran.status !== 0 || !fs.existsSync(dest)) fail("PhotoCraft", ran.stderr || ran.stdout);
}

export function photoExport(source, piece, dest) {
  const bin = requireBin("photocraft", "PhotoCraft");
  const format = String(piece.format || "");
  const args = ["convert", "--no-gpu", "--metadata", String(piece.metadata), "--format", format, source, dest];
  if (format === "jpg" || format === "jpeg" || format === "webp") {
    args.splice(1, 0, "--quality", String(piece.quality));
  }
  if (format === "jpg" || format === "jpeg") args.splice(1, 0, "--jpeg-format", String(piece.jpeg_format));
  if (format === "tif" || format === "tiff") {
    args.splice(1, 0, "--tiff-compression", String(piece.compression), "--tiff-transparency", String(piece.transparency));
  }
  const ran = call(bin, args);
  if (ran.status !== 0 || !fs.existsSync(dest)) fail("PhotoCraft", ran.stderr || ran.stdout);
}

function paint(fill) {
  if (fill === "none") return JSON.stringify({ none: true });
  return JSON.stringify({ color: fill });
}

function vectorFonts(bin, pieces) {
  for (const piece of pieces) {
    if (piece.tool !== "type") continue;
    if (!piece.fontFile) fail("VectorCraft", `font ${piece.font} was not found`);
    const started = call(bin, ["run", "--cmd", "text.findFontFiles", "--params", JSON.stringify({
      folder: path.dirname(piece.fontFile), fonts: [{ family: piece.font }], maxSeconds: 30,
    })]);
    if (started.status !== 0) fail("VectorCraft", started.stderr || started.stdout);
    let files = [];
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const poll = call(bin, ["run", "--cmd", "text.findFontFiles", "--params", "{}"]);
      const row = jsonLines(poll.stdout).find((entry) => entry.result?.state);
      const result = row?.result || {};
      if (result.state === "searching" || !result.state) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
        continue;
      }
      files = (result.fonts || []).flatMap((font) => font.files || []);
      break;
    }
    const wanted = path.resolve(piece.fontFile);
    const match = files.filter((file) => path.resolve(file) === wanted);
    if (!match.length) fail("VectorCraft", `font ${piece.font} was not found`);
    const added = call(bin, ["run", "--cmd", "text.addFontFiles", "--params", JSON.stringify({ files: match })]);
    if (added.status !== 0) fail("VectorCraft", added.stderr || added.stdout);
  }
}

export function vectorFile(file, pieces, dest) {
  const bin = requireBin("vectorcraft", "VectorCraft");
  vectorFonts(bin, pieces);
  const args = ["run"];
  args.push("--cmd", "file.new", "--params", JSON.stringify({
    name: file.name, width: file.width, height: file.height, units: file.units, artboards: file.artboards,
  }));
  for (const piece of pieces) {
    if (piece.tool === "path") {
      args.push("--cmd", "path.create", "--params", JSON.stringify({ d: piece.d, closed: piece.closed }));
      args.push("--cmd", "paint.setFill", "--params", paint(piece.fill));
      if (piece.stroke === "none") args.push("--cmd", "paint.setStroke", "--params", JSON.stringify({ none: true }));
      else {
        args.push("--cmd", "stroke.set", "--params", JSON.stringify({
          weight: piece.stroke_width, cap: piece.cap, join: piece.join, align: piece.align,
        }));
        args.push("--cmd", "paint.setStroke", "--params", JSON.stringify({ color: piece.stroke }));
      }
    } else if (piece.tool === "type") {
      args.push("--cmd", "text.create", "--params", JSON.stringify({
        x: piece.x, y: piece.y, text: piece.text, font: piece.font, style: piece.style,
        size: piece.size, color: piece.color, vertical: piece.vertical,
      }));
    }
  }
  args.push("--cmd", "document.export", "--params", JSON.stringify({ path: dest, format: file.format }));
  const ran = call(bin, args);
  if (ran.status !== 0 || !fs.existsSync(dest)) fail("VectorCraft", ran.stderr || ran.stdout);
  if (file.format === "svg") {
    const svg = fs.readFileSync(dest, "utf8").replace(/, sans-serif|, serif|, monospace|, cursive|, fantasy/g, "");
    for (const piece of pieces) {
      if (piece.tool === "type" && !svg.includes(piece.font)) fail("VectorCraft", `font ${piece.font} was not written`);
    }
    fs.writeFileSync(dest, svg);
  }
}

export function filmFile(file, clips, dest, scratch) {
  const bin = requireBin("filmcraft", "FilmCraft");
  const project = path.join(scratch, "film.fcproj");
  const setup = [
    { id: "file.newSequence", params: {
      name: file.name, width: file.width, height: file.height, fps: file.frame_rate,
      sampleRate: file.sample_rate, video: file.video_tracks, audio: file.audio_tracks,
    } },
    { id: "file.import", params: { paths: clips.map((clip) => clip.source) } },
  ];
  const script = path.join(scratch, "film.jsonl");
  fs.writeFileSync(script, setup.map((row) => JSON.stringify(row)).join("\n"));
  const opened = call(bin, ["run", script, "--save-as", project]);
  if (opened.status !== 0) fail("FilmCraft", opened.stderr || opened.stdout);
  const imported = jsonLines(opened.stdout).find((row) => row.id === "file.import");
  const items = imported?.result?.items || [];
  if (items.length !== clips.length) fail("FilmCraft", "a clip was not imported");
  for (let index = 0; index < clips.length; index += 1) {
    const clip = clips[index];
    const params = JSON.stringify({
      item: items[index], track: clip.track, seconds: clip.at,
      sourceIn: { seconds: clip.in }, duration: { seconds: clip.duration },
      video: clip.picture, audio: clip.sound, insert: clip.insert, matchSequence: clip.match_sequence,
    });
    const placed = call(bin, ["--project", project, "--save", "exec", "timeline.place", params]);
    if (placed.status !== 0) fail("FilmCraft", placed.stderr || placed.stdout);
  }
  const settings = {
    path: dest, format: file.codec, width: file.width, height: file.height, fps: file.frame_rate,
    audio: file.sound, scale: file.scale, hardwareEncoding: file.hardware, range: file.range, wait: true,
  };
  if (file.bitrate_mode) settings.bitrateMode = file.bitrate_mode;
  if (typeof file.crf === "number") settings.crf = file.crf;
  if (typeof file.bitrate_kbps === "number") settings.bitrateKbps = file.bitrate_kbps;
  if (file.profile) {
    if (file.codec === "prores") settings.proresProfile = file.profile;
    if (file.codec === "dnxhr") settings.dnxProfile = file.profile;
  }
  if (file.range === "custom") {
    settings.startSeconds = file.start;
    settings.endSeconds = file.end;
  }
  const exported = call(bin, ["--project", project, "exec", "file.exportMedia", JSON.stringify(settings)]);
  if (exported.status !== 0 || !fs.existsSync(dest)) fail("FilmCraft", exported.stderr || exported.stdout);
}

export function aniFrames(file, pieces, destDir) {
  const bin = requireBin("anicraft", "AniCraft");
  const doc = path.join(destDir, "document.anicraft");
  fs.mkdirSync(destDir, { recursive: true });
  const created = call(bin, ["new", "--width", String(file.width), "--height", String(file.height), "--fps", String(file.frame_rate), "--out", doc]);
  if (created.status !== 0) fail("AniCraft", created.stderr || created.stdout);
  const seenFrames = new Set([0]);
  for (const piece of pieces) {
    if (piece.tool === "type") {
      if (!piece.fontFile) fail("AniCraft", `font ${piece.font} was not found`);
      publishFont(piece.fontFile, piece.font, piece.bold && piece.italic ? "Bold Italic" : piece.bold ? "Bold" : piece.italic ? "Italic" : "Regular");
    }
    const frameIndex = piece.frame - 1;
    if (frameIndex > 0 && !seenFrames.has(frameIndex)) {
      const keyed = call(bin, ["exec", "--save", doc, "--in-place", doc, "timeline.insert_blank_keyframe", JSON.stringify({ frame: frameIndex, count: 1, advance: true })]);
      if (keyed.status !== 0) fail("AniCraft", keyed.stderr || keyed.stdout);
      seenFrames.add(frameIndex);
    }
    const params = piece.tool === "draw"
      ? { x: piece.x, y: piece.y, w: piece.width, h: piece.height, radius: piece.radius, fill: piece.fill, stroke: piece.stroke, stroke_width: piece.stroke_width, object: piece.object }
      : { text: piece.text, type: piece.type, x: piece.x, y: piece.y, width: piece.width, font: piece.font, size: piece.size, bold: piece.bold, italic: piece.italic, color: piece.color, align: piece.align };
    const command = piece.tool === "draw" ? "draw.rect" : "text.create";
    const drew = call(bin, ["exec", "--save", doc, "--in-place", doc, command, JSON.stringify(params)]);
    if (drew.status !== 0) fail("AniCraft", drew.stderr || drew.stdout);
  }
  const options = JSON.stringify({ scale: file.scale, background: file.background });
  const exported = call(bin, [
    "export", "--format", "png-sequence", "--from", String(file.from), "--to", String(file.to),
    "--options", options, "--overwrite", "yes", "--out", destDir, doc,
  ]);
  if (exported.status !== 0) fail("AniCraft", exported.stderr || exported.stdout);
  const frames = fs.readdirSync(destDir).filter((name) => name.toLowerCase().endsWith(".png"));
  if (!frames.length) fail("AniCraft", "no frame was written");
}

export function deckFile(file, pieces, dest) {
  const bin = requireBin("deckcraft", "DeckCraft");
  const args = [
    "run",
    "--cmd", `file.new=${JSON.stringify({ blank: true, size: [file.width, file.height] })}`,
    "--cmd", `slide.new=${JSON.stringify({ layout: "blank" })}`,
  ];
  for (const piece of pieces) {
    if (piece.tool === "draw") {
      args.push("--cmd", `shape.freeform=${JSON.stringify({ points: piece.points, closed: piece.closed })}`);
      args.push("--cmd", `shape.fill=${piece.fill === "none" ? JSON.stringify({ none: true }) : JSON.stringify({ color: piece.fill })}`);
      args.push("--cmd", `shape.line=${piece.line === "none" ? JSON.stringify({ none: true }) : JSON.stringify({ color: piece.line, width: piece.line_width, dash: piece.line_dash })}`);
    } else if (piece.tool === "type") {
      if (!piece.fontFile) fail("DeckCraft", `font ${piece.font} was not found`);
      args.push("--cmd", `font.add=${JSON.stringify({ data: fs.readFileSync(piece.fontFile).toString("base64") })}`);
      args.push("--cmd", `insert.textBox=${JSON.stringify({ rect: [piece.x, piece.y, piece.width, piece.height], text: piece.text })}`);
      args.push("--cmd", `format.fontDialog=${JSON.stringify({ family: piece.font, size: piece.size, color: piece.color, bold: piece.bold, italic: piece.italic })}`);
    }
  }
  args.push("--save", dest);
  const ran = call(bin, args);
  if (ran.status !== 0 || !fs.existsSync(dest)) fail("DeckCraft", ran.stderr || ran.stdout);
  const text = packageText(dest);
  for (const piece of pieces) {
    if (piece.tool === "type" && !text.includes(piece.font)) fail("DeckCraft", `font ${piece.font} was not written`);
  }
}

export function wordFile(file, pieces, dest) {
  const bin = requireBin("wordcraft", "WordCraft");
  const section = {
    pageW: file.page_width, pageH: file.page_height,
    marginTop: file.margin_top, marginBottom: file.margin_bottom,
    marginLeft: file.margin_left, marginRight: file.margin_right,
    header: file.header, footer: file.footer, gutter: file.gutter,
    columns: { count: file.columns, space: file.column_gap },
  };
  const args = ["run", "--cmd", `layout.pageSetup=${JSON.stringify({ section })}`];
  for (const piece of pieces) {
    if (!piece.fontFile) fail("WordCraft", `font ${piece.font} was not found`);
    args.push("--cmd", `font.add=${JSON.stringify({ path: piece.fontFile })}`);
    const color = String(piece.color || "").replace(/^#/, "");
    args.push("--cmd", `format.font=${JSON.stringify({ name: piece.font })}`);
    args.push("--cmd", `format.size=${JSON.stringify({ size: piece.size })}`);
    args.push("--cmd", `format.color=${JSON.stringify({ color })}`);
    args.push("--cmd", `text.insert=${JSON.stringify({ text: piece.text })}`);
  }
  args.push("--save", dest);
  const ran = call(bin, args);
  if (ran.status !== 0 || !fs.existsSync(dest)) fail("WordCraft", ran.stderr || ran.stdout);
  if (dest.toLowerCase().endsWith(".docx")) {
    const text = packageText(dest);
    for (const piece of pieces) {
      if (!text.includes(piece.font)) fail("WordCraft", `font ${piece.font} was not written`);
    }
  }
}

export function gridFile(pieces, dest) {
  const bin = requireBin("gridcraft", "GridCraft");
  const args = ["run"];
  for (const piece of pieces) {
    args.push("--cmd", `cell.set=${JSON.stringify({ cell: piece.cell, input: piece.value })}`);
  }
  args.push("--out", dest);
  const ran = call(bin, args);
  if (ran.status !== 0 || !fs.existsSync(dest)) fail("GridCraft", ran.stderr || ran.stdout);
}

export function pdfPage(source, piece, dest) {
  const bin = requireBin("pdfcraft", "PdfCraft");
  const ran = call(bin, ["render", source, "--page", String(piece.page), "--dpi", String(piece.dpi), "--out", dest]);
  if (ran.status !== 0 || !fs.existsSync(dest)) fail("PdfCraft", ran.stderr || ran.stdout);
}
