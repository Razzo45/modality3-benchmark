/**
 * One run of one model: for each task, the model writes its own checks, does the
 * work on turn 1, inspects and edits it on later turns, and the final files are
 * judged against the rubric.
 *
 * Every step leaves its result on disk and is skipped when the result is already
 * there, so a stopped run continues where it stopped. A failure stops the run and
 * is written to error.json; nothing is skipped past and no number is invented.
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { buildComposition, assertPlacedFilesExist, assertPlatformBuilds, type BuiltFile } from "@/compose/build";
import { assertBuildable, checkComposition, parseComposition, type Composition, type CompositionDeliverable } from "@/compose/composition";
import { continuationFollowUp, DELIVERABLE_CONTINUATIONS, stitchDeliverableText } from "@/compose/deliverableReceive";
import { composeTaskInstructions, sliceTurnText } from "@/compose/instructions";
import { applyTaskBriefs, briefFollowUp, keepPlannedDeliverables, parseTaskPlan, planSystem, type PlannedDeliverable, type TaskPlan } from "@/compose/plan";
import { APP_VERSION, codeRevision, currentPackVersion, JUDGE_PASSES, judgeConfig, scoringFingerprint } from "@/config";
import { JudgeStopError, judgeTask, type JudgeFile } from "@/judge/judgeTask";
import { scoreTask } from "@/judge/score";
import { createClient, dropKey, fitParts, heldKey, holdKey, lookupAccepted, MODEL_ERROR_HELP, ModelCallError, scrub, scrubError, type AcceptedFiles, type ModelClient, type ModelReply, type ModelRequest, type ModelSpec, type Part, type Turn } from "@/providers";
import { FontUnavailableError } from "@/modality3/fonts";
import { createMediaMaker, GeneratorError, mediaTotals, settleMediaCosts, type MediaMaker } from "@/generators/media";
import { generatorSettings } from "@/generators/settings";
import { costOf } from "@/results/price";
import { filesByName, loadTask, type Task } from "@/tasks";
import { appendLine, extractJsonObject, mapLimit, readJson, sha256, writeFileAtomic, writeJson } from "@/util";
import { prepareFile, saveViewImages, type PreparedFile, type SendBudget, type SourceFile } from "@/views/prepare";
import { applyEdits, editSchema } from "./edits";
import { programTurn, type ProgramKit } from "./programTurns";
import { criteriaSystem, repairText, reviseParts, reviseSystem, taskParts, type Criterion } from "./prompts";
import {
  newRunId,
  readRun,
  readState,
  runDir,
  taskDir,
  turnDir,
  writeRun,
  writeState,
  type BuiltRecord,
  type CallRecord,
  type EndedBy,
  type ErrorFile,
  type FinalFile,
  type RunFile,
  type TaskState,
} from "./store";

export const MAX_TURNS = 10;

/** The model's reply and its one corrected reply delivered no file, and no earlier turn did either. The task ends here with a score of 0. */
class NoDeliveryError extends Error {
  constructor(
    public readonly turn: number,
    message: string,
  ) {
    super(message);
    this.name = "NoDeliveryError";
  }
}

/** The evidence written for every statement of a task that delivered nothing. */
export const NO_DELIVERY_EVIDENCE = "No file was delivered, so there was nothing to judge. The answer is No.";

/** A run stops here. Carries what the run page needs to explain it and offer the next step. */
export class StopError extends Error {
  constructor(public readonly info: Pick<ErrorFile, "source" | "kind" | "message" | "help" | "step" | "turn" | "call" | "diagnosis" | "requestFile">) {
    super(info.message);
    this.name = "StopError";
  }
}

type Active = { controller: AbortController; done: Promise<void> };
const ACTIVE: Map<string, Active> = ((globalThis as { __benchActive?: Map<string, Active> }).__benchActive ??= new Map());

export function isActive(runId: string): boolean {
  return ACTIVE.has(runId);
}

export function waitFor(runId: string): Promise<void> {
  return ACTIVE.get(runId)?.done ?? Promise.resolve();
}

interface Ctx {
  run: RunFile;
  task: Task;
  dir: string;
  client: ModelClient;
  signal: AbortSignal;
  names: Map<string, string>;
  /** Makes and keeps this task's generated media. */
  media: MediaMaker;
  state: TaskState;
}

function setStep(ctx: Ctx, step: string, patch: Partial<TaskState> = {}): void {
  ctx.state = { ...ctx.state, ...patch, step, status: "running" };
  writeState(ctx.run.id, ctx.state);
}

const text = (value: string): Part => ({ type: "text", text: value });
const user = (parts: Part[]): Turn => ({ role: "user", parts });
const assistant = (value: string): Turn => ({ role: "assistant", parts: [text(value)] });

/** Everything written about a call passes through scrub, so a key can never reach the run folder. */
function writeScrubbedJson(file: string, value: unknown): void {
  writeFileAtomic(file, scrub(`${JSON.stringify(value, null, 2)}\n`));
}

interface CallOpts {
  /** 0 for the criteria step, which is not part of a turn. */
  turn: number;
  step: "criteria" | "plan" | "briefs" | "file" | "revise" | "program";
  /** File name stem in the turn folder. */
  stem: string;
  /** The stem a retry clears. Defaults to the stem. */
  retryStem?: string;
  label: string;
  system: string;
  turns: Turn[];
  file?: string;
  /** False for a reply that is not JSON (a program). JSON mode is then not asked for. */
  json?: boolean;
  /** What a cut-off reply is asked to go on with, and how the pieces are joined, when the reply is not JSON. */
  continueText?: string;
  stitch?: (soFar: string, next: string) => string;
  /** Which of the run's two thinking settings the call uses. Left out: "build" for a file or a program, "plan" for everything else. */
  phase?: "plan" | "build";
}

function callDir(ctx: Ctx, turn: number): string {
  return turn === 0 ? ctx.dir : turnDir(ctx.run.id, ctx.task.id, turn);
}

