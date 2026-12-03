/**
 * Judges one task's final output: three independent passes over the rubric, each
 * statement in its own call, then the score.
 *
 * Everything is saved as it is made, so a stopped judging continues where it was:
 * a finished pass is never re-run, and a re-judge asks again only for the
 * statements that have no answer.
 */
import fs from "node:fs";
import path from "node:path";
import { JUDGE_PASSES, JUDGE_RETRIES, judgeConfig } from "@/config";
import { readJson, writeJson } from "@/util";
import { prepareFile, saveViewImages, type PreparedFile, type SourceFile } from "@/views/prepare";
import { gradeStatements, inventoriesForObservations, INVENTORY_UNAVAILABLE, type GradeStatement } from "./autorater";
import { scoreTask, type PassRecord, type TaskScore } from "./score";

export interface PassFile extends PassRecord {
  seed: number;
  attempts: Record<string, number>;
  model: string;
  providers: Record<string, number>;
  usage: { promptTokens: number; outputTokens: number; totalTokens: number; calls: number };
  costUsd: number;
  startedAt: string;
  finishedAt: string;
}

export interface JudgeSettings {
  /** True when no model judged: the answers are fixed stand-ins and the score is not real. */
  mock: boolean;
  model: string;
  /** The judge is locked only after it passes the comparison against gdp's current judge. */
  locked: boolean;
  temperature: number;
  reasoningEffort: string | null;
  providerPinned: string | null;
  providers: Record<string, number>;
  passes: number;
  retriesPerStatement: number;
  statementsPerCall: 1;
}

export interface JudgeFile extends TaskScore {
  judge: JudgeSettings;
  inventoryUnavailable: boolean;
  usage: { promptTokens: number; outputTokens: number; totalTokens: number; calls: number };
  costUsd: number;
  judgedAt: string;
}

/** Raised when judging cannot go on (no key, no credit). What was answered so far is saved. */
export class JudgeStopError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JudgeStopError";
  }
}

export interface JudgeTaskInput {
  judgeDir: string;
  statements: (GradeStatement & { seat: number })[];
  outputs: SourceFile[];
  inputs: SourceFile[];
  taskContext: string;
  passes?: number;
  signal?: AbortSignal;
  onProgress?: (progress: { pass: number; passes: number; answered: number; total: number }) => void;
}

function describeView(file: PreparedFile, role: string, pictures: { file: string; label: string }[]) {
  return {
    role,
    id: file.id,
    name: file.name,
    sha256: file.sha256,
    bytes: file.bytes,
    delivery: file.delivery,
    page: file.page ?? null,
    parts: file.parts.map((part) =>
      typeof part === "string" ? { type: "text", text: part } : part.kind === "text" ? { type: "file-text", label: part.label, chars: part.text.length } : { type: "picture", label: part.label, mime: part.mime },
    ),
    pictures,
  };
}

