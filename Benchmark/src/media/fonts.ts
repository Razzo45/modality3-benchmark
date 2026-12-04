/**
 * The fonts the platform draws with, the same on every machine.
 *
 * Where the platform itself draws text (a PNG drawn from SVG, the page pictures of a
 * deck or a Word file), the fonts must not depend on what the machine has installed,
 * or two machines would produce different files and different scores. So:
 *
 *  1. The families a file names are read from it.
 *  2. Each one is looked up by name in the Google Fonts collection (open licences:
 *     OFL, Apache, UFL) at one pinned revision, fetched once and kept in the cache.
 *  3. A few commercial faces that almost every document names (Arial, Times New Roman,
 *     Calibri and so on) are drawn in the open face made to the same metrics.
 *  4. Any other family cannot be had. It is hidden from the renderer even if the
 *     machine happens to have it, so every machine falls to the same next choice.
 *
 * Ported from Autocook, src/pipeline/fontFetch.ts at commit 9d46a1b: requestedFamilies,
 * shorthandFamilies, collectionDir, metadataFiles and the fetch. Changed: Autocook
 * exposes fetched fonts through fontconfig, which exists only on its Linux workers;
 * here the font files are handed to each renderer directly, the collection is pinned
 * to one revision, and steps 3 and 4 are new.
 */
import fs from "node:fs";
import path from "node:path";
import subsetFont from "subset-font";
import { cacheDir } from "@/config";
import { writeFileAtomic } from "@/util";
import { fontAxes, renameFont } from "./sfnt";

/** The revision of github.com/google/fonts that families are fetched from (26 Nov 2026). */
export const FONT_COLLECTION_REVISION = "6eace67cf6ea5ab7aaf1746cefc6131bbf06732b";
const SOURCE_BASE = () => (process.env.BENCH_FONT_SOURCE?.trim() || `https://raw.githubusercontent.com/google/fonts/${FONT_COLLECTION_REVISION}`).replace(/\/+$/, "");
const LICENCE_DIRS = ["ofl", "apache", "ufl"];
const FETCH_TIMEOUT_MS = 30_000;
const MAX_FONT_BYTES = 40 * 1024 * 1024;

/** BENCH_FONT_FETCH=0 turns fetching off. Families already in the cache are still used. */
export function fontFetchEnabled(): boolean {
  const raw = (process.env.BENCH_FONT_FETCH ?? "").trim().toLowerCase();
  return !(raw === "0" || raw === "false" || raw === "off");
}

/** Commercial faces and the open face made to the same metrics, so line breaks stay where they were. */
export const STAND_INS: Record<string, string> = {
  arial: "Arimo",
  helvetica: "Arimo",
  "helvetica neue": "Arimo",
  "times new roman": "Tinos",
  times: "Tinos",
  "courier new": "Cousine",
  courier: "Cousine",
  calibri: "Carlito",
  cambria: "Caladea",
  georgia: "Gelasio",
};

/**
 * A family named the way a design program writes it into an SVG: one face of a
 * commercial family, by its PostScript name ("Arial-BoldMT"). The weight and slant are
 * in the name, so the face is drawn as that one member of the open family, whatever
 * weight the text asks for. Without this a browser finds the machine's own font by that
 * name, and two machines draw different files.
 */