/** One reply from the tested model, continued when it stops at the output limit. Saved, and reused on a resume. */
async function modelCall(ctx: Ctx, opts: CallOpts): Promise<string> {
  const dir = callDir(ctx, opts.turn);
  const replyFile = path.join(dir, `${opts.stem}.reply.txt`);
  const metaFile = path.join(dir, `${opts.stem}.reply.json`);
  if (readJson<{ complete?: boolean }>(metaFile)?.complete && fs.existsSync(replyFile)) return fs.readFileSync(replyFile, "utf8");

  setStep(ctx, opts.label);
  const stop = (info: Pick<ErrorFile, "source" | "kind" | "message" | "help" | "diagnosis" | "requestFile">) =>
    new StopError({ ...info, step: opts.turn === 0 ? "criteria" : "turn", turn: opts.turn, call: opts.retryStem ?? opts.stem });
  const log = (label: string, stem: string, reply: ModelReply | null, error?: string, failure?: ModelCallError | null) => {
    // An API that reports tokens and no cost: the cost is worked out from the prices entered with the run.
    const worked = reply && reply.costUsd === null ? costOf(reply.usage, ctx.run.model.settings) : null;
    const row: CallRecord = {
      at: new Date().toISOString(),
      turn: opts.turn,
      step: opts.step,
      call: stem,
      label,
      model: reply?.model ?? ctx.run.model.modelId,
      provider: reply?.provider ?? null,
      stop: reply?.stop ?? "error",
      rawStop: reply?.rawStop ?? null,
      attempts: reply?.attempts ?? failure?.attempts ?? 1,
      latencyMs: reply?.latencyMs ?? 0,
      inputTokens: reply?.usage.inputTokens ?? 0,
      outputTokens: reply?.usage.outputTokens ?? 0,
      reasoningTokens: reply?.usage.reasoningTokens ?? 0,
      cachedTokens: reply?.usage.cachedTokens ?? 0,
      costUsd: reply?.costUsd ?? worked,
      ...(worked !== null ? { costFrom: "prices" as const } : {}),
      ...(error ? { error } : {}),
      ...(failure?.diagnosis ? { status: failure.diagnosis.status, errorType: failure.diagnosis.errorType, requestId: failure.diagnosis.requestId } : {}),
    };
    appendLine(path.join(ctx.dir, "calls.jsonl"), JSON.parse(scrub(JSON.stringify(row))) as CallRecord);
  };

  const limitText = `${ctx.run.model.settings.maxOutputTokens.toLocaleString("en-GB")} tokens per reply`;
  let turns = opts.turns;
  let reply = "";
  let pieces = 0;
  let lastStop = "stop";
  let lastOutputTokens = 0;
  for (let k = 0; ; k += 1) {
    const stem = k === 0 ? opts.stem : `${opts.stem}.cont-${k}`;
    const label = k === 0 ? opts.label : `${opts.label} (continued, part ${k + 1})`;
    const accepted = await filesAccepted(ctx);
    const request: ModelRequest = {
      system: opts.system,
      turns: turns.map((turn) => (turn.role === "assistant" ? turn : { ...turn, parts: fitParts(turn.parts, accepted) })),
      json: opts.json ?? true,
      phase: opts.phase ?? (opts.step === "file" || opts.step === "program" ? "build" : "plan"),
      label,
      meta: { runId: ctx.run.id, taskId: ctx.task.id, step: opts.step, turn: opts.turn, ...(opts.file ? { file: opts.file } : {}) },
      signal: ctx.signal,
    };
    writeScrubbedJson(path.join(dir, `${stem}.request.json`), {
      label,
      at: new Date().toISOString(),
      note: "The request body as sent, without headers. Picture bytes are replaced by a short reference.",
      body: ctx.client.describe(request),
    });
    let got: ModelReply;
    try {
      got = await ctx.client.call(request);
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      const failure = error instanceof ModelCallError ? error : null;
      const message = scrubError(error);
      log(label, stem, null, message, failure);
      throw stop({
        source: "model",
        kind: failure?.kind ?? "transport",
        message: `${label}: ${message}${failure && failure.attempts > 1 ? ` (after ${failure.attempts} attempts)` : ""}`,
        help: failure ? MODEL_ERROR_HELP[failure.kind] : "The call to the model failed.",
        ...(failure?.diagnosis ? { diagnosis: { ...failure.diagnosis, attempts: failure.attempts } } : {}),
        requestFile: `${opts.turn === 0 ? "" : `turn-${opts.turn}/`}${stem}.request.json`,
      });
    }
    log(label, stem, got);
    pieces += 1;
    lastStop = got.stop;
    lastOutputTokens = got.usage.outputTokens;
    if (got.stop === "refused") {
      throw stop({ source: "model", kind: "refused", message: `${label}: the model refused to answer.`, help: MODEL_ERROR_HELP.refused });
    }
    if (k > 0 || got.stop === "length") writeFileAtomic(path.join(dir, `${opts.stem}.part-${k + 1}.txt`), scrub(got.text));
    const stitched = k === 0 ? got.text : (opts.stitch ?? stitchDeliverableText)(reply, got.text);
    const progressed = stitched !== reply;
    reply = stitched;
    if (got.stop !== "length" || !progressed) break;
    if (k >= DELIVERABLE_CONTINUATIONS) {
      throw stop({
        source: "output",
        kind: "cut_off",
        message: `${opts.label}: the reply was still cut off at the output limit (${limitText}) after ${DELIVERABLE_CONTINUATIONS} continuations.`,
        help: "The limit is the maximum output tokens entered for this model. If the model allows more, start a new run with its true maximum. If that is its maximum, lower its effort or thinking setting.",
      });
    }
    // The cut-off reply becomes the model's previous message, and it is asked for the missing end.
    turns = [...opts.turns, assistant(reply), user([text(opts.continueText ?? continuationFollowUp())])];
  }
  if (!reply.trim() && lastStop === "length") {
    // Seen in a live run: with a high effort setting the whole limit went on thinking.
    throw stop({
      source: "output",
      kind: "cut_off",
      message: `${opts.label}: the model reached its output limit (${lastOutputTokens.toLocaleString("en-GB")} tokens used; the limit for this run is ${limitText}) before it wrote any text. Where a model thinks before it answers, the thinking counts against the same limit.`,
      help: "The limit is the maximum output tokens entered for this model. If the model allows more, start a new run with its true maximum. If that is its maximum, lower its effort or thinking setting. A retry sends the same request with the same limit.",
    });
  }
  if (!reply.trim()) throw stop({ source: "model", kind: "empty", message: `${opts.label}: the model returned no text.`, help: MODEL_ERROR_HELP.empty });
  writeFileAtomic(replyFile, scrub(reply));
  writeJson(metaFile, { complete: true, pieces, stop: lastStop, chars: reply.length });
  return reply;
}

function short(message: string, limit = 700): string {
  const flat = message.replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}

/**
 * A reply is used; if it cannot be, the model is told why once and asked again.
 * A second reply that cannot be used stops the run.
 */
