/**
 * Modality 3: the tested model does the task by writing a Node program.
 *
 * A turn has a fixed shape, so every model gets the same number of chances:
 *   turn 1        the plan (JSON), then one program
 *   later turns   the inspection of its delivered files (JSON: FINAL or REVISE), then one program
 * The reply carries the work: text files as themselves, between marker lines, written to disk
 * byte for byte, and one program for whatever needs code. Nothing the model writes into a file
 * passes through a quoting layer of the platform's.
 * A reply whose program stops with an error, that leaves nothing to deliver, or whose page does
 * not open cleanly in the browser, is shown to the model once and may be corrected once. That is the same allowance the composition loop gives a
 * reply that cannot be built. A reply cut off at the output limit is continued; that is the
 * same reply, not another chance.
 *
 * What is in the working folder's `deliverables` folder when the turn ends is copied into the
 * turn folder, opened and shown back on the next turn, exactly like a file the composition
 * loop built. The locked checks, the call log, retry, FINAL and judging are run.ts's.
 * Every step leaves its reply and its result on disk and is skipped when they are there.
 */
import fs from "node:fs";
import path from "node:path";
import JSZip from "jszip";
import sharp from "sharp";
import { z } from "zod";
import { GeneratorError, type MediaMaker } from "@/generators/media";
import { IMAGE_GENERATOR, SPEECH_GENERATOR, VIDEO_GENERATOR } from "@/generators/settings";
import { findFfmpeg, findFfprobe } from "@/media/ffmpeg";
import { FontUnavailableError, resolveFont } from "@/modality3/fonts";
import { resolveProfile } from "@/modality3/profiles";
import { craftCall, searchCraft, type CraftContext, type CraftSession } from "@/modality3/craft";
import { MAX_LOOKUPS, programSystem } from "@/modality3/instructions";
import { opensAs } from "@/modality3/opens";
import { FatalHelperError, runProgram, type HelperMessage, type ProgramResult } from "@/modality3/sandbox";
import type { Part, Turn } from "@/providers/types";
import { extractJsonObject, readJson, sha256, writeFileAtomic, writeJson } from "@/util";
import type { PreparedFile } from "@/views/prepare";
import { execFile } from "node:child_process";
import { viewToParts, type Criterion } from "./prompts";
import type { BuiltRecord } from "./store";

/** What run.ts lends this file: the task, and the run's own way of calling the model and recording a turn. */
export interface ProgramKit {
  /** The task's folder inside the run. */
  dir: string;
  turnDir(turn: number): string;
  turnsAllowed: number;
  /** The folder with the task's attached files, or "" when there are none. */
  inputsDir: string;
  media: MediaMaker;
  signal: AbortSignal;
  setStep(text: string): void;
  /** One reply from the tested model, read by `use`. A reply `use` throws on is sent back once for repair. */
  call<T>(opts: { turn: number; step: "plan" | "revise"; phase: "plan" | "build"; stem: string; label: string; system: string; turns: Turn[]; use: (reply: string) => T }): Promise<T>;
  /** One reply that is a program's text, not JSON. Continued when it is cut off, and never parsed. */
  callText(opts: { turn: number; stem: string; label: string; system: string; turns: Turn[]; continueText: string; stitch: (soFar: string, next: string) => string }): Promise<string>;
  view(file: BuiltRecord): Promise<PreparedFile>;
  /** Opens the turn's files, saves what the model will be shown, and writes built.json. */
  recordTurn(turn: number, files: BuiltRecord[]): Promise<void>;
  builtAt(turn: number): BuiltRecord[] | null;
  /** Stops the run when a generator failed for a reason the model cannot fix. Otherwise throws the error again. */
  generatorStop(turn: number, error: unknown): never;
  /** Stops the run with a message for the run page. */
  stop(info: { kind: string; message: string; help: string; turn: number }): never;
}

export interface ProgramOutcome {
  turn: number;
  status: "FINAL" | "REVISE";
  /** True when the model said its files stay as they are. The task ends. */
  final: boolean;
  /** Programs run this turn. The run page's word for this field is "edits". */
  edits: number;
  rebuilt: boolean;
  note: string | null;
}

const text = (value: string): Part => ({ type: "text", text: value });

const lookupSchema = z.array(z.object({ engine: z.string(), search: z.string() })).optional();
const planSchema = z.object({ deliverables: z.array(z.object({ filename: z.string().min(1) }).passthrough()).min(1), lookups: lookupSchema });
const inspectSchema = z.object({
  assessment: z.object({ criteria: z.array(z.object({ id: z.string(), met: z.boolean(), note: z.string().optional() })).min(1), all_met: z.boolean().optional() }),
  status: z.enum(["FINAL", "REVISE"]),
  lookups: lookupSchema,
});

/** One reply of a turn, as it is kept: what the model wrote and what it was told happened. */
interface ProgramFile {
  /** The whole reply: its file blocks and its program. */
  program: string;
  /** The files the reply carried as themselves, as paths in the working folder. */
  wrote?: { path: string; bytes: number }[];
  /** The files the reply changed with edit blocks. */
  edited?: { path: string; changes: number }[];
  /** What the browser reported for a delivered page: console errors, or that it could not be opened. */
  pageProblems?: string[];
  result: string;
  /** What the model was told after it: the result, and on a failure the offer of one corrected program. */
  told: string;
  exitCode: number | null;
  timedOut: boolean;
  seconds: number;
  /** True when the program stopped with an error, ran too long, left nothing to deliver, or a delivered page did not open cleanly. */
  failed: boolean;
}

const workDir = (kit: ProgramKit) => path.join(kit.dir, "work");
const deliverablesDir = (kit: ProgramKit) => path.join(workDir(kit), "deliverables");