export const FACE_NAMES: Record<string, { standIn: string; bold: boolean; italic: boolean }> = (() => {
  const out: Record<string, { standIn: string; bold: boolean; italic: boolean }> = {};
  const add = (standIn: string, regular: string[], bold: string[], italic: string[], boldItalic: string[]) => {
    for (const name of regular) out[name.toLowerCase()] = { standIn, bold: false, italic: false };
    for (const name of bold) out[name.toLowerCase()] = { standIn, bold: true, italic: false };
    for (const name of italic) out[name.toLowerCase()] = { standIn, bold: false, italic: true };
    for (const name of boldItalic) out[name.toLowerCase()] = { standIn, bold: true, italic: true };
  };
  add("Arimo", ["ArialMT"], ["Arial-BoldMT"], ["Arial-ItalicMT"], ["Arial-BoldItalicMT"]);
  add("Arimo", ["Helvetica-Roman", "HelveticaNeue", "HelveticaNeue-Roman"], ["Helvetica-Bold", "HelveticaNeue-Bold"], ["Helvetica-Oblique", "HelveticaNeue-Italic"], ["Helvetica-BoldOblique", "HelveticaNeue-BoldItalic"]);
  add("Tinos", ["TimesNewRomanPSMT", "Times-Roman"], ["TimesNewRomanPS-BoldMT", "Times-Bold"], ["TimesNewRomanPS-ItalicMT", "Times-Italic"], ["TimesNewRomanPS-BoldItalicMT", "Times-BoldItalic"]);
  add("Cousine", ["CourierNewPSMT"], ["CourierNewPS-BoldMT", "Courier-Bold"], ["CourierNewPS-ItalicMT", "Courier-Oblique"], ["CourierNewPS-BoldItalicMT", "Courier-BoldOblique"]);
  add("Carlito", [], ["Calibri-Bold"], ["Calibri-Italic"], ["Calibri-BoldItalic"]);
  add("Caladea", [], ["Cambria-Bold"], ["Cambria-Italic"], ["Cambria-BoldItalic"]);
  add("Gelasio", [], ["Georgia-Bold"], ["Georgia-Italic"], ["Georgia-BoldItalic"]);
  return out;
})();

export function fontCacheDir(): string {
  return path.join(cacheDir(), "fonts", FONT_COLLECTION_REVISION.slice(0, 12));
}

const GENERIC = new Set([
  "serif", "sans-serif", "monospace", "cursive", "fantasy", "system-ui", "ui-serif", "ui-sans-serif",
  "ui-monospace", "ui-rounded", "emoji", "math", "fangsong", "inherit", "initial", "unset", "revert",
  "revert-layer", "-apple-system", "blinkmacsystemfont", "default",
]);