async function withRepair<T>(ctx: Ctx, opts: CallOpts & { what: "built" | "applied" | "read"; use: (reply: string) => Promise<T> | T }): Promise<T> {
  const dir = callDir(ctx, opts.turn);
  const first = await modelCall(ctx, opts);
  let problem: string;
  try {
    return await opts.use(first);
  } catch (error) {
    if (ctx.signal.aborted || error instanceof StopError) throw error;
    problem = short(scrubError(error));
  }
  writeJson(path.join(dir, `${opts.stem}.problem.json`), { reply: `${opts.stem}.reply.txt`, problem, next: "The model is told this once and asked again." });
  const second = await modelCall(ctx, {
    ...opts,
    stem: `${opts.stem}.repair`,
    retryStem: opts.stem,
    label: `${opts.label} (repair request)`,
    turns: [...opts.turns, assistant(first), user([text(repairText(problem, opts.what))])],
  });
  try {
    return await opts.use(second);
  } catch (error) {
    if (ctx.signal.aborted || error instanceof StopError) throw error;
    const again = short(scrubError(error));
    writeJson(path.join(dir, `${opts.stem}.repair.problem.json`), { reply: `${opts.stem}.repair.reply.txt`, problem: again });
    throw new StopError({
      source: "output",
      kind: "broken_output",
      message: `${opts.label}: the reply could not be ${opts.what}, and neither could the reply to the one repair request. First problem: ${problem} Second problem: ${again}`,
      help: "The model broke this step twice. Retry the step, or judge the last good output if there is one.",
      step: opts.turn === 0 ? "criteria" : "turn",
      turn: opts.turn,
      call: opts.stem,
    });
  }
}

function rel(ctx: Ctx, abs: string): string {
  return path.relative(ctx.dir, abs).replace(/\\/g, "/");
}

function record(ctx: Ctx, file: BuiltFile): BuiltRecord {
  const bytes = fs.readFileSync(file.absPath);
  return {
    id: file.id,
    kind: file.kind,
    filename: file.filename,
    path: rel(ctx, file.absPath),
    folder: file.folder ? rel(ctx, file.folder) : null,
    entry: file.folder && file.entryPath ? path.relative(file.folder, file.entryPath).replace(/\\/g, "/") : null,
    bytes: bytes.byteLength,
    sha256: sha256(bytes),
    ...(file.notes?.length ? { notes: [...new Set(file.notes)] } : {}),
  };
}

async function filesAccepted(ctx: Ctx): Promise<AcceptedFiles> {
  const file = path.join(runDir(ctx.run.id), "accepted.json");
  const saved = readJson<AcceptedFiles>(file);
  if (saved?.source) return saved;
  const found = await lookupAccepted(ctx.run.model);
  writeJson(file, found);
  return found;
}

/** The model's view of a file it built, with the platform's build notes after the file's facts. */
async function ownView(ctx: Ctx, file: BuiltRecord): Promise<PreparedFile> {
  const send = await filesAccepted(ctx);
  const budget: SendBudget = { imagesLeft: send.maxImages, bytesLeft: send.requestBytes };
  const view = await prepareFile(sourceOf(ctx, file), "YOUR FILE", "model", { includeSource: false, delivered: true, send, budget });
  if (file.notes?.length) {
    view.parts.splice(1, 0, `BUILD NOTES for ${file.filename} (what the platform did while building it):\n${file.notes.map((note) => `  - ${note}`).join("\n")}`);
  }
  return view;
}

function sourceOf(ctx: Ctx, file: BuiltRecord): SourceFile {
  return {
    id: file.id,
    name: file.filename,
    absPath: path.join(ctx.dir, file.path),
    ...(file.folder && file.entry ? { site: { dir: path.join(ctx.dir, file.folder), entry: file.entry } } : {}),
  };
}

function viewSummary(view: PreparedFile, pictures: { file: string; label: string }[]) {
  return {
    id: view.id,
    name: view.name,
    delivery: view.delivery,
    page: view.page ?? null,
    text: view.parts.filter((part): part is string => typeof part === "string"),
    pictures,
  };
}

/**
 * A generator that fails for a reason the tested model cannot fix (the platform's key,
 * its credit, an outage) stops the run as the platform's fault. One that would not make
 * what was asked is a problem with the request, and the model is told like any other.
 */
function generatorStop(ctx: Ctx, turn: number, error: unknown): never {
  if (!ctx.signal.aborted && error instanceof FontUnavailableError) {
    throw new StopError({
      source: "platform",
      kind: "font_unavailable",
      message: `Turn ${turn}: ${error.message}`,
      help: "This is not the model's fault and not a failed program. The font was looked for on this machine, among the task's attached files and in the Google Fonts collection. Install the font on this machine or attach its file to the task, check that the machine can reach raw.githubusercontent.com, and retry the step.",
      step: "turn",
      turn,
      call: null,
    });
  }
  if (!ctx.signal.aborted && error instanceof GeneratorError && error.kind === "platform") {
    throw new StopError({
      source: "platform",
      kind: "generator_failed",
      message: `Turn ${turn}: generated media could not be made. ${scrub(error.message)}`,
      help: "This is not the model's fault. Media already made is kept and is not paid for again. Fix the cause (the OpenRouter key and its credit are the platform's own) and retry the step.",
      step: "turn",
      turn,
      call: null,
    });
  }
  throw error;
}

/** Finished videos and PDFs of this task, kept so the build that follows a trial build does not encode them a second time. */
const buildCache = (ctx: Ctx) => path.join(ctx.dir, "build-cache");

/**
 * A trial build in a scratch folder: proves a composition builds before it is accepted.
 * Generated media is made here, once, and kept in the task's media folder, so the real
 * build that follows uses the same files.
 */