function inside(file: string, root: string): boolean {
  if (!root) return false;
  const resolved = path.resolve(file);
  const base = path.resolve(root);
  const [a, b] = process.platform === "win32" ? [resolved.toLowerCase(), base.toLowerCase()] : [resolved, base];
  return a === b || a.startsWith(`${b}${path.sep}`);
}

function walk(dir: string, base = dir): string[] {
  if (!fs.existsSync(dir)) return [];
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...walk(abs, base));
    else if (entry.isFile()) found.push(path.relative(base, abs).replace(/\\/g, "/"));
  }
  return found.sort();
}

const KINDS: Record<string, string> = {
  pptx: "pptx", pdf: "pdf", docx: "docx", html: "html", htm: "html", svg: "svg",
  png: "image", jpg: "image", jpeg: "image", webp: "image", gif: "image", tif: "image", tiff: "image",
  mp4: "video", mov: "video", webm: "video", mp3: "audio", wav: "audio", m4a: "audio", ogg: "audio",
};
const extOf = (name: string) => name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? "";
const kindOf = (name: string) => KINDS[extOf(name)] ?? (extOf(name) || "file");

function hashes(kit: ProgramKit): Map<string, string> {
  const dir = deliverablesDir(kit);
  return new Map(walk(dir).map((name) => [name, sha256(fs.readFileSync(path.join(dir, name)))]));
}

async function pixelSize(file: string): Promise<string> {
  if (kindOf(file) !== "image") return "";
  try {
    const meta = await sharp(file, { limitInputPixels: false }).metadata();
    return meta.width && meta.height ? `  ${meta.width} x ${meta.height} px` : "";
  } catch {
    return "  (could not be read as a picture)";
  }
}

const count = (n: number) => n.toLocaleString("en-GB");

function tail(value: string, limit: number): string {
  const trimmed = value.replace(/\s+$/, "");
  if (!trimmed) return "(nothing)";
  return trimmed.length > limit ? `[... the first ${count(trimmed.length - limit)} characters are left out ...]\n${trimmed.slice(-limit)}` : trimmed;
}

/** What the model is told after a program: what happened, and what is in its folders now. */
async function resultText(kit: ProgramKit, ran: ProgramResult, before: Map<string, string>, wrote: { path: string; bytes: number }[], hadProgram: boolean, edited: { path: string; changes: number }[] = []): Promise<string> {
  const dir = deliverablesDir(kit);
  const after = hashes(kit);
  const status = ran.timedOut
    ? `stopped by the platform: it ran longer than a program may (${Math.round(ran.seconds)} s)`
    : ran.exitCode === 0
      ? "0 (the program ran to its end)"
      : `${ran.exitCode ?? "none"} (the program stopped with an error)`;
  const lines = ["RESULT OF YOUR REPLY", "", "FILES WRITTEN FROM YOUR REPLY, as you sent them:", ...(wrote.length ? wrote.map((file) => `  ${file.path}  ${count(file.bytes)} bytes`) : ["  (none)"]), ""];
  if (edited.length) lines.push("EDITS APPLIED:", ...edited.map((file) => `  ${file.path}  ${file.changes} change${file.changes === 1 ? "" : "s"}`), "");
  if (hadProgram) lines.push("PROGRAM", `Exit status: ${status}`, `Ran for ${ran.seconds} s`, "", "PRINTED (stdout):", tail(ran.stdout, 8000), "", "ERRORS (stderr):", tail(ran.stderr, 8000), "");
  else if (ran.exitCode !== 0) lines.push("PROBLEM:", tail(ran.stderr, 8000), "");
  else lines.push("PROGRAM: none in this reply.", "");
  lines.push("FILES IN DELIVERABLES NOW:");
  if (!after.size) lines.push("  (none)");
  for (const [name, hash] of after) {
    const abs = path.join(dir, name);
    const change = !before.has(name) ? "new" : before.get(name) === hash ? "unchanged" : "changed";
    lines.push(`  ${name}  ${count(fs.statSync(abs).size)} bytes${await pixelSize(abs)}  (${change} by this reply)`);
  }
  for (const name of before.keys()) if (!after.has(name)) lines.push(`  ${name}  (removed by this reply)`);
  const others = walk(workDir(kit)).filter((name) => !name.startsWith("deliverables/"));
  lines.push("", `OTHER FILES IN THE WORKING FOLDER: ${others.length ? "" : "(none)"}`);
  for (const name of others.slice(0, 40)) lines.push(`  ${name}  ${count(fs.statSync(path.join(workDir(kit), name)).size)} bytes`);
  if (others.length > 40) lines.push(`  ... and ${others.length - 40} more`);
  return lines.join("\n");
}

/* ---- helpers a program may call ---- */

const str = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value : null);

function refList(kit: ProgramKit, value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error("references is a list of picture files");
  return value.map((item) => {
    const file = path.resolve(workDir(kit), String(item));
    if (!inside(file, workDir(kit)) && !inside(file, kit.inputsDir)) throw new Error(`reference "${item}" is outside the working folder and the attached files`);
    if (!fs.existsSync(file)) throw new Error(`reference "${item}" does not exist`);
    return file;
  });
}

function oneOf(name: string, value: unknown, allowed: readonly string[]): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (!allowed.includes(String(value))) throw new Error(`${name} is one of ${allowed.join(", ")}. "${String(value)}" is not.`);
  return String(value);
}

