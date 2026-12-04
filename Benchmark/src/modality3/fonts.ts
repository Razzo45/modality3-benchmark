/**
 * A font for a program: font(family, { weight, italic }).
 *
 * The rule, in this order, and the first place that has the family is used:
 *   1. What the platform already has: the fonts installed on this machine, and the families
 *      it has fetched before.
 *   2. A font file attached to the task.
 *   3. The Google Fonts collection: the family is looked up by name, downloaded and kept.
 * When none of the three has the family, the run stops, and the reason given is the font
 * alone: it is not the tested model's failure and not a failed program.
 *
 * The file is copied into the program's working folder, under fonts/, so the program, the
 * Craft programs and every package can read it from one place. A variable font is cut to
 * the one weight asked for, because most PDF and office writers embed only fixed fonts.
 */
import fs from "node:fs";
import path from "node:path";
import { familyDir, fixedWeight, fontCacheDir, fontTraits, collectionDir, type FontFile } from "@/media/fonts";

export class FontUnavailableError extends Error {
  constructor(public readonly family: string) {
    super(
      `The font "${family}" could not be had. It is not installed on this machine, it is not among the task's attached files, and the Google Fonts collection has no family of that name or could not be reached. The run stops for this reason alone.`,
    );
    this.name = "FontUnavailableError";
  }
}

const WEIGHTS: Record<string, number> = {
  thin: 100, hairline: 100, extralight: 200, ultralight: 200, light: 300, regular: 400, normal: 400, book: 400, roman: 400,
  medium: 500, semibold: 600, demibold: 600, bold: 700, extrabold: 800, ultrabold: 800, black: 900, heavy: 900,
};
const WEIGHT_NAMES: Record<number, string> = { 100: "Thin", 200: "ExtraLight", 300: "Light", 400: "Regular", 500: "Medium", 600: "SemiBold", 700: "Bold", 800: "ExtraBold", 900: "Black" };

export function weightOf(value: unknown): number {
  if (typeof value === "number" && value >= 1 && value <= 1000) return Math.round(value);
  const word = String(value ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (/^\d{1,4}$/.test(word)) return Math.min(1000, Math.max(1, Number(word)));
  return WEIGHTS[word] ?? 400;
}

/** The family a font file says it belongs to (name table: the typographic family, else the family), or null. */
export function familyOfFont(file: string): string | null {
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return null;
  }
  try {
    const head = Buffer.alloc(12);
    if (fs.readSync(fd, head, 0, 12, 0) < 12) return null;
    const count = head.readUInt16BE(4);
    if (count > 200) return null;
    const dir = Buffer.alloc(count * 16);
    fs.readSync(fd, dir, 0, dir.length, 12);
    for (let i = 0; i < count; i += 1) {
      if (dir.toString("latin1", i * 16, i * 16 + 4) !== "name") continue;
      const length = Math.min(dir.readUInt32BE(i * 16 + 12), 2 * 1024 * 1024);
      const table = Buffer.alloc(length);
      fs.readSync(fd, table, 0, length, dir.readUInt32BE(i * 16 + 8));
      const records = table.readUInt16BE(2);
      const strings = table.readUInt16BE(4);
      const found: Record<number, string> = {};
      for (let r = 0; r < records; r += 1) {
        const at = 6 + r * 12;
        if (at + 12 > table.length) break;
        const platform = table.readUInt16BE(at);
        const nameId = table.readUInt16BE(at + 6);
        if (nameId !== 1 && nameId !== 16) continue;
        const bytes = table.subarray(strings + table.readUInt16BE(at + 10), strings + table.readUInt16BE(at + 10) + table.readUInt16BE(at + 8));
        // Windows and Unicode names are UTF-16, big end first. A Macintosh name is one byte a letter.
        const text = platform === 1 ? bytes.toString("latin1") : Buffer.from(bytes).swap16().toString("utf16le");
        if (text && (platform === 3 || found[nameId] === undefined)) found[nameId] = text;
      }
      return found[16] ?? found[1] ?? null;
    }
    return null;
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

const key = (family: string) => collectionDir(family);

function fontFilesIn(dir: string, depth = 3): string[] {
  const out: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth > 0) out.push(...fontFilesIn(abs, depth - 1));
    } else if (/\.(ttf|otf)$/i.test(entry.name)) out.push(abs);
  }
  return out;
}