async function trialBuild(ctx: Ctx, turn: number, composition: Composition, laterFiles: string[] = []): Promise<void> {
  const scratch = path.join(callDir(ctx, turn), ".trial");
  fs.rmSync(scratch, { recursive: true, force: true });
  try {
    await buildComposition({ composition, outDir: scratch, filesByName: ctx.names, media: ctx.media, turn, trial: true, laterFiles, cacheDir: buildCache(ctx) });
  } catch (error) {
    generatorStop(ctx, turn, error);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** Build a turn's files and take the views the model and the run page will see. Ends by writing built.json. */
async function buildTurn(ctx: Ctx, turn: number, composition: Composition): Promise<BuiltRecord[]> {
  const dir = turnDir(ctx.run.id, ctx.task.id, turn);
  setStep(ctx, `Turn ${turn}: building the files`);
  writeJson(path.join(dir, "composition.json"), composition);
  const out = path.join(dir, "out");
  fs.rmSync(out, { recursive: true, force: true });
  const built = (await buildComposition({ composition, outDir: out, filesByName: ctx.names, media: ctx.media, turn, cacheDir: buildCache(ctx) }).catch((error) => generatorStop(ctx, turn, error))).map((file) => record(ctx, file));
  await recordTurn(ctx, turn, built);
  return built;
}

/** Open a turn's files, save what the model and the run page will see of them, and write built.json. */
async function recordTurn(ctx: Ctx, turn: number, built: BuiltRecord[]): Promise<void> {
  const dir = turnDir(ctx.run.id, ctx.task.id, turn);
  setStep(ctx, `Turn ${turn}: opening the files`);
  const views = [];
  for (const [index, file] of built.entries()) {
    const view = await ownView(ctx, file);
    views.push(viewSummary(view, saveViewImages(view, path.join(dir, "views"), `file-${index + 1}`)));
  }
  writeJson(path.join(dir, "view.json"), { note: "What the model is shown of these files on the next turn, apart from the composition entry.", files: views });
  writeJson(path.join(dir, "built.json"), { turn, files: built });
}

function builtAt(ctx: Ctx, turn: number): BuiltRecord[] | null {
  return readJson<{ files: BuiltRecord[] }>(path.join(turnDir(ctx.run.id, ctx.task.id, turn), "built.json"))?.files ?? null;
}

function latestBuiltTurn(ctx: Ctx, upTo: number): number | null {
  for (let turn = upTo; turn >= 1; turn -= 1) if (builtAt(ctx, turn)) return turn;
  return null;
}

async function inputViews(ctx: Ctx): Promise<PreparedFile[]> {
  const send = await filesAccepted(ctx);
  const inputs = ctx.task.inputFiles;
  const perFile = send.maxImages === null ? null : Math.max(1, Math.floor(send.maxImages / Math.max(1, inputs.length)));
  const shared: SendBudget = { imagesLeft: send.maxImages, bytesLeft: send.requestBytes };
  const views: PreparedFile[] = [];
  for (const file of inputs) {
    const budget: SendBudget = { imagesLeft: perFile ?? shared.imagesLeft, bytesLeft: shared.bytesLeft };
    views.push(await prepareFile({ id: file.id, name: file.name, absPath: file.absPath }, "ATTACHED FILE", "model", { send, budget }));
    shared.bytesLeft = budget.bytesLeft;
  }
  const file = path.join(ctx.dir, "inputs-view.json");
  if (!fs.existsSync(file)) {
    writeJson(file, {
      note: "What the model is shown of the task's attached files.",
      files: views.map((view, index) => viewSummary(view, saveViewImages(view, path.join(ctx.dir, "inputs-view"), `input-${index + 1}`))),
    });
  }
  return views;
}

const criteriaReply = z.object({ criteria: z.array(z.object({ id: z.unknown().optional(), check: z.string().min(1) })).min(1) });

async function criteriaStep(ctx: Ctx, base: Part[]): Promise<Criterion[]> {
  const file = path.join(ctx.dir, "criteria.json");
  const saved = readJson<{ criteria: Criterion[] }>(file);
  if (saved) return saved.criteria;
  const criteria = await withRepair(ctx, {
    turn: 0,
    step: "criteria",
    stem: "criteria",
    label: "Writing its own checks",
    system: criteriaSystem(),
    turns: [user(base)],
    what: "read",
    use: (reply) => {
      const parsed = criteriaReply.safeParse(extractJsonObject(reply));
      if (!parsed.success) throw new Error('the reply needs "criteria": a list of {"id","check"} with at least one check');
      const rows = parsed.data.criteria.map((row) => row.check.replace(/\s+/g, " ").trim()).filter(Boolean);
      if (!rows.length) throw new Error("every check was empty");
      return rows.map((check, index) => ({ id: `c${index + 1}`, check }));
    },
  });
  writeJson(file, {
    note: "The model's own checks, written before it started. Locked: they are shown back to it unchanged on every later turn.",
    lockedAt: new Date().toISOString(),
    sha256: sha256(JSON.stringify(criteria)),
    criteria,
  });
  return criteria;
}

async function turnOne(ctx: Ctx, base: Part[]): Promise<void> {
  if (builtAt(ctx, 1)) return;
  const dir = turnDir(ctx.run.id, ctx.task.id, 1);
  const planFile = path.join(dir, "plan.json");
  let plan = readJson<TaskPlan>(planFile);
  if (!plan) {
    let planReply = "";
    const listed = await withRepair(ctx, {
      turn: 1,
      step: "plan",
      stem: "plan",
      label: "Turn 1: planning the files",
      system: planSystem(),
      turns: [user(base)],
      what: "read",
      use: (reply) => {
        const parsed = parseTaskPlan(reply);
        if (!parsed.deliverables.length) throw new Error('the plan lists no files; "deliverables" needs one object per file');
        planReply = reply;
        return parsed;
      },
    });
    plan = await withRepair(ctx, {
      turn: 1,
      step: "briefs",
      stem: "briefs",
      label: "Turn 1: writing a brief for each file",
      system: planSystem(),
      turns: [user(base), assistant(planReply), user([text(briefFollowUp())])],
      what: "read",
      use: (reply) => applyTaskBriefs(listed, reply),
    });
    writeJson(planFile, plan);
  }

  const attached = ctx.task.inputFiles.map((file) => file.name);
  const system = composeTaskInstructions(plan.deliverables, attached, plan.shared);
  const deliverables: CompositionDeliverable[] = [];
  for (const [index, planned] of plan.deliverables.entries()) {
    const others = plan.deliverables.filter((item) => item !== planned).map((item) => item.filename ?? "");
    const name = planned.filename ?? planned.id ?? `file ${index + 1}`;
    const kept = await withRepair(ctx, {
      turn: 1,
      step: "file",
      stem: `file-${index + 1}`,
      label: `Turn 1: writing ${name}`,
      system,
      turns: [user([...base, text(sliceTurnText([planned], others))])],
      file: name,
      what: "built",
      use: async (reply) => {
        const parsed = parseComposition(reply, { filesByName: ctx.names });
        const { kept: mine } = keepPlannedDeliverables<CompositionDeliverable>([planned as PlannedDeliverable], parsed.deliverables);
        const one: Composition = { deliverables: mine };
        assertPlatformBuilds(one);
        assertPlacedFilesExist(one, ctx.names, others);
        await trialBuild(ctx, 1, one, others);
        return mine;
      },
    });
    deliverables.push(...kept);
  }
  const composition: Composition = { deliverables };
  try {
    assertBuildable(composition);
    // A frame taken from another file of the task can only be checked now that every file is here.
    assertPlacedFilesExist(composition, ctx.names);
  } catch (error) {
    throw new StopError({ source: "output", kind: "broken_output", message: `Turn 1: the files do not fit together: ${scrubError(error)}`, help: "Retry the turn.", step: "turn", turn: 1, call: null });
  }
  await buildTurn(ctx, 1, composition);
}

const reviseReply = z.object({
  assessment: z
    .object({
      criteria: z.array(z.object({ id: z.string(), met: z.boolean(), note: z.string().optional() })).default([]),
      all_met: z.boolean().optional(),
      turns_to_final: z.number().optional(),
    })
    .default({ criteria: [] }),
  status: z.enum(["FINAL", "REVISE"]),
  edits: z.array(editSchema).default([]),
});

interface Outcome {
  turn: number;
  /** What the model said. */
  status: "FINAL" | "REVISE";
  /** True when the turns end here: FINAL with no edits. */
  final: boolean;
  edits: number;
  rebuilt: boolean;
  note: string | null;
}

async function reviseTurn(ctx: Ctx, turn: number, inputs: PreparedFile[], criteria: Criterion[]): Promise<Outcome> {
  const dir = turnDir(ctx.run.id, ctx.task.id, turn);
  const outcomeFile = path.join(dir, "outcome.json");
  const saved = readJson<Outcome>(outcomeFile);
  if (saved) return saved;

  const from = latestBuiltTurn(ctx, turn - 1);
  if (!from) throw new Error(`Turn ${turn} has no earlier built files to inspect`);
  const before = readJson<Composition>(path.join(turnDir(ctx.run.id, ctx.task.id, from), "composition.json"));
  if (!before) throw new Error(`Turn ${from} has no composition on disk`);
  setStep(ctx, `Turn ${turn}: showing the model its files`);
  const views = new Map<string, PreparedFile>();
  for (const file of builtAt(ctx, from) ?? []) views.set(file.id, await ownView(ctx, file));

  const result = await withRepair(ctx, {
    turn,
    step: "revise",
    stem: "revise",
    label: `Turn ${turn}: inspecting its work`,
    system: reviseSystem(),
    turns: [user(reviseParts({ body: ctx.task.body, inputs, criteria, composition: before, views, turn, turns: ctx.run.turns }))],
    what: "applied",
    use: async (reply) => {
      const parsed = reviseReply.safeParse(extractJsonObject(reply));
      if (!parsed.success) {
        const issue = parsed.error.issues.slice(0, 4).map((item) => `${item.path.join(".") || "reply"}: ${item.message}`).join("; ");
        throw new Error(`the reply does not have the required shape: ${issue}`);
      }
      const data = parsed.data;
      if (data.status === "REVISE" && !data.edits.length) throw new Error('status "REVISE" needs at least one edit. Send status "FINAL" when nothing should change');
      if (!data.edits.length) return { data, composition: null };
      const next = checkComposition(applyEdits(before, data.edits), { filesByName: ctx.names });
      assertPlatformBuilds(next);
      assertPlacedFilesExist(next, ctx.names);
      await trialBuild(ctx, turn, next);
      return { data, composition: next };
    },
  });

  writeJson(path.join(dir, "assessment.json"), { turn, inspected: `turn-${from}`, status: result.data.status, ...result.data.assessment });
  writeJson(path.join(dir, "edits.json"), { turn, appliedTo: `turn-${from}`, edits: result.data.edits });
  if (result.composition) await buildTurn(ctx, turn, result.composition);
  const outcome: Outcome = {
    turn,
    status: result.data.status,
    final: result.data.status === "FINAL" && !result.composition,
    edits: result.data.edits.length,
    rebuilt: Boolean(result.composition),
    note: result.data.status === "FINAL" && result.composition ? "The model said FINAL and also sent edits. The edits were applied and the turn was treated as REVISE." : null,
  };
  writeJson(outcomeFile, outcome);
  return outcome;
}

function writeFinal(ctx: Ctx, turn: number, endedBy: EndedBy, turnsUsed: number): FinalFile {
  const files = builtAt(ctx, turn);
  if (!files) throw new Error(`Turn ${turn} has no built files`);
  const final: FinalFile = { turn, endedBy, turnsUsed, turnsAllowed: ctx.run.turns, files };
  writeJson(path.join(ctx.dir, "final.json"), final);
  return final;
}

function testedTotals(ctx: Ctx) {
  const file = path.join(ctx.dir, "calls.jsonl");
  const rows = fs.existsSync(file)
    ? fs
        .readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as CallRecord)
    : [];
  const costs = rows.map((row) => row.costUsd).filter((value): value is number => typeof value === "number");
  return {
    calls: rows.length,
    failedCalls: rows.filter((row) => row.error).length,
    inputTokens: rows.reduce((sum, row) => sum + row.inputTokens, 0),
    outputTokens: rows.reduce((sum, row) => sum + row.outputTokens, 0),
    reasoningTokens: rows.reduce((sum, row) => sum + row.reasoningTokens, 0),
    modelSeconds: Math.round(rows.reduce((sum, row) => sum + row.latencyMs, 0) / 100) / 10,
    /** Null when the API reported no cost. */
    costUsd: costs.length ? costs.reduce((sum, value) => sum + value, 0) : null,
  };
}

/** What programTurns.ts is lent: this run's way of calling the model, opening a file and recording a turn. */
function programKit(ctx: Ctx): ProgramKit {
  const first = ctx.task.inputFiles[0];
  return {
    dir: ctx.dir,
    turnDir: (turn) => turnDir(ctx.run.id, ctx.task.id, turn),
    turnsAllowed: ctx.run.turns,
    inputsDir: first ? path.dirname(first.absPath) : "",
    media: ctx.media,
    signal: ctx.signal,
    setStep: (step) => setStep(ctx, step),
    call: (opts) => withRepair(ctx, { ...opts, what: "read" }),
    callText: (opts) => modelCall(ctx, { ...opts, step: "program", phase: "build", json: false }),
    view: (file) => ownView(ctx, file),
    recordTurn: (turn, files) => recordTurn(ctx, turn, files),
    builtAt: (turn) => builtAt(ctx, turn),
    generatorStop: (turn, error) => generatorStop(ctx, turn, error),
    stop: (info) => {
      // Nothing delivered now, and nothing from an earlier turn to fall back on: that is the model's result, not a stopped run.
      if (info.kind === "no_files" && !latestBuiltTurn(ctx, info.turn - 1)) throw new NoDeliveryError(info.turn, info.message);
      throw new StopError({ source: "output", kind: info.kind, message: info.message, help: info.help, step: "turn", turn: info.turn, call: null });
    },
  };
}

async function runTask(ctx: Ctx): Promise<void> {
  const finalFile = path.join(ctx.dir, "final.json");
  let final = readJson<FinalFile>(finalFile);
  if (!final) {
    setStep(ctx, "Reading the task's attached files");
    const inputs = await inputViews(ctx);
    const base = taskParts(ctx.task.body, inputs);
    const criteria = await criteriaStep(ctx, base);
    const programs = ctx.run.generator === "modality3" ? programKit(ctx) : null;
    try {
      if (programs) await programTurn(programs, 1, base, criteria);
      else await turnOne(ctx, base);
      ctx.state = { ...ctx.state, turnsDone: Math.max(ctx.state.turnsDone, 1) };
      let endedBy: EndedBy = "turn_cap";
      let used = 1;
      for (let turn = 2; turn <= ctx.run.turns; turn += 1) {
        const outcome = programs ? await programTurn(programs, turn, base, criteria) : await reviseTurn(ctx, turn, inputs, criteria);
        used = turn;
        ctx.state = { ...ctx.state, turnsDone: turn };
        if (outcome.final) {
          endedBy = "FINAL";
          break;
        }
      }
      const judged = latestBuiltTurn(ctx, used);
      if (!judged) throw new Error("No turn produced files");
      final = writeFinal(ctx, judged, endedBy, used);
    } catch (error) {
      if (!(error instanceof NoDeliveryError) || ctx.signal.aborted) throw error;
      // One reply and one correction were given and neither delivered a file. The task is over, with nothing to judge.
      final = { turn: error.turn, endedBy: "no_delivery", turnsUsed: error.turn, turnsAllowed: ctx.run.turns, files: [] };
      writeJson(finalFile, final);
      writeJson(path.join(ctx.dir, "no-delivery.json"), {
        note: "The model delivered no file, so the task is scored 0 and no judge was asked. Both replies and what happened to them are in the turn folder.",
        turn: error.turn,
        message: error.message,
      });
      ctx.state = { ...ctx.state, turnsDone: Math.max(ctx.state.turnsDone, error.turn) };
    }
  }
  // The tested model's key is let go as soon as no task of the run will call it again: when the turns of every task
  // are over, not when this one's are. Letting it go after the first task left the second with no key.
  if (ctx.run.taskIds.every((taskId) => fs.existsSync(path.join(taskDir(ctx.run.id, taskId), "final.json")))) dropKey(ctx.run.id);

  const scoreFile = path.join(ctx.dir, "score.json");
  if (!fs.existsSync(scoreFile) && final.endedBy === "no_delivery") {
    // Every statement is No, in every pass, with the reason as its evidence. No judge is called and nothing is spent.
    const config = judgeConfig();
    const records = Array.from({ length: JUDGE_PASSES }, (_, index) => ({
      pass: index + 1,
      answers: Object.fromEntries(ctx.task.rubric.map((statement) => [statement.id, false])),
      evidence: Object.fromEntries(ctx.task.rubric.map((statement) => [statement.id, NO_DELIVERY_EVIDENCE])),
      errors: {},
    }));
    const zero: JudgeFile = {
      ...scoreTask(ctx.task.rubric, records),
      notJudged: readJson<{ message?: string }>(path.join(ctx.dir, "no-delivery.json"))?.message ?? "The model delivered no file.",
      judge: {
        mock: false,
        model: "not judged",
        locked: config.locked,
        temperature: config.temperature,
        reasoningEffort: config.reasoningEffort,
        providerPinned: config.provider,
        route: config.route,
        providers: {},
        passes: JUDGE_PASSES,
        retriesPerStatement: 0,
        statementsPerCall: 1,
      },
      inventoryUnavailable: false,
      usage: { promptTokens: 0, outputTokens: 0, totalTokens: 0, calls: 0 },
      costUsd: 0,
      judgedAt: new Date().toISOString(),
    };
    writeJson(scoreFile, {
      taskId: ctx.task.id,
      taskTitle: ctx.task.title,
      packVersion: ctx.task.packVersion,
      rubricSha256: ctx.task.rubricSha256,
      final: { turn: final.turn, endedBy: final.endedBy, turnsUsed: final.turnsUsed, turnsAllowed: final.turnsAllowed, files: [] },
      tested: testedTotals(ctx),
      media: mediaTotals(path.join(ctx.dir, "media")),
      ...zero,
    });
  }
  if (!fs.existsSync(scoreFile)) {
    setStep(ctx, "Judging: opening the final files", { judgeProgress: null });
    try {
      const judged = await judgeTask({
        judgeDir: path.join(ctx.dir, "judge"),
        statements: ctx.task.rubric,
        outputs: final.files.map((file) => sourceOf(ctx, file)),
        inputs: ctx.task.inputFiles.map((file) => ({ id: file.id, name: file.name, absPath: file.absPath })),
        taskContext: ctx.task.taskContext,
        passes: JUDGE_PASSES,
        signal: ctx.signal,
        onProgress: (progress) => {
          ctx.state = { ...ctx.state, judgeProgress: progress, step: `Judging: pass ${progress.pass} of ${progress.passes}`, status: "running" };
          writeState(ctx.run.id, ctx.state);
        },
      });
      // A spoken line's real price is in OpenRouter's record of the call, which arrives after the sound does.
      await settleMediaCosts(path.join(ctx.dir, "media"), ctx.signal).catch(() => 0);
      writeJson(scoreFile, {
        taskId: ctx.task.id,
        taskTitle: ctx.task.title,
        packVersion: ctx.task.packVersion,
        rubricSha256: ctx.task.rubricSha256,
        final: { turn: final.turn, endedBy: final.endedBy, turnsUsed: final.turnsUsed, turnsAllowed: final.turnsAllowed, files: final.files.map((file) => ({ filename: file.filename, sha256: file.sha256, bytes: file.bytes })) },
        tested: testedTotals(ctx),
        media: mediaTotals(path.join(ctx.dir, "media")),
        ...judged,
      });
    } catch (error) {
      if (ctx.signal.aborted || !(error instanceof JudgeStopError)) throw error;
      throw new StopError({ source: "judge", kind: "judge_stopped", message: `Judging stopped: ${scrub(error.message)}`, help: "Fix the cause and retry. Answers already given are kept; only the missing ones are asked again.", step: "judge", turn: final.turn, call: null });
    }
  }
  ctx.state = { ...ctx.state, status: "done", step: "Done", judgeProgress: null };
  writeState(ctx.run.id, ctx.state);
}

function nextStepOf(runId: string, taskId: string): { step: ErrorFile["step"]; turn: number } {
  const dir = taskDir(runId, taskId);
  const final = readJson<FinalFile>(path.join(dir, "final.json"));
  if (final) return { step: "judge", turn: final.turn };
  if (!fs.existsSync(path.join(dir, "criteria.json"))) return { step: "criteria", turn: 0 };
  let turn = 1;
  if (fs.existsSync(path.join(dir, "turn-1", "built.json"))) {
    turn = 2;
    while (fs.existsSync(path.join(dir, `turn-${turn}`, "outcome.json"))) turn += 1;
  }
  return { step: "turn", turn };
}

function lastGoodTurn(runId: string, taskId: string): number | null {
  const dir = taskDir(runId, taskId);
  for (let turn = MAX_TURNS; turn >= 1; turn -= 1) if (fs.existsSync(path.join(dir, `turn-${turn}`, "built.json"))) return turn;
  return null;
}

function writeError(run: RunFile, taskId: string, info: Pick<ErrorFile, "source" | "kind" | "message" | "help" | "step" | "turn" | "call" | "diagnosis" | "requestFile">): void {
  const good = lastGoodTurn(run.id, taskId);
  const hasFinal = fs.existsSync(path.join(taskDir(run.id, taskId), "final.json"));
  const error: ErrorFile = {
    at: new Date().toISOString(),
    ...info,
    message: scrub(info.message),
    // An output from an earlier turn can be judged as it is when a later turn failed.
    canJudgeLastGood: info.step === "turn" && good !== null && !hasFinal,
    lastGoodTurn: good,
    retryNeedsKey: info.step !== "judge" && run.model.api !== "mock",
  };
  writeScrubbedJson(path.join(taskDir(run.id, taskId), "error.json"), error);
  const state = readState(run.id, taskId);
  if (state) writeState(run.id, { ...state, status: "stopped", step: "Stopped" });
  writeRun({ ...run, status: "stopped" });
}

async function executeRun(runId: string, signal: AbortSignal): Promise<void> {
  const run = readRun(runId);
  if (!run) return;
  let current = run.taskIds[0] ?? "";
  try {
    writeRun({ ...run, status: "running" });
    const client = createClient(run.model, () => heldKey(runId));
    const runQueued = async (taskId: string, taskSignal: AbortSignal) => {
      const state = readState(runId, taskId);
      if (state?.status === "done") return;
      const task = loadTask(taskId, run.packVersion);
      const ctx: Ctx = {
        run,
        task,
        dir: taskDir(runId, taskId),
        client,
        signal: taskSignal,
        names: filesByName(task),
        media: createMediaMaker({
          dir: path.join(taskDir(runId, taskId), "media"),
          // The settings the run started with, so a resumed run cannot change generator part-way.
          settings: run.generators ?? generatorSettings(),
          signal: taskSignal,
          onStatus: (text) => {
            const now = readState(runId, taskId);
            if (now?.status === "running") writeState(runId, { ...now, step: `Generating media: ${text}` });
          },
        }),
        state: state ?? { taskId, status: "queued", step: "Waiting", turnsDone: 0, judgeProgress: null, updatedAt: "" },
      };
      await runTask(ctx);
    };
    const atOnce = tasksAtOnceFrom(run.tasksAtOnce ?? 1);
    if (atOnce === 1) {
      for (const taskId of run.taskIds) {
        current = taskId;
        await runQueued(taskId, signal);
      }
    } else {
      const gate = new AbortController();
      const onParent = () => gate.abort(signal.reason);
      if (signal.aborted) gate.abort(signal.reason);
      else signal.addEventListener("abort", onParent, { once: true });
      let first: unknown;
      try {
        await mapLimit(run.taskIds, atOnce, async (taskId) => {
          if (gate.signal.aborted) return;
          try {
            await runQueued(taskId, gate.signal);
          } catch (error) {
            if (!first) {
              first = error;
              current = taskId;
              gate.abort();
            }
          }
        });
      } finally {
        signal.removeEventListener("abort", onParent);
      }
      if (first) throw first;
    }
    writeRun({ ...run, status: "done" });
  } catch (error) {
    if (error instanceof StopError) writeError(run, current, error.info);
    else {
      const next = nextStepOf(runId, current);
      writeError(run, current, {
        source: "platform",
        kind: signal.aborted ? "cancelled" : "platform_error",
        message: signal.aborted ? "The run was cancelled." : `The platform failed: ${scrubError(error)}`,
        help: signal.aborted ? "Retry to continue from this step." : "This is a fault in the platform, not in the model. Retry to continue from this step.",
        ...next,
        call: null,
      });
    }
  } finally {
    dropKey(runId);
  }
}

function launch(runId: string): Promise<void> {
  if (ACTIVE.has(runId)) throw new Error("This run is already in progress.");
  const controller = new AbortController();
  const done = executeRun(runId, controller.signal).finally(() => ACTIVE.delete(runId));
  ACTIVE.set(runId, { controller, done });
  return done;
}

export const MAX_TASKS_AT_ONCE = 32;

/** The run form's "tasks at once", kept between 1 and 32. */
export function tasksAtOnceFrom(value: unknown): number {
  if (value === undefined || value === "") return 1;
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n < 1 || n > MAX_TASKS_AT_ONCE) throw new Error(`Tasks at once must be a whole number from 1 to ${MAX_TASKS_AT_ONCE}.`);
  return n;
}