async function mediaHelper(kit: ProgramKit, message: HelperMessage, turn: number, step: number): Promise<unknown> {
  const options = (message.options ?? {}) as Record<string, unknown>;
  const saveAs = String(message.saveAs ?? "");
  if (!saveAs || !inside(saveAs, workDir(kit))) throw new Error("the second argument is the path to save to, inside the working folder");
  const use = { turn, where: `program ${step}: ${path.basename(saveAs)}` };
  let made: string;
  try {
    if (message.kind === "image") {
      const prompt = str(options.prompt);
      if (!prompt) throw new Error("generateImage needs a prompt");
      made = await kit.media.image({ prompt, aspect: oneOf("aspect", options.aspect, IMAGE_GENERATOR.aspects), background: oneOf("background", options.background, ["transparent", "opaque"]) as "transparent" | "opaque" | null, references: refList(kit, options.references) }, use);
    } else if (message.kind === "video") {
      const prompt = str(options.prompt);
      if (!prompt) throw new Error("generateVideo needs a prompt");
      const seconds = options.duration_sec === undefined || options.duration_sec === null ? null : Number(options.duration_sec);
      if (seconds !== null && (!Number.isInteger(seconds) || seconds < 2 || seconds > 30)) throw new Error("duration_sec is a whole number from 2 to 30");
      made = await kit.media.video({ prompt, durationSec: seconds, aspect: oneOf("aspect", options.aspect, VIDEO_GENERATOR.aspects), resolution: oneOf("resolution", options.resolution, VIDEO_GENERATOR.resolutions), references: refList(kit, options.references) }, use);
    } else {
      const line = str(options.text);
      if (!line) throw new Error("generateSpeech needs text");
      const voice = oneOf("voice", options.voice, SPEECH_GENERATOR.voices);
      if (!voice) throw new Error(`generateSpeech needs a voice, one of ${SPEECH_GENERATOR.voices.join(", ")}`);
      made = await kit.media.speech({ text: line, voice, format: oneOf("format", options.format, ["mp3", "pcm"]) }, use);
    }
  } catch (error) {
    if (error instanceof GeneratorError && error.kind === "platform") throw new FatalHelperError(error);
    throw error;
  }
  const ext = path.extname(made);
  const dest = ext && path.extname(saveAs).toLowerCase() !== ext.toLowerCase() ? `${saveAs.slice(0, saveAs.length - path.extname(saveAs).length)}${ext}` : saveAs;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(made, dest);
  return { file: dest, bytes: fs.statSync(dest).size };
}

