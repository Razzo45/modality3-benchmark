import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const CACHE = "C:\\Modality3\\fonts\\cache";
const MANIFESTS = [
  "https://raw.githubusercontent.com/storytold/craft-fonts/main/fonts/manifest.txt",
  "https://raw.githubusercontent.com/storytold/craft-fonts/main/fonts/latin-manifest.txt",
];
const RAW = "https://raw.githubusercontent.com/storytold/craft-fonts/main/";
const FONT_EXT = new Set([".ttf", ".otf", ".ttc", ".otc"]);
let catalog = null;
const found = new Map();

export function fontStyle(piece) {
  if (piece?.style) return String(piece.style);
  if (piece?.bold === true && piece?.italic === true) return "Bold Italic";
  if (piece?.bold === true) return "Bold";
  if (piece?.italic === true) return "Italic";
  return "Regular";
}

function styleKey(style) {
  return String(style || "Regular").replace(/\s+/g, "").toLowerCase();
}

function sameStyle(left, right) {
  return styleKey(left) === styleKey(right);
}

export async function locateFont(family, style, inputsDir) {
  const key = `${family}\n${styleKey(style)}`;
  if (found.has(key)) return found.get(key);
  const face = installedFace(family, style) || inputFace(family, style, inputsDir) || await downloadFace(family, style);
  if (!face) throw new Error(`font ${family} was not found`);
  if (!fileNames(face.file).some((name) => name.family === family)) throw new Error(`font ${family} was not found`);
  found.set(key, face);
  return face;
}

function installedFace(family, style) {
  const dirs = [
    "C:\\Windows\\Fonts",
    path.join(process.env.LOCALAPPDATA || "", "Microsoft", "Windows", "Fonts"),
  ];
  const face = faceInDirs(dirs, family, style);
  return face ? { ...face, source: "installed" } : null;
}

function inputFace(family, style, inputsDir) {
  if (!inputsDir || !fs.existsSync(inputsDir)) return null;
  const face = faceInDirs([inputsDir], family, style);
  return face ? { ...face, source: "input" } : null;
}

function faceInDirs(dirs, family, style) {
  const faces = [];
  for (const dir of dirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    walk(dir, faces);
  }
  return choose(faces, family, style);
}

function walk(dir, faces) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(abs, faces);
    else if (FONT_EXT.has(path.extname(entry.name).toLowerCase())) {
      try {
        for (const name of fileNames(abs)) faces.push({ ...name, file: abs });
      } catch {
        /* a font file that does not name a family is not a match */
      }
    }
  }
}

function choose(faces, family, style) {
  const mine = faces.filter((face) => face.family === family);
  const exact = mine.find((face) => sameStyle(face.style, style));
  if (exact) return { file: exact.file, source: exact.source || "local", family, style: exact.style };
  const regular = styleKey(style) === "regular" ? mine.find((face) => sameStyle(face.style, "Regular")) : null;
  return regular ? { file: regular.file, source: regular.source || "local", family, style: regular.style } : null;
}

async function downloadFace(family, style) {
  const rows = await loadCatalog();
  const row = pickRow(rows, family, style);
  if (row) {
    const file = await downloadChecked(`${RAW}${row.file}`, row.sha256);
    const named = fileNames(file).find((name) => name.family === family);
    if (!named) return null;
    return { file, source: "online", family, style: named.style };
  }
  return googleFace(family, style);
}

export async function resolveFont(family, style, inputsDir, google) {
  const face = installedFace(family, style) || inputFace(family, style, inputsDir) || (google ? await googleFace(family, style) : null);
  if (!face) throw new Error(`font ${family} was not found`);
  if (!fileNames(face.file).some((name) => name.family === family)) throw new Error(`font ${family} was not found`);
  return face;
}

async function googleFace(family, style) {
  const zipped = await googleZip(family);
  if (!zipped) return null;
  const faces = [];
  for (const entry of unzipFonts(zipped)) {
    for (const name of namesFrom(entry.bytes)) faces.push({ ...name, bytes: entry.bytes, ext: entry.ext });
  }
  const chosen = choose(faces, family, style);
  if (!chosen) return null;
  const match = faces.find((face) => face.family === family && sameStyle(face.style, chosen.style));
  const file = path.join(CACHE, `${crypto.createHash("sha256").update(match.bytes).digest("hex")}${match.ext}`);
  fs.mkdirSync(CACHE, { recursive: true });
  if (!fs.existsSync(file)) fs.writeFileSync(file, match.bytes);
  return { file, source: "online", family, style: match.style };
}

function pickRow(rows, family, style) {
  const faces = rows.filter((row) => row.family === family);
  const exact = faces.find((row) => sameStyle(row.style, style));
  if (exact) return exact;
  if (styleKey(style) === "regular") return faces.find((row) => row.style === "Regular" || row.style === "Variable") || null;
  if (styleKey(style) === "bold") return faces.find((row) => row.style === "Bold" || row.style === "Variable") || null;
  if (styleKey(style) === "italic") return faces.find((row) => row.style === "Italic" || row.style === "Italic Variable") || null;
  return null;
}

async function loadCatalog() {
  if (catalog) return catalog;
  const rows = [];
  for (const url of MANIFESTS) {
    const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`font ${url} was not found`);
    for (const line of (await response.text()).split(/\r?\n/)) {
      if (!line || line.startsWith("#")) continue;
      const [family, style, file, , , , sha256] = line.split(" | ");
      if (family && file && sha256) rows.push({ family, style, file, sha256 });
    }
  }
  catalog = rows;
  return rows;
}