export interface StartInput {
  model: ModelSpec;
  key: string;
  turns: number;
  taskIds: string[];
  /** How many of the tasks may run at the same time. */
  tasksAtOnce?: number;
  /** A test of the platform, not a result to keep. */
  test?: boolean;
  /** Versions of the programs in use, from the setup check. */
  programs?: Record<string, string>;
  /** How the model makes its files: a composition the platform builds (the default), or programs it writes (Modality 3). */
  generator?: "composition" | "modality3";
}

/** Create the run folder, hold the key in memory, and start. Returns at once; the run goes on in the background. */
export function startRun(input: StartInput): RunFile {
  const turns = Math.round(input.turns);
  if (!Number.isFinite(turns) || turns < 1 || turns > MAX_TURNS) throw new Error(`Turns must be a whole number from 1 to ${MAX_TURNS}.`);
  const tasksAtOnce = tasksAtOnceFrom(input.tasksAtOnce ?? 1);
  if (!input.taskIds.length) throw new Error("Choose at least one task.");
  if (input.model.api !== "mock" && !input.key.trim()) throw new Error("Enter the API key for the model.");
  const packVersion = currentPackVersion();
  const tasks = input.taskIds.map((id) => loadTask(id, packVersion));
  const judge = judgeConfig();
  const id = newRunId();
  const run: RunFile = {
    id,
    createdAt: new Date().toISOString(),
    appVersion: APP_VERSION,
    packVersion,
    codeRevision: codeRevision(),
    scoringFingerprint: Object.fromEntries(tasks.map((task) => [task.id, scoringFingerprint(task.dir)])),
    model: input.model,
    turns,
    tasksAtOnce,
    taskIds: tasks.map((task) => task.id),
    // A platform check is never a result to keep.
    test: input.test === true || tasks.some((task) => task.check),
    judge: { mock: judge.mock, model: judge.mock ? "mock-judge" : judge.model, locked: judge.locked && !judge.mock, passes: JUDGE_PASSES },
    generators: generatorSettings(),
    ...(input.generator === "modality3" ? { generator: "modality3" as const } : {}),
    ...(input.programs ? { programs: input.programs } : {}),
    status: "running",
    updatedAt: "",
  };
  fs.mkdirSync(runDir(id), { recursive: true });
  writeRun(run);
  for (const task of tasks) writeState(id, { taskId: task.id, status: "queued", step: "Waiting", turnsDone: 0, judgeProgress: null, updatedAt: "" });
  holdKey(id, input.key);
  void launch(id);
  return run;
}

