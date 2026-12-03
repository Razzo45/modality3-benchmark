/**
 * Modality 3: the tested model does the task by writing Node programs.
 *
 * One turn is a short conversation. The model sends a program, the platform runs it and
 * replies with what happened, and so on until the model says the turn is done. What is in
 * the working folder's `deliverables` folder then is copied into the turn folder, opened
 * and shown back on the next turn, exactly like a file the composition loop built.
 *
 * Everything else (the locked checks, the call log, retry, FINAL, judging) is run.ts's.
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
import { MAX_STEPS, programSystem } from "@/modality3/instructions";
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
  call<T>(opts: { turn: number; step: "plan" | "program"; phase: "plan" | "build"; stem: string; label: string; system: string; turns: Turn[]; use: (reply: string) => T }): Promise<T>;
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

const replySchema = z.object({
  action: z.enum(["run", "done", "final"]),
  program: z.string().optional(),
  assessment: z
    .object({
      criteria: z.array(z.object({ id: z.string(), met: z.boolean(), note: z.string().optional() })).min(1),
      all_met: z.boolean().optional(),
    })
    .optional(),
});
type Reply = z.infer<typeof replySchema>;

interface StepFile {
  step: number;
  action: Reply["action"];
  /** The reply as the model sent it, so the conversation can be rebuilt. */
  reply: string;
  /** What the model was told next. Empty for a reply that ended the turn. */
  result: string;
  exitCode?: number | null;
  timedOut?: boolean;
  seconds?: number;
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
async function resultText(kit: ProgramKit, ran: ProgramResult, before: Map<string, string>, step: number, notes: string[]): Promise<string> {
  const dir = deliverablesDir(kit);
  const after = hashes(kit);
  const status = ran.timedOut
    ? `stopped by the platform: it ran longer than a program may (${Math.round(ran.seconds)} s)`
    : ran.exitCode === 0
      ? "0 (the program ran to its end)"
      : `${ran.exitCode ?? "none"} (the program stopped with an error)`;
  const lines = [`PROGRAM RESULT, program ${step} of at most ${MAX_STEPS} this turn`, `Exit status: ${status}`, `Ran for ${ran.seconds} s`, "", "PRINTED (stdout):", tail(ran.stdout, 8000), "", "ERRORS (stderr):", tail(ran.stderr, 8000), ""];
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
  if (notes.length) lines.push("", ...notes);
  lines.push("", 'Reply with the next program, or {"action":"done"} when the files in DELIVERABLES are what you deliver this turn.');
  return lines.join("\n");
}

function parseReply(raw: string, opts: { firstOfLaterTurn: boolean; criteria: Criterion[] }): Reply {
  const parsed = replySchema.safeParse(extractJsonObject(raw));
  if (!parsed.success) {
    const issue = parsed.error.issues.slice(0, 3).map((item) => `${item.path.join(".") || "reply"}: ${item.message}`).join("; ");
    throw new Error(`the reply needs "action": "run", "done" or "final", and a "program" string with "run" (${issue})`);
  }
  const reply = parsed.data;
  if (reply.action === "run" && !reply.program?.trim()) throw new Error('"action":"run" needs "program": the whole program as one JSON string');
  if (opts.firstOfLaterTurn) {
    if (!reply.assessment) throw new Error('the first reply of this turn needs "assessment": {"criteria":[{"id","met","note"}],"all_met"} with one item per check');
    const known = new Set(opts.criteria.map((row) => row.id));
    const answered = new Set(reply.assessment.criteria.map((row) => row.id));
    const missing = [...known].filter((id) => !answered.has(id));
    if (missing.length) throw new Error(`"assessment" has no item for ${missing.join(", ")}`);
  }
  return reply;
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

async function runStep(kit: ProgramKit, turn: number, step: number, code: string): Promise<{ ran: ProgramResult; shown: string[] }> {
  const sessions = new Map<number, CraftSession>();
  const shown: string[] = [];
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
    if (message.type === "show") {
      const file = String(message.file ?? "");
      if (!inside(file, workDir(kit)) || !fs.existsSync(file) || !fs.statSync(file).isFile()) throw new Error("show(file) takes a file in the working folder");
      if (shown.length >= 4) throw new Error("show() opens at most 4 files per program");
      if (!shown.includes(file)) shown.push(file);
      return { queued: path.relative(workDir(kit), file).replace(/\\/g, "/") };
    }
    throw new Error(`unknown helper "${message.type}"`);
  };
  try {
    const ran = await runProgram({
      code,
      workDir: workDir(kit),
      inputsDir: kit.inputsDir,
      programFile: path.join(workDir(kit), ".programs", `turn-${turn}-step-${step}.cjs`),
      handle,
      signal: kit.signal,
    });
    return { ran, shown };
  } catch (error) {
    if (kit.signal.aborted) throw error;
    return kit.generatorStop(turn, error);
  }
}