/** The fonts installed on this machine, by family. Read once. BENCH_FONT_DIRS replaces the system folders (tests use it). */
export function machineFontDirs(): string[] {
  const set = process.env.BENCH_FONT_DIRS;
  if (set !== undefined) return set.split(path.delimiter).filter(Boolean);
  if (process.platform === "win32") return [path.join(process.env.WINDIR || "C:\\Windows", "Fonts"), path.join(process.env.LOCALAPPDATA || "", "Microsoft", "Windows", "Fonts")];
  return ["/usr/share/fonts", "/usr/local/share/fonts", "/System/Library/Fonts", "/Library/Fonts", path.join(process.env.HOME || "", ".fonts"), path.join(process.env.HOME || "", "Library", "Fonts")];
}

const indexes = new Map<string, Map<string, string[]>>();
function familiesIn(dirs: string[]): Map<string, string[]> {
  const id = dirs.join(path.delimiter);
  const known = indexes.get(id);
  if (known) return known;
  const index = new Map<string, string[]>();
  for (const dir of dirs) {
    for (const file of fontFilesIn(dir)) {
      const family = familyOfFont(file);
      if (!family) continue;
      const list = index.get(key(family)) ?? [];
      list.push(file);
      index.set(key(family), list);
    }
  }
  indexes.set(id, index);
  return index;
}

const describe = (family: string, files: string[]): FontFile[] =>
  files.map((abs) => ({ family, source: family, abs, filename: path.basename(abs), ...fontTraits(fs.readFileSync(abs), path.basename(abs)) }));

/** The face of a family nearest to what was asked: the slant first, then a file that covers the weight, then the nearest weight. */
function nearest(files: FontFile[], weight: number, italic: boolean): FontFile | null {
  const slanted = files.filter((file) => file.italic === italic);
  const pool = slanted.length ? slanted : files;
  const distance = (file: FontFile) => (weight < file.weightMin ? file.weightMin - weight : weight > file.weightMax ? weight - file.weightMax : 0);
  return pool.slice().sort((a, b) => distance(a) - distance(b) || a.filename.localeCompare(b.filename))[0] ?? null;
}

export interface FontAnswer {
  /** The font file, inside the working folder. */
  file: string;
  family: string;
  /** The weight and slant of the file that was found, which is the nearest the family has to what was asked. */
  weight: number;
  italic: boolean;
  /** Where it came from: "this machine", "the task's attached files" or "Google Fonts". */
  from: string;
}

export async function resolveFont(family: string, options: { weight?: unknown; italic?: unknown }, ctx: { workDir: string; inputsDir: string }): Promise<FontAnswer> {
  const name = String(family ?? "").trim();
  if (!name || !key(name)) throw new Error("font(family, { weight, italic }): give the family's name, such as \"IBM Plex Sans\".");
  const weight = weightOf(options?.weight);
  const italic = Boolean(options?.italic);

  let files: FontFile[] = [];
  let from = "";
  // 1. What the platform already has: this machine's installed fonts, then a family fetched before.
  const installed = familiesIn(machineFontDirs()).get(key(name));
  const kept = path.join(fontCacheDir(), key(name));
  if (installed?.length) [files, from] = [describe(name, installed), "this machine"];
  else if (fs.existsSync(path.join(kept, ".complete"))) [files, from] = [describe(name, fontFilesIn(kept, 0)), "Google Fonts"];
  // 2. A font file attached to the task.
  if (!files.length) {
    const attached = fontFilesIn(ctx.inputsDir, 2).filter((file) => key(familyOfFont(file) ?? "") === key(name));
    if (attached.length) [files, from] = [describe(name, attached), "the task's attached files"];
  }
  // 3. The Google Fonts collection.
  if (!files.length) {
    const dir = await familyDir(name);
    if (dir) [files, from] = [describe(name, fontFilesIn(dir, 0)), "Google Fonts"];
  }
  const face = nearest(files, weight, italic);
  if (!face) throw new FontUnavailableError(name);

  // A variable font is cut to the one weight asked for. A fixed font is used as it is.
  const variable = face.weightMin !== face.weightMax;
  const got = variable ? Math.min(face.weightMax, Math.max(face.weightMin, weight)) : face.weightMin;
  const source = variable ? await fixedWeight(face, got) : face.abs;
  const ext = path.extname(source).toLowerCase() || ".ttf";
  const target = path.join(ctx.workDir, "fonts", `${name.replace(/[^A-Za-z0-9]+/g, "")}-${WEIGHT_NAMES[got] ?? `W${got}`}${face.italic ? "Italic" : ""}${ext}`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (!fs.existsSync(target) || fs.statSync(target).size !== fs.statSync(source).size) fs.copyFileSync(source, target);
  return { file: target, family: name, weight: got, italic: face.italic, from };
}