function stoppedTask(run: RunFile): { taskId: string; error: ErrorFile } | null {
  for (const taskId of run.taskIds) {
    const error = readJson<ErrorFile>(path.join(taskDir(run.id, taskId), "error.json"));
    if (error) return { taskId, error };
  }
  return null;
}

function archiveError(runId: string, taskId: string): void {
  const dir = taskDir(runId, taskId);
  const file = path.join(dir, "error.json");
  if (!fs.existsSync(file)) return;
  let n = 1;
  while (fs.existsSync(path.join(dir, `error-${n}.json`))) n += 1;
  fs.renameSync(file, path.join(dir, `error-${n}.json`));
}

function assertUnchanged(run: RunFile): void {
  for (const taskId of run.taskIds) {
    const now = scoringFingerprint(loadTask(taskId, run.packVersion).dir);
    if (run.scoringFingerprint[taskId] !== now) {
      throw new Error("The task files, the builder, the views or the judge changed since this run started, so continuing it would mix two versions. Start a new run.");
    }
  }
}

/**
 * A run that says "running" on disk but is not in this process was cut short by a
 * restart. It is marked stopped at the step it had reached, so it can be continued.
 */
export function settleInterrupted(runId: string): void {
  const run = readRun(runId);
  if (!run || run.status !== "running" || ACTIVE.has(runId) || run.generator === "modality3-sandbox") return;
  const taskId = run.taskIds.find((id) => readState(runId, id)?.status !== "done") ?? run.taskIds[0];
  if (!taskId) return;
  writeError(run, taskId, {
    source: "platform",
    kind: "interrupted",
    message: "The app stopped while this run was in progress.",
    help: "Retry to continue from the step it had reached. Finished steps are kept.",
    ...nextStepOf(runId, taskId),
    call: null,
  });
}