/** A file in the working folder, opened the way a delivered file is. */
async function shownParts(kit: ProgramKit, files: string[]): Promise<{ parts: Part[]; notes: string[] }> {
  const parts: Part[] = [];
  const notes: string[] = [];
  for (const [index, abs] of files.entries()) {
    const name = path.relative(workDir(kit), abs).replace(/\\/g, "/");
    const html = kindOf(abs) === "html";
    const record: BuiltRecord = {
      id: `shown-${index + 1}`,
      kind: kindOf(abs),
      filename: name,
      path: path.relative(kit.dir, abs).replace(/\\/g, "/"),
      folder: html ? path.relative(kit.dir, path.dirname(abs)).replace(/\\/g, "/") : null,
      entry: html ? path.basename(abs) : null,
      bytes: fs.statSync(abs).size,
      sha256: sha256(fs.readFileSync(abs)),
    };
    try {
      const view = await kit.view(record);
      parts.push(text(`SHOWN, as you asked with show(): ${name}`), ...viewToParts(view.parts));
    } catch (error) {
      notes.push(`show("${name}") could not open the file: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { parts, notes };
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

function turnOpening(kit: ProgramKit, turn: number, criteria: Criterion[]): string {
  const checks = `YOUR CHECKS (locked):\n${criteria.map((row) => `${row.id}. ${row.check}`).join("\n")}`;
  if (turn === 1) {
    const attached = kit.inputsDir && fs.existsSync(kit.inputsDir) ? fs.readdirSync(kit.inputsDir).filter((name) => !name.startsWith(".")) : [];
    const folders = `Your working folder is empty. DELIVERABLES is its "deliverables" folder. ${attached.length ? `INPUTS holds the attached files: ${attached.join(", ")}.` : "The task has no attached files."}`;
    return `${checks}\n\nThis is turn 1 of ${kit.turnsAllowed}. ${folders}\n\nFirst, your plan. Decide which files you will deliver and how you will make each one: which packages, helpers or Craft programs, in what order, and what you will check. Think this through now; the programs that follow should only have to carry it out.\nReply with JSON only:\n{"deliverables":[{"filename":"<the file's name>","how":"<how you will make it and check it>"}]}\nDo not write a program in this reply.`;
  }
  const last = turn === kit.turnsAllowed ? " This is the last turn: what is in DELIVERABLES when it ends is what is judged." : "";
  return `${checks}\n\nThis is turn ${turn} of ${kit.turnsAllowed}.${last} Above are the files you have delivered, as they look when opened. Hold each against your checks. Your first reply carries "assessment". Reply {"action":"final", ...} if the files stay exactly as they are, or {"action":"run", ...} to change them.`;
}

const BUILD_NOW = `That is your plan. Now carry it out. Reply with your first program: {"action":"run","program":"..."}.`;

const planSchema = z.object({ deliverables: z.array(z.object({ filename: z.string().min(1) }).passthrough()).min(1) });

/** The plan the model made at the start of turn 1, as it sent it. Null before it has. */
function savedPlan(kit: ProgramKit): string | null {
  return readJson<{ reply: string }>(path.join(kit.turnDir(1), "plan.json"))?.reply ?? null;
}

function steps(kit: ProgramKit, turn: number): StepFile[] {
  const found: StepFile[] = [];
  for (let k = 1; ; k += 1) {
    const saved = readJson<StepFile>(path.join(kit.turnDir(turn), `step-${k}.result.json`));
    if (!saved) return found;
    found.push(saved);
  }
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

/** Everything said so far, from disk. Pictures of earlier turns are left out: the files have changed since. */
function history(kit: ProgramKit, base: Part[], upTo: number, criteria: Criterion[]): Turn[] {
  const turns: Turn[] = [];
  for (let turn = 1; turn < upTo; turn += 1) {
    const opening = turn === 1 ? [...base, text(turnOpening(kit, 1, criteria))] : [text(`(Turn ${turn}: you were shown your files here.)\n\n${turnOpening(kit, turn, criteria)}`)];
    turns.push({ role: "user", parts: opening });
    const plan = turn === 1 ? savedPlan(kit) : null;
    if (plan) turns.push({ role: "assistant", parts: [text(plan)] }, { role: "user", parts: [text(BUILD_NOW)] });
    for (const step of steps(kit, turn)) {
      turns.push({ role: "assistant", parts: [text(step.reply)] });
      if (step.result) turns.push({ role: "user", parts: [text(step.result)] });
    }
  }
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

  // What the turn opens with: the task on turn 1, the delivered files as they look on a later turn.
  let opening: Part[];
  if (turn === 1) {
    opening = [...base, text(turnOpening(kit, 1, criteria))];
  } else {
    kit.setStep(`Turn ${turn}: showing the model its files`);
    let from = turn - 1;
    while (from >= 1 && !kit.builtAt(from)) from -= 1;
    const files = from >= 1 ? kit.builtAt(from)! : [];
    opening = [text(`YOUR FILES, as delivered at the end of turn ${from}:`)];
    for (const file of files) opening.push(...viewToParts((await kit.view(file)).parts));
    opening.push(text(turnOpening(kit, turn, criteria)));
  }
  const conversation: Turn[] = [...history(kit, base, turn, criteria), { role: "user", parts: opening }];
  if (turn === 1) {
    // The plan comes first and is thought through as a plan. The programs after it carry it out.
    let plan = savedPlan(kit);
    if (!plan) {
      plan = await kit.call({
        turn,
        step: "plan",
        phase: "plan",
        stem: "plan",
        label: "Turn 1: planning the files",
        system: programSystem(),
        turns: alternate(conversation),
        use: (reply) => {
          if (!planSchema.safeParse(extractJsonObject(reply)).success) throw new Error('the reply needs "deliverables": a list of {"filename","how"} with at least one file');
          return reply;
        },
      });
      writeJson(path.join(dir, "plan.json"), { note: "The model's plan for the task, made before its first program.", reply: plan, ...(extractJsonObject(plan) as object) });
    }
    conversation.push({ role: "assistant", parts: [text(plan)] }, { role: "user", parts: [text(BUILD_NOW)] });
  }
  const done = steps(kit, turn);
  for (const step of done) {
    conversation.push({ role: "assistant", parts: [text(step.reply)] });
    if (step.result) conversation.push({ role: "user", parts: [text(step.result)] });
  }

  let programs = done.filter((step) => step.action === "run").length;
  let ended: "done" | "final" | "cap" | null = done.some((step) => step.action !== "run" && !step.result) ? (done[done.length - 1]!.action === "final" ? "final" : "done") : null;
  let note: string | null = null;

  for (let k = done.length + 1; !ended; k += 1) {
    if (programs >= MAX_STEPS) {
      ended = "cap";
      break;
    }
    const first = k === 1;
    const got = await kit.call({
      turn,
      step: "program",
      // Looking at its own files and judging them is planning; writing a program is building.
      phase: first && turn > 1 ? "plan" : "build",
      stem: `step-${k}`,
      label: `Turn ${turn}: ${first && turn > 1 ? "inspecting its work" : `writing program ${programs + 1}`}`,
      system: programSystem(),
      turns: alternate(conversation),
      use: (reply) => ({ reply, parsed: parseReply(reply, { firstOfLaterTurn: first && turn > 1, criteria }) }),
    });
    const { parsed } = got;
    conversation.push({ role: "assistant", parts: [text(got.reply)] });
    if (first && parsed.assessment) {
      writeJson(path.join(dir, "assessment.json"), { turn, inspected: `turn-${turn - 1}`, status: parsed.action === "final" ? "FINAL" : "REVISE", ...parsed.assessment });
    }
    const stepFile = path.join(dir, `step-${k}.result.json`);

    if (parsed.action === "run") {
      programs += 1;
      kit.setStep(`Turn ${turn}: running program ${programs}`);
      writeFileAtomic(path.join(dir, `step-${k}.program.js`), parsed.program!);
      const before = hashes(kit);
      const { ran, shown } = await runStep(kit, turn, k, parsed.program!);
      const seen = await shownParts(kit, shown);
      const result = await resultText(kit, ran, before, programs, seen.notes);
      writeJson(stepFile, { step: k, action: "run", reply: got.reply, result, exitCode: ran.exitCode, timedOut: ran.timedOut, seconds: ran.seconds } satisfies StepFile);
      writeFileAtomic(path.join(dir, `step-${k}.output.txt`), `exit ${ran.exitCode}${ran.timedOut ? " (timed out)" : ""}, ${ran.seconds} s\n\n--- stdout ---\n${ran.stdout}\n\n--- stderr ---\n${ran.stderr}\n`);
      conversation.push({ role: "user", parts: [text(result), ...seen.parts] });
      continue;
    }

    const empty = hashes(kit).size === 0;
    // On a later turn, a first reply that runs nothing leaves the files as they were shown: that is FINAL, whichever word was used.
    const finalNow = first && turn > 1;
    if (empty) {
      // Nothing to deliver is never a finished turn. The model is told, and that counts as one of its programs.
      programs += 1;
      const result = `REFUSED: DELIVERABLES is empty, so there is nothing to deliver. Write the files the task asks for into DELIVERABLES (the path is in the DELIVERABLES variable), then reply {"action":"done"}.`;
      writeJson(stepFile, { step: k, action: "run", reply: got.reply, result } satisfies StepFile);
      conversation.push({ role: "user", parts: [text(result)] });
      continue;
    }
    if (parsed.action === "final" && !finalNow) {
      note = turn === 1 ? 'The model said "final" on turn 1, before it had been shown its files. It was taken as "done".' : 'The model said "final" after changing its files this turn. It was taken as "done", so the changed files are shown to it on the next turn.';
    }
    writeJson(stepFile, { step: k, action: finalNow ? "final" : "done", reply: got.reply, result: "" } satisfies StepFile);
    ended = finalNow ? "final" : "done";
  }

  if (hashes(kit).size === 0) {
    kit.stop({
      kind: "no_files",
      turn,
      message: `Turn ${turn}: the model ran ${programs} program${programs === 1 ? "" : "s"} and delivered no file. The DELIVERABLES folder is empty.`,
      help: "Each program and what it printed is in the turn folder (step-N.program.js, step-N.output.txt). Retry runs the turn again from its start.",
    });
  }
  if (ended === "cap") note = `The turn was closed after ${MAX_STEPS} programs, the most a turn may run. The files in DELIVERABLES at that point were taken.`;

  const rebuilt = ended !== "final";
  if (rebuilt) {
    kit.setStep(`Turn ${turn}: opening the files`);
    await kit.recordTurn(turn, await snapshot(kit, turn));
  }
  const outcome: ProgramOutcome = { turn, status: ended === "final" ? "FINAL" : "REVISE", final: ended === "final", edits: programs, rebuilt, note };
  writeJson(outcomeFile, outcome);
  return outcome;
}