function ffmpegHelper(kit: ProgramKit, message: HelperMessage): Promise<unknown> {
  const program = message.program === "ffprobe" ? "ffprobe" : "ffmpeg";
  if (!Array.isArray(message.args) || message.args.some((item) => typeof item !== "string" && typeof item !== "number")) throw new Error(`${program} takes a list of arguments`);
  const args = message.args.map(String);
  for (const arg of args) {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(arg)) throw new Error(`${program}: "${arg}" is a network address. The network is not available.`);
    if (path.isAbsolute(arg) && !inside(arg, workDir(kit)) && !inside(arg, kit.inputsDir)) throw new Error(`${program}: "${arg}" is outside the working folder and the attached files`);
  }
  const choice = program === "ffmpeg" ? findFfmpeg() : findFfprobe();
  if (!choice.path) throw new FatalHelperError(new Error(choice.problem ?? `${program} is not available.`));
  const full = program === "ffmpeg" ? ["-hide_banner", "-nostdin", "-y", ...args] : args;
  return new Promise((resolve, reject) => {
    execFile(choice.path!, full, { cwd: workDir(kit), maxBuffer: 64 * 1024 * 1024, windowsHide: true, timeout: 30 * 60_000, signal: kit.signal }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${program} failed: ${tail(String(stderr || error.message), 3000)}`));
      else resolve({ stdout: tail(String(stdout), 60_000), stderr: tail(String(stderr), 4000) });
    });
  });
}

/* ---- one program ---- */

async function runStep(kit: ProgramKit, turn: number, step: number, code: string): Promise<ProgramResult> {
  const sessions = new Map<number, CraftSession>();
  const craftContext: CraftContext = { workDir: workDir(kit), inputsDir: kit.inputsDir, readRoots: [], signal: kit.signal };
  const handle = async (message: HelperMessage): Promise<unknown> => {
    if (message.type === "craft") {
      const id = Number(message.session);
      const engine = String(message.engine);
      let session = sessions.get(id);
      if (!session) {
        session = { engine, out: String(message.out ?? ""), commands: [] };
        sessions.set(id, session);
      }
      return craftCall(session, String(message.command), (message.params ?? {}) as Record<string, unknown>, craftContext);
    }
    if (message.type === "craft-commands") return searchCraft(String(message.engine), String(message.search ?? ""));
    if (message.type === "media") return mediaHelper(kit, message, turn, step);
    if (message.type === "ffmpeg") return ffmpegHelper(kit, message);
    if (message.type === "profile") return resolveProfile(message.space, { workDir: workDir(kit), inputsDir: kit.inputsDir });
    if (message.type === "font") {
      // A font nobody can get is not the model's failure: it ends the program and stops the run with that reason.
      return resolveFont(String(message.family ?? ""), (message.options ?? {}) as { weight?: unknown; italic?: unknown }, { workDir: workDir(kit), inputsDir: kit.inputsDir }).catch((error) => {
        throw error instanceof FontUnavailableError ? new FatalHelperError(error) : error;
      });
    }
    throw new Error(`unknown helper "${message.type}"`);
  };
  try {
    const ran = await runProgram({
      code,
      workDir: workDir(kit),
      inputsDir: kit.inputsDir,
      programFile: path.join(workDir(kit), ".programs", `turn-${turn}-program-${step}.cjs`),
      handle,
      signal: kit.signal,
    });
    return ran;
  } catch (error) {
    if (kit.signal.aborted) throw error;
    return kit.generatorStop(turn, error);
  }
}

/* ---- the files a turn delivers ---- */

async function zipFolder(dir: string, dest: string): Promise<void> {
  const zip = new JSZip();
  for (const name of walk(dir)) zip.file(name, fs.readFileSync(path.join(dir, name)));
  fs.writeFileSync(dest, await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }));
}

/** Copy DELIVERABLES into the turn folder and list what was delivered. A folder with an index.html is one website. */
async function snapshot(kit: ProgramKit, turn: number): Promise<BuiltRecord[]> {
  const out = path.join(kit.turnDir(turn), "out");
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  fs.cpSync(deliverablesDir(kit), out, { recursive: true, filter: (source) => !path.basename(source).startsWith(".") || source === deliverablesDir(kit) });
  const rel = (abs: string) => path.relative(kit.dir, abs).replace(/\\/g, "/");
  const records: BuiltRecord[] = [];
  const add = (filename: string, abs: string, site?: { folder: string; entry: string }) => {
    const bytes = fs.readFileSync(abs);
    records.push({
      id: `file-${records.length + 1}`,
      kind: site ? "html" : kindOf(filename),
      filename,
      path: rel(abs),
      folder: site ? rel(site.folder) : null,
      entry: site ? site.entry : null,
      bytes: bytes.byteLength,
      sha256: sha256(bytes),
    });
  };
  for (const entry of fs.readdirSync(out, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith(".")) continue;
    const abs = path.join(out, entry.name);
    if (entry.isFile()) {
      add(entry.name, abs, kindOf(entry.name) === "html" ? { folder: out, entry: entry.name } : undefined);
    } else if (entry.isDirectory()) {
      if (fs.existsSync(path.join(abs, "index.html"))) {
        const zipped = path.join(kit.turnDir(turn), "zipped", `${entry.name}.zip`);
        fs.mkdirSync(path.dirname(zipped), { recursive: true });
        await zipFolder(abs, zipped);
        add(`${entry.name}.zip`, zipped, { folder: abs, entry: "index.html" });
      } else {
        for (const name of walk(abs)) add(`${entry.name}/${name}`, path.join(abs, name));
      }
    }
  }
  return records;
}

/* ---- the conversation ---- */

const checksText = (criteria: Criterion[]) => `YOUR CHECKS (locked):\n${criteria.map((row) => `${row.id}. ${row.check}`).join("\n")}`;
const LOOKUPS_SHAPE = `"lookups":[{"engine":"<a Craft program>","search":"<a few words>"}]`;

function planAsk(kit: ProgramKit, criteria: Criterion[]): string {
  const attached = kit.inputsDir && fs.existsSync(kit.inputsDir) ? fs.readdirSync(kit.inputsDir).filter((name) => !name.startsWith(".")) : [];
  const folders = `Your working folder is empty. DELIVERABLES is its "deliverables" folder. ${attached.length ? `INPUTS holds the attached files: ${attached.join(", ")}.` : "The task has no attached files."}`;
  return `${checksText(criteria)}\n\nThis is turn 1 of ${kit.turnsAllowed}. ${folders}\n\nFirst, your plan. Decide which files you will deliver and how you will make each one: which packages, helpers or Craft programs, in what order, and what the program will check. Think it through now; the reply that follows should only have to carry it out.\nReply with JSON only:\n{"deliverables":[{"filename":"<the file's name>","how":"<how you will make it and check it>"}],${LOOKUPS_SHAPE}}\n"lookups" is only for Craft commands you mean to use; leave it out otherwise. Do not send the work in this reply.`;
}

function inspectAsk(kit: ProgramKit, turn: number, criteria: Criterion[]): string {
  const last = turn === kit.turnsAllowed ? " This is the last turn: what is in DELIVERABLES when it ends is what is judged." : "";
  return `${checksText(criteria)}\n\nThis is turn ${turn} of ${kit.turnsAllowed}.${last} Above are the files you have delivered, as they look when opened. Hold each against your checks.\nReply with JSON only:\n{"assessment":{"criteria":[{"id":"c1","met":true,"note":"<what you saw>"}],"all_met":true},"status":"FINAL"|"REVISE",${LOOKUPS_SHAPE}}\n"assessment" has one item per check, judged from the files as shown. "FINAL": the files stay exactly as they are and the task ends. "REVISE": you will next send one reply that changes them; say in the notes what it must change. Change a file with an edit block, which touches only the lines you name and leaves everything else exactly as it is; send a whole file again only when most of it must change. "lookups" is only for Craft commands your program will use. Do not send the work in this reply.`;
}

const PROGRAM_ASK = "Now do the work. Reply with your files and your program in the block format, and nothing outside the blocks: no JSON, no markdown fence.";
const CONTINUE_PROGRAM = "Your previous message stopped early. Continue it from its exact last character. Output only the missing rest: do not repeat what you already wrote, do not start a block again, and do not add a fence or a comment about continuing.";

function fixAsk(result: string, why: string): string {
  return `${result}\n\n${why} Your files are shown below as they open now. Look at them and at what was reported, and decide what has to change. You may send one corrected reply. It is the last one this turn. The working folder is as your first reply left it, so send only what must change: an edit block changes the lines that are wrong and leaves the rest of the file as it is. Reply in the block format only.`;
}

/* ---- the reply: files as themselves, and one program ---- */

export interface Delivery {
  /** Text files to write, each with a path inside the working folder and its content exactly as sent. */
  files: { path: string; content: string }[];
  /** Changes to files that exist: each finds one stretch of a file's text and puts another in its place. */
  edits: { path: string; changes: { find: string; replace: string }[] }[];
  /** The program to run after the files are written and changed, or null when the reply has none. */
  program: string | null;
}

const FILE_START = /^={3,}\s*FILE:\s*(.+?)\s*={3,}\s*$/i;
const FILE_END = /^={3,}\s*END FILE\s*={3,}\s*$/i;
const EDIT_START = /^={3,}\s*EDIT:\s*(.+?)\s*={3,}\s*$/i;
const EDIT_END = /^={3,}\s*END EDIT\s*={3,}\s*$/i;
const FIND_LINE = /^<{5,}\s*FIND\s*$/i;
const REPLACE_LINE = /^={5,}\s*REPLACE\s*$/i;
const CHANGE_END = /^>{5,}\s*END\s*$/i;
const PROGRAM_START = /^={3,}\s*PROGRAM\s*={3,}\s*$/i;
const PROGRAM_END = /^={3,}\s*END PROGRAM\s*={3,}\s*$/i;

/**
 * Read a reply into its blocks. What stands between a block's two marker lines is taken character
 * for character. A reply with no marker line at all is one program, as a whole.
 */
export function parseDelivery(reply: string): Delivery {
  const lines = reply.split("\n");
  if (!lines.some((line) => FILE_START.test(line.trimEnd()) || PROGRAM_START.test(line.trimEnd()) || EDIT_START.test(line.trimEnd()))) return { files: [], edits: [], program: programOf(reply) || null };
  const files: Delivery["files"] = [];
  const edits: Delivery["edits"] = [];
  let program: string | null = null;
  type Open =
    | { kind: "file"; path: string; body: string[] }
    | { kind: "program"; body: string[] }
    | { kind: "edit"; path: string; changes: { find: string; replace: string }[]; find: string[] | null; replace: string[] | null };
  let open: Open | null = null;
  const unquote = (name: string) => name.replace(/^["'`]|["'`]$/g, "");
  // The text of a change is its lines without their carriage returns, so it matches a file whatever line break the reply used.
  const body = (rows: string[]) => rows.map((row) => row.replace(/\r$/, "")).join("\n");
  const closeChange = () => {
    if (open?.kind !== "edit" || !open.find) return;
    open.changes.push({ find: body(open.find), replace: body(open.replace ?? []) });
    open.find = null;
    open.replace = null;
  };
  const close = () => {
    if (!open) return;
    if (open.kind === "file") {
      // Every line of the block is a line of the file, line break included, so the file ends with the line break its last line had.
      files.push({ path: open.path, content: open.body.length ? `${open.body.join("\n")}\n` : "" });
    } else if (open.kind === "program") {
      program = [program, open.body.join("\n")].filter((part) => part !== null).join("\n");
    } else {
      closeChange();
      edits.push({ path: open.path, changes: open.changes });
    }
    open = null;
  };
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (open?.kind === "program") {
      if (PROGRAM_END.test(line)) close();
      else open.body.push(raw);
      continue;
    }
    if (open?.kind === "edit") {
      if (EDIT_END.test(line)) close();
      else if (FIND_LINE.test(line)) {
        closeChange();
        open.find = [];
      } else if (open.find && !open.replace && REPLACE_LINE.test(line)) open.replace = [];
      else if (open.find && CHANGE_END.test(line)) closeChange();
      else if (open.replace) open.replace.push(raw);
      else if (open.find) open.find.push(raw);
      continue;
    }
    const file = line.match(FILE_START);
    const edit = line.match(EDIT_START);
    if (file) {
      // A block that was not closed ends where the next one starts.
      close();
      open = { kind: "file", path: unquote(file[1]!), body: [] };
    } else if (edit) {
      close();
      open = { kind: "edit", path: unquote(edit[1]!), changes: [], find: null, replace: null };
    } else if (PROGRAM_START.test(line)) {
      close();
      open = { kind: "program", body: [] };
    } else if (open && FILE_END.test(line)) close();
    else if (open) open.body.push(raw);
  }
  close();
  return { files, edits, program: program !== null && (program as string).trim() ? (program as string).trim() : null };
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Put one change into a text. The stretch to find must be in the text exactly once. Spaces at
 * the ends of its lines and the kind of line break are not held against it; anything else is.
 */
export function applyChange(content: string, change: { find: string; replace: string }): { content: string } | { problem: string } {
  const shown = change.find.split("\n").slice(0, 3).join("\n");
  if (!change.find.trim()) return { problem: "a change has an empty FIND" };
  const lines = change.find.replace(/^\n+|\n+$/g, "").split("\n");
  const pattern = new RegExp(lines.map((line) => `${escapeRegExp(line.replace(/[ \t]+$/, ""))}[ \\t]*`).join("\\r?\\n"), "g");
  const found = [...content.matchAll(pattern)];
  if (!found.length) return { problem: `the FIND text is not in the file. It must match the file's lines exactly, character for character. It began:\n${shown}` };
  if (found.length > 1) return { problem: `the FIND text occurs ${found.length} times in the file. Add lines before or after it so it occurs once. It began:\n${shown}` };
  const at = found[0]!.index!;
  const breaks = content.includes("\r\n") ? "\r\n" : "\n";
  const replace = change.replace.replace(/^\n+|\n+$/g, "").split("\n").join(breaks);
  return { content: content.slice(0, at) + replace + content.slice(at + found[0]![0].length) };
}

/** Write a reply's files into the working folder. Returns what was written, or the reason nothing was. */
function writeFiles(kit: ProgramKit, files: Delivery["files"], edits: Delivery["edits"]): { wrote: { path: string; bytes: number }[]; edited: { path: string; changes: number }[]; problem: string | null } {
  const root = workDir(kit);
  const edited: { path: string; changes: number }[] = [];
  const targets = files.map((file) => ({ file, abs: path.resolve(root, file.path.replace(/^DELIVERABLES[\\/]/, "deliverables/")) }));
  const outside = targets.find((target) => !inside(target.abs, root) || target.abs === path.resolve(root) || path.basename(target.abs).startsWith(".") || inside(target.abs, path.join(root, ".programs")));
  if (outside) return { wrote: [], edited, problem: `A file block names "${outside.file.path}", which is not a file inside your working folder. Paths are relative to the working folder, such as deliverables/page.html. No file was written and the program was not run.` };
  const wrote: { path: string; bytes: number }[] = [];
  for (const { file, abs } of targets) {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, file.content);
    wrote.push({ path: path.relative(root, abs).replace(/\\/g, "/"), bytes: Buffer.byteLength(file.content) });
  }
  // Edits come after the files, so a reply may send a file and change another. An edit block is all or nothing.
  for (const edit of edits) {
    const abs = path.resolve(root, edit.path.replace(/^DELIVERABLES[\\/]/, "deliverables/"));
    const name = path.relative(root, abs).replace(/\\/g, "/");
    if (!inside(abs, root) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) return { wrote, edited, problem: `An edit block names "${edit.path}", which is not a file in your working folder. Nothing in that block was applied and the program was not run.` };
    if (!edit.changes.length) return { wrote, edited, problem: `The edit block for "${name}" holds no change. Each change is a FIND part and a REPLACE part.` };
    let content = fs.readFileSync(abs, "utf8");
    for (const [index, change] of edit.changes.entries()) {
      const next = applyChange(content, change);
      if ("problem" in next) return { wrote, edited, problem: `Change ${index + 1} of the edit block for "${name}" was not applied: ${next.problem}\nNothing in that block was applied and the program was not run.` };
      content = next.content;
    }
    fs.writeFileSync(abs, content);
    edited.push({ path: name, changes: edit.changes.length });
  }
  return { wrote, edited, problem: null };
}

/** Open each delivered page in the platform's browser and report what a person opening it would hit. */
async function pageProblems(kit: ProgramKit, records: BuiltRecord[]): Promise<{ problems: string[]; unchecked: string[]; console: string[] }> {
  const problems: string[] = [];
  const unchecked: string[] = [];
  // What the browser's console said, whole and once each, for the model to read as a person would in the browser's own tools.
  const said: string[] = [];
  for (const record of records) {
    if (record.kind !== "html") {
      // Any other file: does it open as what its name says it is?
      const wrong = await opensAs(path.join(kit.dir, record.path), record.filename);
      if (wrong) problems.push(wrong);
      continue;
    }
    const page = (await kit.view(record)).page;
    if (!page) continue;
    // A request that got no answer at all is this machine's network, not the page: the page is then not held to its errors.
    const unanswered = page.requests.filter((request) => request.status === null && request.outcome !== "blocked");
    if (unanswered.length) {
      unchecked.push(`${record.filename} was not checked for errors: ${unanswered.length} request(s) from it got no answer on this machine (${unanswered[0]!.url}).`);
      continue;
    }
    if (page.failure) problems.push(`${record.filename} could not be opened in the browser: ${page.failure}`);
    for (const error of page.consoleErrors) problems.push(`${record.filename}, console error: ${error}`);
    for (const message of page.consoleErrorsFull ?? page.consoleErrors) said.push(`${record.filename} ${message}`);
  }
  return { problems, unchecked, console: said };
}

/** A cut-off program and its continuation. A continuation that starts the program again replaces it when it is longer. */
export function stitchProgram(soFar: string, next: string): string {
  if (!next.trim()) return soFar;
  const extra = next.replace(/^\s*```[a-z]*\r?\n/i, "");
  const head = soFar.slice(0, 48);
  if (head.length >= 24 && extra.trimStart().startsWith(head)) return extra.length >= soFar.length ? extra.trimStart() : soFar;
  for (let n = Math.min(soFar.length, extra.length, 2000); n >= 16; n -= 1) if (soFar.slice(-n) === extra.slice(0, n)) return soFar + extra.slice(n);
  return soFar + extra;
}

/** The program as it is run: a markdown fence around the whole reply, when a model adds one all the same, is taken off. */
export function programOf(reply: string): string {
  const fenced = reply.match(/^\s*```[a-zA-Z]*\r?\n([\s\S]*?)\r?\n```\s*$/);
  return (fenced ? fenced[1]! : reply.replace(/^\s*```[a-zA-Z]*\r?\n/, "").replace(/\r?\n```\s*$/, "")).trim();
}

/** What the Craft programs answer to the lookups a plan or an inspection asked for. */
async function lookupText(lookups: { engine: string; search: string }[] | undefined): Promise<string> {
  if (!lookups?.length) return "";
  const lines = ["CRAFT COMMANDS YOU ASKED FOR:"];
  // A program's whole list of command names is given once, however many of its lookups call for it.
  const listed = new Set<string>();
  for (const one of lookups.slice(0, MAX_LOOKUPS)) {
    lines.push("", `${one.engine}, "${one.search}":`);
    try {
      const found = await searchCraft(one.engine, one.search);
      if (found.commands) {
        if (found.note) lines.push(`  ${found.note}`);
        lines.push(...found.commands.map((command) => `  ${command.id} ${command.params}`));
        if (found.names) {
          if (listed.has(one.engine)) lines.push(`  (${one.engine}'s command names are listed above.)`);
          else lines.push(`  Every ${one.engine} command: ${found.names.join(", ")}`);
          listed.add(one.engine);
        }
      } else lines.push(`  ${found.total} commands match. ${found.note ?? ""}`, `  ${(found.names ?? []).join(", ")}`);
    } catch (error) {
      lines.push(`  Could not be looked up: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (lookups.length > MAX_LOOKUPS) lines.push("", `Only the first ${MAX_LOOKUPS} lookups were answered.`);
  return lines.join("\n");
}

/** Two user messages in a row become one, since some APIs want the roles to alternate. */
function alternate(turns: Turn[]): Turn[] {
  const out: Turn[] = [];
  for (const turn of turns) {
    const last = out[out.length - 1];
    if (last && last.role === "user" && turn.role === "user") last.parts = [...last.parts, ...turn.parts];
    else out.push({ role: turn.role, parts: [...turn.parts] });
  }
  return out;
}

interface TurnFiles {
  /** The plan (turn 1) or the inspection (later turns), as the model sent it, and what it was told next. */
  opening: { reply: string; next: string } | null;
  programs: ProgramFile[];
}

function turnFiles(kit: ProgramKit, turn: number): TurnFiles {
  const dir = kit.turnDir(turn);
  const programs: ProgramFile[] = [];
  for (const name of ["program", "program-fix"]) {
    const saved = readJson<ProgramFile>(path.join(dir, `${name}.result.json`));
    if (!saved) break;
    programs.push(saved);
  }
  return { opening: readJson<{ reply: string; next: string }>(path.join(dir, "opening.json")), programs };
}

/** What was said in one finished turn, as text. Pictures of earlier turns are left out: the files have changed since. */
function said(kit: ProgramKit, turn: number, first: Part[]): Turn[] {
  const files = turnFiles(kit, turn);
  const turns: Turn[] = [{ role: "user", parts: first }];
  if (!files.opening) return turns;
  turns.push({ role: "assistant", parts: [text(files.opening.reply)] });
  if (files.opening.next) turns.push({ role: "user", parts: [text(files.opening.next)] });
  for (const program of files.programs) turns.push({ role: "assistant", parts: [text(program.program)] }, { role: "user", parts: [text(program.told)] });
  return turns;
}

/** One turn. Returns at once when the turn is already on disk. */
export async function programTurn(kit: ProgramKit, turn: number, base: Part[], criteria: Criterion[]): Promise<ProgramOutcome> {
  const dir = kit.turnDir(turn);
  const outcomeFile = path.join(dir, "outcome.json");
  const saved = readJson<ProgramOutcome>(outcomeFile);
  if (saved) return saved;
  fs.mkdirSync(deliverablesDir(kit), { recursive: true });
  fs.mkdirSync(dir, { recursive: true });

  // Everything said in the turns before this one, then what this turn opens with.
  const conversation: Turn[] = [];
  for (let earlier = 1; earlier < turn; earlier += 1) {
    conversation.push(...said(kit, earlier, earlier === 1 ? [...base, text(planAsk(kit, criteria))] : [text(`(Turn ${earlier}: you were shown your files here.)\n\n${inspectAsk(kit, earlier, criteria)}`)]));
  }
  if (turn === 1) {
    conversation.push({ role: "user", parts: [...base, text(planAsk(kit, criteria))] });
  } else {
    kit.setStep(`Turn ${turn}: showing the model its files`);
    let from = turn - 1;
    while (from >= 1 && !kit.builtAt(from)) from -= 1;
    const parts: Part[] = [text(`YOUR FILES, as delivered at the end of turn ${from}:`)];
    for (const file of from >= 1 ? kit.builtAt(from)! : []) parts.push(...viewToParts((await kit.view(file)).parts));
    conversation.push({ role: "user", parts: [...parts, text(inspectAsk(kit, turn, criteria))] });
  }

  // The plan, or the inspection. One JSON reply, thought through as planning.
  let opening = turnFiles(kit, turn).opening;
  if (!opening) {
    const got = await kit.call({
      turn,
      step: turn === 1 ? "plan" : "revise",
      phase: "plan",
      stem: turn === 1 ? "plan" : "inspect",
      label: turn === 1 ? "Turn 1: planning the files" : `Turn ${turn}: inspecting its work`,
      system: programSystem(),
      turns: alternate(conversation),
      use: (reply) => {
        if (turn === 1) {
          const plan = planSchema.safeParse(extractJsonObject(reply));
          if (!plan.success) throw new Error('the reply needs "deliverables": a list of {"filename","how"} with at least one file');
          return { reply, status: "REVISE" as const, lookups: plan.data.lookups, parsed: plan.data as unknown };
        }
        const inspection = inspectSchema.safeParse(extractJsonObject(reply));
        if (!inspection.success) throw new Error('the reply needs "assessment": {"criteria":[{"id","met","note"}],"all_met"} and "status": "FINAL" or "REVISE"');
        const answered = new Set(inspection.data.assessment.criteria.map((row) => row.id));
        const missing = criteria.map((row) => row.id).filter((id) => !answered.has(id));
        if (missing.length) throw new Error(`"assessment" has no item for ${missing.join(", ")}`);
        return { reply, status: inspection.data.status, lookups: inspection.data.lookups, parsed: inspection.data as unknown };
      },
    });
    if (turn === 1) writeJson(path.join(dir, "plan.json"), { note: "The model's plan for the task, made before its program.", ...(got.parsed as object) });
    else writeJson(path.join(dir, "assessment.json"), { turn, inspected: `turn-${turn - 1}`, status: got.status, ...(got.parsed as z.infer<typeof inspectSchema>).assessment });
    const next = got.status === "FINAL" ? "" : [await lookupText(got.lookups), PROGRAM_ASK].filter(Boolean).join("\n\n");
    opening = { reply: got.reply, next };
    writeJson(path.join(dir, "opening.json"), opening);
  }
  conversation.push({ role: "assistant", parts: [text(opening.reply)] });

  if (!opening.next) {
    // FINAL: the files stay as they were shown, and the task ends.
    const outcome: ProgramOutcome = { turn, status: "FINAL", final: true, edits: 0, rebuilt: false, note: null };
    writeJson(outcomeFile, outcome);
    return outcome;
  }
  conversation.push({ role: "user", parts: [text(opening.next)] });

  // One program, and one corrected program when the first did not run to its end or delivered nothing.
  const programs = turnFiles(kit, turn).programs;
  for (const program of programs) {
    conversation.push({ role: "assistant", parts: [text(program.program)] }, { role: "user", parts: [text(program.told)] });
  }
  while (programs.length < 2 && (programs.length === 0 || programs[programs.length - 1]!.failed)) {
    const fixing = programs.length === 1;
    const stem = fixing ? "program-fix" : "program";
    const reply = await kit.callText({
      turn,
      stem,
      label: `Turn ${turn}: ${fixing ? "correcting its work" : "writing its files and program"}`,
      system: programSystem(),
      turns: alternate(conversation),
      continueText: CONTINUE_PROGRAM,
      stitch: stitchProgram,
    });
    const delivery = parseDelivery(reply);
    if (delivery.program) writeFileAtomic(path.join(dir, `${stem}.js`), delivery.program);
    kit.setStep(`Turn ${turn}: ${fixing ? "running the corrected reply" : "writing its files and running its program"}`);
    const before = hashes(kit);
    const written = writeFiles(kit, delivery.files, delivery.edits);
    const nothing = !delivery.files.length && !delivery.edits.length && !delivery.program;
    const ran: ProgramResult =
      written.problem || nothing
        ? { exitCode: 1, timedOut: false, stdout: "", stderr: written.problem ?? "The reply held no file block, no edit block and no program.", seconds: 0 }
        : delivery.program
          ? await runStep(kit, turn, programs.length + 1, delivery.program)
          : { exitCode: 0, timedOut: false, stdout: "", stderr: "", seconds: 0 };
    const empty = hashes(kit).size === 0;
    // A page a person cannot open cleanly is not a finished deliverable: the browser's own report decides.
    let pages: string[] = [];
    let unchecked: string[] = [];
    let consoleText: string[] = [];
    let records: BuiltRecord[] = [];
    // The pages are opened whatever the program did, so one report holds everything that is wrong and the one correction can deal with all of it.
    if (!empty) {
      kit.setStep(`Turn ${turn}: opening the files`);
      records = await snapshot(kit, turn);
      ({ problems: pages, unchecked, console: consoleText } = await pageProblems(kit, records));
    }
    const failed = ran.exitCode !== 0 || ran.timedOut || empty || pages.length > 0;
    let result = await resultText(kit, ran, before, written.wrote, Boolean(delivery.program) && !written.problem, written.edited);
    if (unchecked.length) result += `\n\nPAGE CHECK:\n${unchecked.map((line) => `  - ${line}`).join("\n")}`;
    const notPages = pages.filter((line) => !/, console error: | could not be opened in the browser: /.test(line));
    if (notPages.length) result += `\n\nFILES THAT DO NOT OPEN (each delivered file was opened as what its name says it is):\n${notPages.map((line) => `  - ${line}`).join("\n")}`;
    if (consoleText.length) {
      result += `\n\nTHE BROWSER'S CONSOLE (each delivered page was opened in the platform's browser and its controls were used; every different message is given once, whole, as the console printed it):\n\n${consoleText.join("\n\n")}`;
    }
    const pageWhy = [
      notPages.length ? "A delivered file does not open as what its name says it is. A file a person is handed must open." : "",
      pages.length > notPages.length ? "A delivered page reported errors in the browser's console when it was opened. A page a person opens must load and run without errors." : "",
    ].filter(Boolean).join(" ");
    const why = ran.exitCode !== 0 || ran.timedOut
      ? `${delivery.program && !written.problem ? "The program did not run to its end." : "The reply could not be used."}${pages.length ? ` ${pageWhy}` : ""}`
      : empty
        ? "Nothing is in DELIVERABLES, so there is nothing to deliver."
        : pageWhy;
    writeFileAtomic(path.join(dir, `${stem}.output.txt`), `exit ${ran.exitCode}${ran.timedOut ? " (timed out)" : ""}, ${ran.seconds} s\n\n--- stdout ---\n${ran.stdout}\n\n--- stderr ---\n${ran.stderr}\n${pages.length ? `\n--- page check ---\n${pages.join("\n")}\n` : ""}`);
    // The offer of a corrected reply is made once: after the first reply, not after the correction.
    const told = failed && !fixing ? fixAsk(result, why) : result;
    const kept: ProgramFile = { program: reply, wrote: written.wrote, ...(written.edited.length ? { edited: written.edited } : {}), ...(pages.length ? { pageProblems: pages } : {}), result, told, exitCode: ran.exitCode, timedOut: ran.timedOut, seconds: ran.seconds, failed };
    writeJson(path.join(dir, `${stem}.result.json`), kept);
    programs.push(kept);
    // A reply that failed is followed by the work itself: each delivered file as it opens, the way it is shown at the start of a turn.
    // The model looks at that and decides what to change; the platform says what happened, not what to do about it.
    const work: Part[] = [];
    if (failed && !fixing && records.length) {
      work.push(text("YOUR FILES AS THEY ARE NOW, opened by the platform:"));
      for (const record of records) work.push(...viewToParts((await kit.view(record)).parts));
    }
    conversation.push({ role: "assistant", parts: [text(reply)] }, { role: "user", parts: [text(told), ...work] });
  }

  if (hashes(kit).size === 0) {
    kit.stop({
      kind: "no_files",
      turn,
      message: `Turn ${turn}: the model's reply and its one corrected reply delivered no file. The DELIVERABLES folder is empty.`,
      help: "Both replies and what happened are in the turn folder (program.reply.txt, program.output.txt, program-fix.reply.txt, program-fix.output.txt). Retry runs the turn again from its start.",
    });
  }
  const last = programs[programs.length - 1]!;
  const note = last.failed
    ? last.pageProblems?.length
      ? "After the one corrected reply, a delivered file still did not open cleanly. The files were taken as they were."
      : "Both the reply and its one corrected reply failed. The files that were in DELIVERABLES at that point were taken as they were."
    : programs.length === 2
      ? "The first reply failed; the corrected reply worked."
      : null;
  kit.setStep(`Turn ${turn}: opening the files`);
  await kit.recordTurn(turn, await snapshot(kit, turn));
  const outcome: ProgramOutcome = { turn, status: "REVISE", final: false, edits: programs.length, rebuilt: true, note };
  writeJson(outcomeFile, outcome);
  return outcome;
}