export type ResumeAction = "retry" | "judge_last_good";

/** Continue a stopped run: do the failed step again, or judge the last output that was built. */
export function resumeRun(runId: string, action: ResumeAction, key = ""): RunFile {
  settleInterrupted(runId);
  const run = readRun(runId);
  if (!run) throw new Error("Run not found.");
  if (run.generator === "modality3-sandbox") throw new Error("This run is a Modality 3 sandbox run.");
  if (ACTIVE.has(runId)) throw new Error("This run is already in progress.");
  if (run.status !== "stopped") throw new Error("This run is not stopped.");
  const stopped = stoppedTask(run);
  if (!stopped) throw new Error("This run has no recorded error to continue from.");
  assertUnchanged(run);
  const { taskId, error } = stopped;
  const dir = taskDir(runId, taskId);

  if (action === "judge_last_good") {
    if (!error.canJudgeLastGood || error.lastGoodTurn === null) throw new Error("There is no earlier built output to judge.");
    const files = readJson<{ files: BuiltRecord[] }>(path.join(dir, `turn-${error.lastGoodTurn}`, "built.json"))?.files;
    if (!files) throw new Error("The earlier output is missing from the run folder.");
    const final: FinalFile = { turn: error.lastGoodTurn, endedBy: "last_good_after_error", turnsUsed: error.turn, turnsAllowed: run.turns, files };
    writeJson(path.join(dir, "final.json"), final);
  } else if (action === "retry") {
    if (error.retryNeedsKey && !key.trim()) throw new Error("Enter the API key again. It was held in memory only and was let go when the run stopped.");
    if (error.step !== "judge") {
      const where = error.turn === 0 ? dir : path.join(dir, `turn-${error.turn}`);
      if (error.call && fs.existsSync(where)) {
        // Only the failed call is done again; the calls before it in the turn are kept.
        for (const name of fs.readdirSync(where)) if (name.startsWith(`${error.call}.`)) fs.rmSync(path.join(where, name), { force: true });
      } else if (error.turn > 0 && error.kind !== "interrupted" && error.kind !== "cancelled" && error.kind !== "platform_error") {
        fs.rmSync(where, { recursive: true, force: true });
      }
      holdKey(runId, key);
    }
  } else {
    throw new Error("Unknown action.");
  }
  archiveError(runId, taskId);
  const next: RunFile = { ...run, status: "running" };
  writeRun(next);
  void launch(runId);
  return next;
}