async function downloadChecked(url, sha256) {
  fs.mkdirSync(CACHE, { recursive: true });
  const dest = path.join(CACHE, `${sha256}${path.extname(new URL(url).pathname)}`);
  if (fs.existsSync(dest) && crypto.createHash("sha256").update(fs.readFileSync(dest)).digest("hex") === sha256) return dest;
  const response = await fetch(url, { signal: AbortSignal.timeout(180_000) });
  if (!response.ok) return "";
  const bytes = Buffer.from(await response.arrayBuffer());
  if (crypto.createHash("sha256").update(bytes).digest("hex") !== sha256) return "";
  fs.writeFileSync(dest, bytes);
  return dest;
}

async function googleZip(family) {
  const url = `https://fonts.google.com/download?family=${encodeURIComponent(family)}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(180_000), redirect: "follow" });
  if (!response.ok) return null;
  const bytes = Buffer.from(await response.arrayBuffer());
  return bytes.readUInt32LE(0) === 0x04034b50 ? bytes : null;
}

function unzipFonts(data) {
  const files = [];
  let offset = 0;
  while (offset + 30 <= data.length && data.readUInt32LE(offset) === 0x04034b50) {
    const flags = data.readUInt16LE(offset + 6);
    const method = data.readUInt16LE(offset + 8);
    let compressed = data.readUInt32LE(offset + 18);
    const nameLength = data.readUInt16LE(offset + 26);
    const extraLength = data.readUInt16LE(offset + 28);
    const start = offset + 30 + nameLength + extraLength;
    const name = data.subarray(offset + 30, offset + 30 + nameLength).toString("utf8");
    if (flags & 0x8) {
      const marker = data.indexOf(Buffer.from([0x50, 0x4b, 0x07, 0x08]), start);
      compressed = marker < 0 ? data.length - start : marker - start;
    }
    const stored = data.subarray(start, start + compressed);
    const bytes = method === 0 ? Buffer.from(stored) : method === 8 ? zlib.inflateRawSync(stored) : null;
    const ext = path.extname(name).toLowerCase();
    if (bytes && FONT_EXT.has(ext)) files.push({ bytes, ext });
    offset = start + compressed + ((flags & 0x8) ? 16 : 0);
  }
  return files;
}

function fileNames(file) {
  if (!file || !fs.existsSync(file)) return [];
  return namesFrom(fs.readFileSync(file)).map((name) => ({ ...name, source: "local" }));
}

function namesFrom(data) {
  if (data.length >= 12 && data.toString("latin1", 0, 4) === "ttcf") {
    const count = data.readUInt32BE(8);
    const names = [];
    for (let index = 0; index < count; index += 1) names.push(...sfntNames(data, data.readUInt32BE(12 + index * 4)));
    return names;
  }
  return sfntNames(data, 0);
}

function sfntNames(data, base) {
  if (base + 12 > data.length) return [];
  const count = data.readUInt16BE(base + 4);
  let nameOffset = 0;
  let nameLength = 0;
  for (let index = 0; index < count; index += 1) {
    const at = base + 12 + index * 16;
    if (data.toString("latin1", at, at + 4) !== "name") continue;
    nameOffset = data.readUInt32BE(at + 8);
    nameLength = data.readUInt32BE(at + 12);
  }
  if (!nameOffset || nameOffset + nameLength > data.length) return [];
  const table = data.subarray(nameOffset, nameOffset + nameLength);
  const records = table.readUInt16BE(2);
  const stringOffset = table.readUInt16BE(4);
  const values = {};
  for (let index = 0; index < records; index += 1) {
    const at = 6 + index * 12;
    const platform = table.readUInt16BE(at);
    const encoding = table.readUInt16BE(at + 2);
    const language = table.readUInt16BE(at + 4);
    const id = table.readUInt16BE(at + 6);
    const length = table.readUInt16BE(at + 8);
    const offset = table.readUInt16BE(at + 10);
    if (![1, 2, 16, 17].includes(id)) continue;
    const start = stringOffset + offset;
    const raw = table.subarray(start, start + length);
    const text = platform === 3 || platform === 0 ? utf16be(raw) : encoding === 0 ? macRoman(raw) : "";
    if (!text) continue;
    const rank = (platform === 3 && language === 0x409 ? 4 : platform === 3 ? 2 : 1) + (id === 16 || id === 17 ? 1 : 0);
    if (!values[id] || rank >= values[id].rank) values[id] = { text, rank };
  }
  const family = values[16]?.text || values[1]?.text || "";
  const style = values[17]?.text || values[2]?.text || "";
  return family ? [{ family, style }] : [];
}

function macRoman(raw) {
  return raw.toString("latin1");
}

function utf16be(raw) {
  const swapped = Buffer.alloc(raw.length - (raw.length % 2));
  for (let index = 0; index < swapped.length; index += 2) {
    swapped[index] = raw[index + 1];
    swapped[index + 1] = raw[index];
  }
  return swapped.toString("utf16le").replace(/\u0000/g, "");
}

export function publishFont(file, family, style) {
  const dir = path.join(process.env.LOCALAPPDATA || "", "Microsoft", "Windows", "Fonts");
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, `${String(family).replace(/[^\w]+/g, "")}-${String(style || "Regular").replace(/[^\w]+/g, "")}${path.extname(file).toLowerCase()}`);
  if (!fs.existsSync(dest) || !fs.readFileSync(dest).equals(fs.readFileSync(file))) fs.copyFileSync(file, dest);
  const kind = path.extname(dest).toLowerCase() === ".otf" ? "OpenType" : "TrueType";
  const value = `${family} ${style || "Regular"} (${kind})`.replace(/\s+/g, " ").trim();
  const reg = spawnSync("reg.exe", [
    "add", "HKCU\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts",
    "/v", value, "/t", "REG_SZ", "/d", dest, "/f",
  ], { encoding: "utf8", windowsHide: true });
  if (reg.status !== 0) throw new Error("font file was not added");
}