export async function judgeTask(input: JudgeTaskInput): Promise<JudgeFile> {
  const config = judgeConfig();
  const passes = input.passes ?? JUDGE_PASSES;
  fs.mkdirSync(input.judgeDir, { recursive: true });

  const outputs: PreparedFile[] = [];
  for (const file of input.outputs) outputs.push(await prepareFile(file, "CONSIDERED OUTPUT", "judge", { delivered: true }));
  const inputs: PreparedFile[] = [];
  for (const file of input.inputs) inputs.push(await prepareFile(file, "SUBMITTED INPUT", "judge"));
  const viewsDir = path.join(input.judgeDir, "views");
  writeJson(path.join(input.judgeDir, "observation.json"), {
    note: "What the judge was shown. Pictures are in the views folder; a file's own text is the file in the output folder.",
    outputs: outputs.map((file, index) => describeView(file, "CONSIDERED OUTPUT", saveViewImages(file, viewsDir, `output-${index + 1}`))),
    inputs: inputs.map((file, index) => describeView(file, "SUBMITTED INPUT", saveViewImages(file, viewsDir, `input-${index + 1}`))),
  });

  const usage = { promptTokens: 0, outputTokens: 0, totalTokens: 0, calls: 0 };
  let costUsd = 0;
  const providers: Record<string, number> = {};
  const grade = { statements: input.statements, outputs, inputs, taskContext: input.taskContext, signal: input.signal };

  type InventoryFile = { byKey: Record<string, string[]>; usage: typeof usage; costUsd: number; providers: Record<string, number> };
  const inventoryFile = path.join(input.judgeDir, "inventory.json");
  let inventory = readJson<InventoryFile>(inventoryFile);
  if (!inventory?.byKey) {
    const spent: Omit<InventoryFile, "byKey"> = { usage: { promptTokens: 0, outputTokens: 0, totalTokens: 0, calls: 0 }, costUsd: 0, providers: {} };
    const byKey = await inventoriesForObservations({
      ...grade,
      onUsage: (row) => {
        spent.usage.calls += 1;
        spent.usage.promptTokens += row.promptTokens;
        spent.usage.outputTokens += row.outputTokens;
        spent.usage.totalTokens += row.totalTokens;
        spent.costUsd += row.costUsd;
        spent.providers[row.provider ?? "unknown"] = (spent.providers[row.provider ?? "unknown"] ?? 0) + 1;
      },
    });
    inventory = { byKey, ...spent };
    writeJson(inventoryFile, { note: "Defects the judge listed once, before grading. Hints for the passes, not verdicts.", ...inventory });
  }
  const inventoryByKey = inventory.byKey;

  const records: PassFile[] = [];
  for (let pass = 1; pass <= passes; pass += 1) {
    const file = path.join(input.judgeDir, `pass-${pass}.json`);
    const saved = readJson<PassFile>(file);
    const missing = input.statements.filter((s) => saved?.answers[s.id] === undefined);
    if (saved && !missing.length) {
      records.push(saved);
      continue;
    }
    const startedAt = saved?.startedAt ?? new Date().toISOString();
    const base: PassFile = saved ?? {
      pass,
      seed: pass,
      answers: {},
      evidence: {},
      errors: {},
      attempts: {},
      model: config.mock ? "mock-judge" : config.model,
      providers: {},
      usage: { promptTokens: 0, outputTokens: 0, totalTokens: 0, calls: 0 },
      costUsd: 0,
      startedAt,
      finishedAt: startedAt,
    };
    let lastWrite = 0;
    const merge = (result: Awaited<ReturnType<typeof gradeStatements>>): PassFile => {
      const errors = { ...base.errors, ...result.errors };
      for (const id of Object.keys(result.answers)) delete errors[id];
      const merged: Record<string, number> = { ...base.providers };
      for (const [name, count] of Object.entries(result.providers)) merged[name] = (merged[name] ?? 0) + count;
      return {
        ...base,
        answers: { ...base.answers, ...result.answers },
        evidence: { ...base.evidence, ...result.evidence },
        errors,
        attempts: { ...base.attempts, ...result.attempts },
        providers: merged,
        usage: {
          promptTokens: base.usage.promptTokens + result.usage.promptTokens,
          outputTokens: base.usage.outputTokens + result.usage.outputTokens,
          totalTokens: base.usage.totalTokens + result.usage.totalTokens,
          calls: base.usage.calls + result.usage.calls,
        },
        costUsd: base.costUsd + result.costUsd,
        finishedAt: new Date().toISOString(),
      };
    };
    const result = await gradeStatements({
      ...grade,
      statements: missing,
      inventoryByKey,
      seed: pass,
      onStatement: (partial) => {
        const now = Date.now();
        const answered = Object.keys(base.answers).length + Object.keys(partial.answers).length;
        input.onProgress?.({ pass, passes, answered, total: input.statements.length });
        // Save progress every few seconds, so a crash mid-pass keeps the answers already paid for.
        if (now - lastWrite > 3_000) {
          lastWrite = now;
          writeJson(file, merge(partial));
        }
      },
    });
    const done = merge(result);
    writeJson(file, done);
    records.push(done);
    if (result.fatal) throw new JudgeStopError(result.fatal);
  }

  for (const record of records) {
    usage.calls += record.usage.calls;
    usage.promptTokens += record.usage.promptTokens;
    usage.outputTokens += record.usage.outputTokens;
    usage.totalTokens += record.usage.totalTokens;
    costUsd += record.costUsd;
    for (const [name, count] of Object.entries(record.providers)) providers[name] = (providers[name] ?? 0) + count;
  }
  usage.calls += inventory.usage?.calls ?? 0;
  usage.promptTokens += inventory.usage?.promptTokens ?? 0;
  usage.outputTokens += inventory.usage?.outputTokens ?? 0;
  usage.totalTokens += inventory.usage?.totalTokens ?? 0;
  costUsd += inventory.costUsd ?? 0;
  for (const [name, count] of Object.entries(inventory.providers ?? {})) providers[name] = (providers[name] ?? 0) + count;

  const score = scoreTask(input.statements, records);
  const out: JudgeFile = {
    ...score,
    judge: {
      mock: config.mock,
      model: config.mock ? "mock-judge" : config.model,
      locked: config.locked && !config.mock,
      temperature: config.temperature,
      reasoningEffort: config.reasoningEffort,
      providerPinned: config.provider,
      providers,
      passes,
      retriesPerStatement: JUDGE_RETRIES,
      statementsPerCall: 1,
    },
    inventoryUnavailable: Object.values(inventoryByKey).some((rows) => rows.includes(INVENTORY_UNAVAILABLE)),
    usage,
    costUsd,
    judgedAt: new Date().toISOString(),
  };
  writeJson(path.join(input.judgeDir, "judge.json"), out);
  return out;
}