/**
 * Judge a finished run again without calling the tested model.
 * "missing" asks only for the statements that have no answer; answers already given are kept.
 * "replace_mock" throws away a mock judge's stand-in answers and judges with the real judge.
 */
export function rejudgeRun(runId: string, mode: "missing" | "replace_mock" = "missing"): RunFile {
  const run = readRun(runId);
  if (!run) throw new Error("Run not found.");
  if (ACTIVE.has(runId)) throw new Error("This run is already in progress.");
  if (run.status !== "done") throw new Error("Only a finished run can be re-judged.");
  assertUnchanged(run);
  const judge = judgeConfig();
  if (mode === "replace_mock" && (!run.judge.mock || judge.mock)) {
    throw new Error(run.judge.mock ? "The judge has no key yet. Put OPENROUTER_API_KEY (or, on a direct route, that route's key) in .env.local and restart the app." : "This run was not judged by the mock judge.");
  }
  let any = false;
  for (const taskId of run.taskIds) {
    const dir = taskDir(runId, taskId);
    const score = readJson<{ provisional?: boolean }>(path.join(dir, "score.json"));
    if (mode === "missing" && !score?.provisional) continue;
    any = true;
    if (mode === "replace_mock") {
      let n = 1;
      while (fs.existsSync(path.join(dir, `judge-mock-${n}`))) n += 1;
      if (fs.existsSync(path.join(dir, "judge"))) fs.renameSync(path.join(dir, "judge"), path.join(dir, `judge-mock-${n}`));
    }
    fs.rmSync(path.join(dir, "score.json"), { force: true });
    const state = readState(runId, taskId);
    if (state) writeState(runId, { ...state, status: "queued", step: "Waiting to be judged again" });
  }
  if (!any) throw new Error("Every statement already has an answer in every pass.");
  const next: RunFile = {
    ...run,
    status: "running",
    ...(mode === "replace_mock" ? { judge: { mock: false, model: judge.model, locked: judge.locked, passes: JUDGE_PASSES } } : {}),
  };
  writeRun(next);
  void launch(runId);
  return next;
}