function familyList(value: string): string[] {
  const out: string[] = [];
  for (const raw of value.split(",")) {
    const name = raw.trim().replace(/^["']|["']$/g, "").replace(/\s*!important$/i, "").trim();
    if (!name || /^var\(/i.test(name) || /[(){}<>]/.test(name)) continue;
    if (GENERIC.has(name.toLowerCase())) continue;
    out.push(name);
  }
  return out;
}

/** Cut a CSS value at a quote that closes the surrounding attribute. */
function cssValue(raw: string): string {
  let open: string | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch !== '"' && ch !== "'") continue;
    if (open) {
      if (ch === open) open = null;
      continue;
    }
    // A quote can only open a family name at the start of the list or after a comma.
    // Anywhere else it is the quote that ends the style attribute.
    const before = raw.slice(0, i).trimEnd();
    if (before === "" || before.endsWith(",")) open = ch;
    else return raw.slice(0, i);
  }
  return raw;
}

const SIZE_TOKEN = /^(?:[\d.]+(?:px|pt|em|rem|%|vw|vh|vmin|vmax|ch|ex|cm|mm|in|pc|q)|0|xx-small|x-small|small|medium|large|x-large|xx-large|xxx-large|smaller|larger)(?:\/\S+)?$/i;

/** The family list in a font shorthand: everything after the size (and line height). */
export function shorthandFamilies(value: string): string | null {
  const tokens = [...value.matchAll(/"[^"]*"|'[^']*'|[^\s]+/g)].map((m) => ({ text: m[0], at: m.index! }));
  let sizeAt = -1;
  for (let i = 0; i < tokens.length; i++) if (SIZE_TOKEN.test(tokens[i]!.text)) sizeAt = i;
  if (sizeAt < 0) return null;
  let start = sizeAt + 1;
  if (tokens[start]?.text === "/") start += 2;
  else if (tokens[start]?.text.startsWith("/")) start += 1;
  const rest = tokens[start] ? value.slice(tokens[start]!.at).trim() : "";
  return rest || null;
}

/** Families a piece of HTML, CSS or SVG names, minus those it defines itself with @font-face. */
export function requestedFamilies(text: string): string[] {
  const found = new Map<string, string>();
  const add = (name: string) => {
    const key = name.toLowerCase();
    if (!found.has(key)) found.set(key, name);
  };
  const defined = new Set<string>();
  for (const m of text.matchAll(/@font-face\s*\{([^}]*)\}/gi)) {
    const fam = m[1]!.match(/font-family\s*:\s*([^;}]+)/i);
    if (fam) for (const name of familyList(fam[1]!)) defined.add(name.toLowerCase());
  }
  for (const m of text.matchAll(/font-family\s*:\s*([^;{}<>\n]+)/gi)) {
    for (const name of familyList(cssValue(m[1]!))) add(name);
  }
  for (const m of text.matchAll(/(?:^|[\s;{"'])font\s*:\s*([^;{}<>\n]+)/gi)) {
    const families = shorthandFamilies(cssValue(m[1]!));
    if (families) for (const name of familyList(families)) add(name);
  }
  for (const m of text.matchAll(/font-family\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    for (const name of familyList((m[1] ?? m[2])!)) add(name);
  }
  return [...found.values()].filter((name) => !defined.has(name.toLowerCase()));
}

/** Families an Office file names: typeface="…" in a deck, w:ascii="…" in a Word file, name val in a workbook. */
export function officeFamilies(xmlTexts: string[]): string[] {
  const found = new Map<string, string>();
  for (const xml of xmlTexts) {
    const add = (raw: string) => {
      const name = raw.trim();
      if (name && !name.startsWith("+") && !found.has(name.toLowerCase())) found.set(name.toLowerCase(), name);
    };
    for (const m of xml.matchAll(/typeface="([^"]+)"/g)) add(m[1]!);
    // Word names its fonts on w:rFonts; the same attribute names on other tags (w:lang) hold languages.
    for (const tag of xml.matchAll(/<w:rFonts\b[^>]*>/g)) {
      for (const m of tag[0].matchAll(/w:(?:ascii|hAnsi|cs|eastAsia)="([^"]+)"/g)) add(m[1]!);
    }
    for (const m of xml.matchAll(/<(?:name|rFont)\s+val="([^"]+)"/g)) {
      const name = m[1]!.trim();
      if (name && !found.has(name.toLowerCase())) found.set(name.toLowerCase(), name);
    }
  }
  return [...found.values()];
}

/** Directory name the collection uses for a family: lowercase letters and digits. */
export function collectionDir(family: string): string {
  return family.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Every font file listed for this exact family in the collection's METADATA.pb, or null. */
export function metadataFiles(metadata: string, family: string): string[] | null {
  const name = metadata.match(/^name:\s*"([^"]+)"/m)?.[1];
  if (!name || name.toLowerCase() !== family.toLowerCase()) return null;
  const files = [...metadata.matchAll(/^\s*filename:\s*"([^"]+)"/gm)].map((m) => m[1]!);
  const safe = files.filter((file) => /^[\w.\-\[\],]+\.(ttf|otf)$/i.test(file));
  return safe.length ? [...new Set(safe)] : null;
}

async function fetchBytes(url: string): Promise<Buffer | null> {
  const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${res.status} for ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_FONT_BYTES) throw new Error(`${url} is ${buf.length} bytes`);
  return buf;
}

const g = globalThis as unknown as { __benchFonts?: { inFlight: Map<string, Promise<string | null>> } };
const shared = (g.__benchFonts ??= { inFlight: new Map() });

/**
 * The folder holding one family's font files, fetched on first use. Null when the
 * collection has no such family, or it could not be reached. A family the collection
 * does not have is remembered on disk, so it is asked for only once.
 */
export async function familyDir(family: string): Promise<string | null> {
  const dir = collectionDir(family);
  if (!dir) return null;
  const target = path.join(fontCacheDir(), dir);
  if (fs.existsSync(path.join(target, ".complete"))) return target;
  const absent = path.join(fontCacheDir(), ".absent", dir);
  if (fs.existsSync(absent) || !fontFetchEnabled()) return null;
  const pending = shared.inFlight.get(dir);
  if (pending) return pending;
  const work = (async (): Promise<string | null> => {
    for (const licence of LICENCE_DIRS) {
      const base = `${SOURCE_BASE()}/${licence}/${dir}`;
      const meta = await fetchBytes(`${base}/METADATA.pb`);
      if (!meta) continue;
      const files = metadataFiles(meta.toString("utf8"), family);
      if (!files) continue;
      const part = `${target}.part-${process.pid}-${Date.now().toString(36)}`;
      fs.rmSync(part, { recursive: true, force: true });
      fs.mkdirSync(part, { recursive: true });
      try {
        for (const file of files) {
          const bytes = await fetchBytes(`${base}/${encodeURIComponent(file)}`);
          if (!bytes) throw new Error(`${family}: ${file} is listed but missing`);
          fs.writeFileSync(path.join(part, file), bytes);
        }
        fs.writeFileSync(path.join(part, ".complete"), `${licence}\n`);
        fs.rmSync(target, { recursive: true, force: true });
        fs.renameSync(part, target);
      } finally {
        fs.rmSync(part, { recursive: true, force: true });
      }
      return target;
    }
    fs.mkdirSync(path.dirname(absent), { recursive: true });
    fs.writeFileSync(absent, `${family}\n`);
    return null;
  })();
  shared.inFlight.set(dir, work);
  try {
    return await work;
  } catch {
    // The collection could not be reached. Not remembered: the next file tries again.
    return null;
  } finally {
    shared.inFlight.delete(dir);
  }
}

export interface FontFile {
  /** The name the file's text uses. */
  family: string;
  /** The family in the collection the file belongs to: the same name, or the open face standing in for it. */
  source: string;
  /** True for one fixed face that answers every weight and slant asked of its name (see FACE_NAMES). */
  pinned?: boolean;
  abs: string;
  filename: string;
  /** Weight range the file covers: one value for a static font, a range for a variable one. */
  weightMin: number;
  weightMax: number;
  italic: boolean;
}

function tableOffsets(buf: Buffer): Map<string, { offset: number; length: number }> {
  const out = new Map<string, { offset: number; length: number }>();
  if (buf.length < 12) return out;
  const count = buf.readUInt16BE(4);
  for (let i = 0; i < count; i++) {
    const rec = 12 + i * 16;
    if (rec + 16 > buf.length) break;
    out.set(buf.toString("latin1", rec, rec + 4), { offset: buf.readUInt32BE(rec + 8), length: buf.readUInt32BE(rec + 12) });
  }
  return out;
}

/** Weight and slant, read from the font file itself (OS/2 and fvar tables). */
export function fontTraits(buf: Buffer, filename = ""): { weightMin: number; weightMax: number; italic: boolean } {
  const tables = tableOffsets(buf);
  let weight = 400;
  let italic = /italic|oblique/i.test(filename);
  const os2 = tables.get("OS/2");
  if (os2 && os2.offset + 64 <= buf.length) {
    weight = buf.readUInt16BE(os2.offset + 4) || 400;
    italic = (buf.readUInt16BE(os2.offset + 62) & 1) === 1 || italic;
  }
  let weightMin = weight;
  let weightMax = weight;
  const fvar = tables.get("fvar");
  if (fvar && fvar.offset + 16 <= buf.length) {
    const axesAt = fvar.offset + buf.readUInt16BE(fvar.offset + 4);
    const axisCount = buf.readUInt16BE(fvar.offset + 8);
    const axisSize = buf.readUInt16BE(fvar.offset + 10);
    for (let i = 0; i < axisCount; i++) {
      const at = axesAt + i * axisSize;
      if (at + 20 > buf.length) break;
      if (buf.toString("latin1", at, at + 4) !== "wght") continue;
      weightMin = Math.round(buf.readInt32BE(at + 4) / 65536);
      weightMax = Math.round(buf.readInt32BE(at + 12) / 65536);
    }
  }
  return { weightMin, weightMax, italic };
}

export interface FontPlan {
  files: FontFile[];
  /** Families drawn in themselves, from the collection. */
  fetched: string[];
  /** Commercial families drawn in an open face of the same metrics. */
  stoodIn: { asked: string; used: string }[];
  /** Families that cannot be had. Hidden from the renderer so every machine falls the same way. */
  missing: string[];
}

/** Everything needed to draw text that names these families. */
export async function planFonts(families: string[]): Promise<FontPlan> {
  const plan: FontPlan = { files: [], fetched: [], stoodIn: [], missing: [] };
  const seen = new Set<string>();
  for (const family of families) {
    const key = family.trim().toLowerCase();
    if (!key || seen.has(key) || GENERIC.has(key)) continue;
    seen.add(key);
    const face = FACE_NAMES[key];
    const standIn = STAND_INS[key] ?? face?.standIn;
    const source = standIn ?? family;
    const dir = await familyDir(source);
    if (!dir) {
      plan.missing.push(family);
      continue;
    }
    const files = fs
      .readdirSync(dir)
      .filter((name) => /\.(ttf|otf)$/i.test(name))
      .sort()
      .map((filename) => {
        const abs = path.join(dir, filename);
        return { family, source, abs, filename, ...fontTraits(fs.readFileSync(abs), filename) };
      });
    if (face) {
      const made = await pinnedFace(files, face);
      if (!made) {
        plan.missing.push(family);
        continue;
      }
      plan.files.push(made);
    } else {
      plan.files.push(...files);
    }
    if (standIn) plan.stoodIn.push({ asked: family, used: standIn });
    else plan.fetched.push(family);
  }
  return plan;
}

const WEIGHT_NAMES: Record<number, string> = { 100: "Thin", 200: "ExtraLight", 300: "Light", 400: "Regular", 500: "Medium", 600: "SemiBold", 700: "Bold", 800: "ExtraBold", 900: "Black" };

/**
 * One fixed weight of a font file, kept in the cache. A variable font is cut at that
 * weight (its other axes at their defaults) and named as that member of its family.
 */
export async function fixedWeight(file: FontFile, weight: number): Promise<string> {
  const source = fs.readFileSync(file.abs);
  const axes = fontAxes(source);
  if (!axes.length) return file.abs;
  const wanted = Math.min(file.weightMax, Math.max(file.weightMin, weight));
  const filename = `${collectionDir(file.source)}-${wanted}${file.italic ? "-italic" : ""}-${file.filename.replace(/[^\w.-]+/g, "_").replace(/\.(ttf|otf)$/i, "")}.ttf`;
  const cached = path.join(fontCacheDir(), ".fixed", filename);
  if (!fs.existsSync(cached)) {
    const pinned = Object.fromEntries(axes.map((axis) => [axis.tag, axis.tag === "wght" ? wanted : axis.def]));
    const made = Buffer.from(await subsetFont(source, undefined, { targetFormat: "truetype", keepAllGlyphs: true, variationAxes: pinned }));
    writeFileAtomic(cached, renameFont(made, { family: file.source, bold: wanted === 700, italic: file.italic, weight: { value: wanted, name: WEIGHT_NAMES[wanted] ?? `W${wanted}` } }));
  }
  return cached;
}

/** The one face a PostScript-style name stands for, as a fixed file that answers every weight and slant. */
async function pinnedFace(files: FontFile[], face: { bold: boolean; italic: boolean }): Promise<FontFile | null> {
  const wanted = face.bold ? 700 : 400;
  const slanted = files.filter((file) => file.italic === face.italic);
  const pool = slanted.length ? slanted : files;
  const file = pool.find((row) => row.weightMin <= wanted && row.weightMax >= wanted) ?? pool.slice().sort((a, b) => Math.abs(a.weightMin - wanted) - Math.abs(b.weightMin - wanted))[0];
  if (!file) return null;
  const abs = await fixedWeight(file, wanted);
  return { ...file, abs, filename: path.basename(abs), weightMin: 1, weightMax: 1000, italic: file.italic, pinned: true };
}

/** The weights a piece of HTML, CSS or SVG asks for: regular and bold always, and every weight it names. */
export function requestedWeights(text: string): number[] {
  const found = new Set<number>([400, 700]);
  const take = (token: string) => {
    const word = token.toLowerCase();
    if (word === "bolder" || word === "lighter") for (const weight of [100, 900]) found.add(weight);
    else if (/^\d{1,4}$/.test(word) && Number(word) >= 1 && Number(word) <= 1000) found.add(Number(word));
  };
  for (const m of text.matchAll(/font-weight\s*[:=]\s*["']?\s*([a-z]+|\d{1,4})/gi)) take(m[1]!);
  for (const m of text.matchAll(/(?:^|[\s;{"'])font\s*:\s*([^;{}<>\n]+)/gi)) {
    for (const token of m[1]!.split(/\s+/)) {
      if (SIZE_TOKEN.test(token)) break;
      take(token);
    }
  }
  return [...found].sort((a, b) => a - b);
}

/**
 * @font-face rules for a PDF. The browser that prints a PDF embeds a variable font as
 * drawn shapes with no font name (a Type 3 font), so a variable font is given to it as
 * fixed files, one for each weight the document asks for. The PDF then holds real
 * fonts under their own names.
 */
export async function fixedFontFaceCss(plan: FontPlan, text: string): Promise<string> {
  const weights = requestedWeights(text);
  const slanted = /italic|oblique|<(?:i|em|cite|var|dfn|address)\b/i.test(text);
  const files: FontFile[] = [];
  for (const file of plan.files) {
    if (file.pinned || file.weightMin === file.weightMax) {
      files.push(file);
      continue;
    }
    if (file.italic && !slanted) continue;
    const inRange = [...new Set(weights.map((weight) => Math.min(file.weightMax, Math.max(file.weightMin, weight))))];
    for (const weight of inRange) {
      const abs = await fixedWeight(file, weight);
      files.push({ ...file, abs, filename: path.basename(abs), weightMin: weight, weightMax: weight });
    }
  }
  return fontFaceCss({ ...plan, files });
}

/** @font-face rules for a browser: the planned families from their files, and the missing ones hidden. */
export function fontFaceCss(plan: FontPlan): string {
  const quote = (name: string) => `"${name.replace(/["\\]/g, "\\$&")}"`;
  const rules = plan.files.flatMap((file) => {
    const format = /\.otf$/i.test(file.filename) ? "opentype" : "truetype";
    const weight = file.weightMin === file.weightMax ? `${file.weightMin}` : `${file.weightMin} ${file.weightMax}`;
    const face = (style: string) =>
      `@font-face{font-family:${quote(file.family)};src:url(data:font/${format === "opentype" ? "otf" : "ttf"};base64,${fs.readFileSync(file.abs).toString("base64")}) format("${format}");font-weight:${weight};font-style:${style};}`;
    // A pinned face answers both slants as it is, so the browser slants nothing itself.
    return file.pinned ? [face("normal"), face("italic")] : [face(file.italic ? "italic" : "normal")];
  });
  // A family defined with a source that cannot load hides an installed font of that name.
  for (const family of plan.missing) rules.push(`@font-face{font-family:${quote(family)};src:local("bench-no-such-font");}`);
  return rules.join("\n");
}

/** What was done about fonts, for the notes kept with a file. Null when every family was drawn in itself. */
export function fontNote(plan: FontPlan, renderer: string): string | null {
  const lines: string[] = [];
  if (plan.stoodIn.length === 1) lines.push(`${plan.stoodIn[0]!.asked} is not a free font; ${renderer} drew it in ${plan.stoodIn[0]!.used}, an open font with the same metrics.`);
  else if (plan.stoodIn.length) lines.push(`${plan.stoodIn.map((row) => row.asked).join(", ")} are not free fonts; ${renderer} drew them in open fonts with the same metrics (${plan.stoodIn.map((row) => `${row.asked} in ${row.used}`).join(", ")}).`);
  if (plan.missing.length) {
    const names = plan.missing.join(", ");
    lines.push(`${renderer} did not have ${names}: ${plan.missing.length === 1 ? "it is" : "they are"} not in the Google Fonts collection, or the collection could not be reached. That text was drawn in the next family the file lists, or in the renderer's default font where it lists none.`);
  }
  return lines.length ? lines.join(" ") : null;
}

export interface RendererFont {
  filename: string;
  data: Uint8Array;
}

/**
 * The planned fonts as files LibreOffice can use. LibreOffice finds a font by its family
 * name and takes a variable font at its default weight only (Montserrat came out Thin).
 * So a variable font is cut into a regular and a bold file, and a stand-in is given the
 * name the document asks for. A fetched family with fixed-weight files goes in as it is.
 */
export async function officeFonts(plan: FontPlan): Promise<RendererFont[]> {
  const out: RendererFont[] = [];
  const dir = path.join(fontCacheDir(), ".office");
  const standIns = new Set(plan.stoodIn.map((row) => row.asked.toLowerCase()));
  for (const file of plan.files) {
    // A face named by its PostScript name belongs to an SVG, not to an Office file.
    if (file.pinned) continue;
    const safe = `${collectionDir(file.family)}-${file.filename.replace(/[^\w.-]+/g, "_")}`;
    const standIn = standIns.has(file.family.toLowerCase());
    let bytes: Buffer | null = null;
    const source = () => (bytes ??= fs.readFileSync(file.abs));
    const variable = file.weightMin !== file.weightMax || fontAxes(source()).length > 0;
    if (!variable && !standIn) {
      out.push({ filename: `bench-${safe}`, data: new Uint8Array(source()) });
      continue;
    }
    for (const bold of [false, true]) {
      const wanted = bold ? 700 : 400;
      if (!variable && !(bold ? file.weightMin >= 600 && file.weightMin <= 700 : file.weightMin === 400)) continue;
      if (variable && bold && file.weightMax < 600) continue;
      if (variable && !bold && file.weightMin > 500) continue;
      const filename = `bench-${bold ? "bold" : "regular"}${file.italic ? "-italic" : ""}-${safe.replace(/\.(ttf|otf)$/i, "")}.ttf`;
      const cached = path.join(dir, filename);
      if (!fs.existsSync(cached)) {
        let made: Buffer = source();
        if (variable) {
          const axes = Object.fromEntries(fontAxes(made).map((axis) => [axis.tag, axis.tag === "wght" ? Math.min(axis.max, Math.max(axis.min, wanted)) : axis.def]));
          made = Buffer.from(await subsetFont(made, undefined, { targetFormat: "truetype", keepAllGlyphs: true, variationAxes: axes }));
        }
        writeFileAtomic(cached, renameFont(made, { family: file.family, bold, italic: file.italic }));
      }
      out.push({ filename, data: new Uint8Array(fs.readFileSync(cached)) });
    }
  }
  return out;
}
