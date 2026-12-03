/**
 * Modality 3: the tested model does the task by writing a Node program.
 *
 * A turn has a fixed shape, so every model gets the same number of chances:
 *   turn 1        the plan (JSON), then one program
 *   later turns   the inspection of its delivered files (JSON: FINAL or REVISE), then one program
 * A program that stops with an error, or leaves nothing to deliver, is shown to the model
 * once and may be corrected once. That is the same allowance the composition loop gives a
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
import { craftCall, searchCraft, type CraftContext, type CraftSession } from "@/modality3/craft";
import { MAX_LOOKUPS, programSystem } from "@/modality3/instructions";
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

/** One program of a turn, as it is kept: what the model wrote and what it was told happened. */
interface ProgramFile {
  program: string;
  result: string;
  /** What the model was told after it: the result, and on a failure the offer of one corrected program. */
  told: string;
  exitCode: number | null;
  timedOut: boolean;
  seconds: number;
  /** True when the program stopped with an error, ran too long, or left nothing to deliver. */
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
async function resultText(kit: ProgramKit, ran: ProgramResult, before: Map<string, string>): Promise<string> {
  const dir = deliverablesDir(kit);
  const after = hashes(kit);
  const status = ran.timedOut
    ? `stopped by the platform: it ran longer than a program may (${Math.round(ran.seconds)} s)`
    : ran.exitCode === 0
      ? "0 (the program ran to its end)"
      : `${ran.exitCode ?? "none"} (the program stopped with an error)`;
  const lines = ["PROGRAM RESULT", `Exit status: ${status}`, `Ran for ${ran.seconds} s`, "", "PRINTED (stdout):", tail(ran.stdout, 8000), "", "ERRORS (stderr):", tail(ran.stderr, 8000), ""];
  lines.push("FILES IN DELIVERABLES NOW:");
  if (!after.size) lines.push("  (none)");
  for (const [name, hash] of after) {
    const abs = path.join(dir, name);
    const change = !before.has(name) ? "new" : before.get(name) === hash ? "unchanged" : "changed";
    lines.push(`  ${name}  ${count(fs.statSync(abs).size)} bytes${await pixelSize(abs)}  (${change} by this program)`);
  }
  for (const name of before.keys()) if (!after.has(name)) lines.push(`  ${name}  (removed by this program)`);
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
  return `${checksText(criteria)}\n\nThis is turn 1 of ${kit.turnsAllowed}. ${folders}\n\nFirst, your plan. Decide which files you will deliver and how you will make each one: which packages, helpers or Craft programs, in what order, and what the program will check. Think it through now; the program that follows should only have to carry it out.\nReply with JSON only:\n{"deliverables":[{"filename":"<the file's name>","how":"<how you will make it and check it>"}],${LOOKUPS_SHAPE}}\n"lookups" is only for Craft commands you mean to use; leave it out otherwise. Do not write the program in this reply.`;
}

function inspectAsk(kit: ProgramKit, turn: number, criteria: Criterion[]): string {
  const last = turn === kit.turnsAllowed ? " This is the last turn: what is in DELIVERABLES when it ends is what is judged." : "";
  return `${checksText(criteria)}\n\nThis is turn ${turn} of ${kit.turnsAllowed}.${last} Above are the files you have delivered, as they look when opened. Hold each against your checks.\nReply with JSON only:\n{"assessment":{"criteria":[{"id":"c1","met":true,"note":"<what you saw>"}],"all_met":true},"status":"FINAL"|"REVISE",${LOOKUPS_SHAPE}}\n"assessment" has one item per check, judged from the files as shown. "FINAL": the files stay exactly as they are and the task ends. "REVISE": you will next write one program that changes them; say in the notes what it must change. "lookups" is only for Craft commands that program will use. Do not write the program in this reply.`;
}

const PROGRAM_ASK = "Now write the program. Reply with the program's text only: no JSON, no markdown fence, nothing before or after it. It is run as it is.";
const CONTINUE_PROGRAM = "Your previous message stopped early, in the middle of the program. Continue it from its exact last character. Output only the missing rest: do not repeat what you already wrote, do not start the program again, and do not add a fence or a comment about continuing.";

function fixAsk(result: string, empty: boolean): string {
  const why = empty ? "The program left nothing in DELIVERABLES, so there is nothing to deliver." : "The program did not run to its end.";
  return `${result}\n\n${why} You may send one corrected program. It is the last one this turn. The working folder is as the first program left it. Reply with the whole corrected program's text only.`;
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
  for (const one of lookups.slice(0, MAX_LOOKUPS)) {
    lines.push("", `${one.engine}, "${one.search}":`);
    try {
      const found = await searchCraft(one.engine, one.search);
      if (found.commands) lines.push(...(found.commands.length ? found.commands.map((command) => `  ${command.id} ${command.params}`) : ["  No command matches."]));
      else lines.push(`  ${found.total} commands match. ${found.note ?? ""}`, `  ${(found.names ?? []).join(", ")}`);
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
      label: `Turn ${turn}: ${fixing ? "correcting its program" : "writing its program"}`,
      system: programSystem(),
      turns: alternate(conversation),
      continueText: CONTINUE_PROGRAM,
      stitch: stitchProgram,
    });
    const program = programOf(reply);
    writeFileAtomic(path.join(dir, `${stem}.js`), program);
    kit.setStep(`Turn ${turn}: running ${fixing ? "the corrected program" : "the program"}`);
    const before = hashes(kit);
    const ran = await runStep(kit, turn, programs.length + 1, program);
    const empty = hashes(kit).size === 0;
    const failed = ran.exitCode !== 0 || ran.timedOut || empty;
    const result = await resultText(kit, ran, before);
    writeFileAtomic(path.join(dir, `${stem}.output.txt`), `exit ${ran.exitCode}${ran.timedOut ? " (timed out)" : ""}, ${ran.seconds} s\n\n--- stdout ---\n${ran.stdout}\n\n--- stderr ---\n${ran.stderr}\n`);
    // The offer of a corrected program is made once: after the first program, not after the correction.
    const told = failed && !fixing ? fixAsk(result, empty) : result;
    const kept: ProgramFile = { program, result, told, exitCode: ran.exitCode, timedOut: ran.timedOut, seconds: ran.seconds, failed };
    writeJson(path.join(dir, `${stem}.result.json`), kept);
    programs.push(kept);
    conversation.push({ role: "assistant", parts: [text(program)] }, { role: "user", parts: [text(told)] });
  }

  if (hashes(kit).size === 0) {
    kit.stop({
      kind: "no_files",
      turn,
      message: `Turn ${turn}: the model's program and its one corrected program delivered no file. The DELIVERABLES folder is empty.`,
      help: "Both programs and what they printed are in the turn folder (program.js, program.output.txt, program-fix.js, program-fix.output.txt). Retry runs the turn again from its start.",
    });
  }
  const last = programs[programs.length - 1]!;
  const note = last.failed
    ? "Both the program and its one corrected program stopped with an error. The files that were in DELIVERABLES at that point were taken as they were."
    : programs.length === 2
      ? "The first program failed; the corrected program ran to its end."
      : null;
  kit.setStep(`Turn ${turn}: opening the files`);
  await kit.recordTurn(turn, await snapshot(kit, turn));
  const outcome: ProgramOutcome = { turn, status: "REVISE", final: false, edits: programs.length, rebuilt: true, note };
  writeJson(outcomeFile, outcome);
  return outcome;
}
