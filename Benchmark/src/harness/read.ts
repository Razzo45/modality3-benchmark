/**
 * Reads a run folder into the shape the pages show. Nothing here writes, apart
 * from marking a run that a restart cut short as stopped.
 */
import fs from "node:fs";
import path from "node:path";
import { describeMedia, type MediaItem, type MediaTotals, type MediaTurn } from "@/generators/media";
import type { JudgeFile } from "@/judge/judgeTask";
import { readJson, readLines } from "@/util";
import type { Criterion } from "./prompts";
import { isActive, settleInterrupted } from "./run";
import { listRunIds, readRun, readState, taskDir, type BuiltRecord, type CallRecord, type ErrorFile, type FinalFile, type RunFile, type TaskState } from "./store";

interface ViewFile {
  id: string;
  name: string;
  delivery?: string;
  page: { consoleErrors: string[]; requests: { url: string; status: number | null; outcome: string }[]; failure: string | null } | null;
  text: string[];
  pictures: { file: string; label: string }[];
}

export interface TurnView {
  turn: number;
  /** Requests and replies saved for this turn, as paths relative to the task folder. */
  calls: { name: string; request: string | null; reply: string | null; problem: string | null }[];
  built: BuiltRecord[] | null;
  views: { id: string; name: string; delivery: string | null; html: boolean; text: string[]; consoleErrors: string[]; requests: { url: string; status: number | null; outcome: string }[]; failure: string | null; pictures: { path: string; label: string }[] }[];
  assessment: { status?: string; inspected?: string; criteria?: { id: string; met: boolean; note?: string }[]; all_met?: boolean; turns_to_final?: number } | null;
  edits: unknown[] | null;
  outcome: { status: string; final: boolean; edits: number; rebuilt: boolean; note: string | null } | null;
}

export interface ScoreFile extends JudgeFile {
  taskId: string;
  taskTitle: string;
  final: { turn: number; endedBy: string; turnsUsed: number; turnsAllowed: number; files: { filename: string; sha256: string; bytes: number }[] };
  tested: { calls: number; failedCalls: number; inputTokens: number; outputTokens: number; reasoningTokens: number; modelSeconds: number; costUsd: number | null };
  /** What the platform's generators made for this task and what that cost. Absent on scores made before the generators existed. */
  media?: MediaTotals;
}

export interface TaskView {
  taskId: string;
  state: TaskState | null;
  error: ErrorFile | null;
  pastErrors: ErrorFile[];
  criteria: { criteria: Criterion[]; sha256: string; lockedAt: string } | null;
  inputs: { name: string; delivery: string | null; text: string[]; pictures: { path: string; label: string }[] }[];
  turns: TurnView[];
  final: FinalFile | null;
  score: ScoreFile | null;
  /** Pictures, clips and speech the platform's generators made for this task. Null when none was asked for. */
  media: { items: MediaItem[]; totals: MediaTotals; turns: MediaTurn[] } | null;
  calls: CallRecord[];
}

export interface RunView {
  run: RunFile;
  active: boolean;
  tasks: TaskView[];
}

function callsIn(dir: string, prefix: string): TurnView["calls"] {
  if (!fs.existsSync(dir)) return [];
  const names = fs.readdirSync(dir);
  const stems = [...new Set(names.filter((name) => name.endsWith(".request.json")).map((name) => name.slice(0, -".request.json".length)))];
  const order = (stem: string) => {
    const base = stem.split(".")[0]!;
    const rank = base === "criteria" ? 0 : base === "plan" ? 1 : base === "briefs" ? 2 : base.startsWith("file-") ? 3 + Number(base.slice(5)) / 1000 : base === "inspect" ? 1 : base === "program" ? 5 : base === "program-fix" ? 6 : 9;
    return rank + (stem.includes(".repair") ? 0.0005 : 0) + (Number(stem.match(/\.cont-(\d+)$/)?.[1] ?? 0) / 100000);
  };
  return stems
    .sort((a, b) => order(a) - order(b))
    .map((stem) => ({
      name: stem,
      request: `${prefix}${stem}.request.json`,
      reply: names.includes(`${stem}.reply.txt`) ? `${prefix}${stem}.reply.txt` : null,
      problem: readJson<{ problem: string }>(path.join(dir, `${stem}.problem.json`))?.problem ?? null,
    }));
}

function readTask(runId: string, taskId: string): TaskView {
  const dir = taskDir(runId, taskId);
  const turns: TurnView[] = [];
  for (let turn = 1; fs.existsSync(path.join(dir, `turn-${turn}`)); turn += 1) {
    const at = path.join(dir, `turn-${turn}`);
    const prefix = `turn-${turn}/`;
    const view = readJson<{ files: ViewFile[] }>(path.join(at, "view.json"));
    turns.push({
      turn,
      calls: callsIn(at, prefix),
      built: readJson<{ files: BuiltRecord[] }>(path.join(at, "built.json"))?.files ?? null,
      views: (view?.files ?? []).map((file) => ({
        id: file.id,
        name: file.name,
        delivery: file.delivery ?? null,
        html: Boolean(file.page),
        text: file.text ?? [],
        consoleErrors: file.page?.consoleErrors ?? [],
        requests: file.page?.requests ?? [],
        failure: file.page?.failure ?? null,
        pictures: file.pictures.map((picture) => ({ path: `${prefix}views/${picture.file}`, label: picture.label })),
      })),
      assessment: readJson<TurnView["assessment"]>(path.join(at, "assessment.json")),
      edits: readJson<{ edits: unknown[] }>(path.join(at, "edits.json"))?.edits ?? null,
      outcome: readJson<TurnView["outcome"]>(path.join(at, "outcome.json")),
    });
  }
  const pastErrors: ErrorFile[] = [];
  for (let n = 1; fs.existsSync(path.join(dir, `error-${n}.json`)); n += 1) {
    const past = readJson<ErrorFile>(path.join(dir, `error-${n}.json`));
    if (past) pastErrors.push(past);
  }
  const inputs = readJson<{ files: ViewFile[] }>(path.join(dir, "inputs-view.json"));
  return {
    taskId,
    state: readState(runId, taskId),
    error: readJson<ErrorFile>(path.join(dir, "error.json")),
    pastErrors,
    criteria: readJson<TaskView["criteria"]>(path.join(dir, "criteria.json")),
    inputs: (inputs?.files ?? []).map((file) => ({ name: file.name, delivery: file.delivery ?? null, text: file.text ?? [], pictures: file.pictures.map((picture) => ({ path: `inputs-view/${picture.file}`, label: picture.label })) })),
    turns,
    final: readJson<FinalFile>(path.join(dir, "final.json")),
    score: readJson<ScoreFile>(path.join(dir, "score.json")),
    media: describeMedia(path.join(dir, "media")),
    calls: readLines<CallRecord>(path.join(dir, "calls.jsonl")),
  };
}

export function describeRun(runId: string): RunView | null {
  settleInterrupted(runId);
  const run = readRun(runId);
  if (!run) return null;
  return { run, active: isActive(runId), tasks: run.taskIds.map((taskId) => readTask(runId, taskId)) };
}

export interface RunRow {
  id: string;
  createdAt: string;
  status: string;
  model: string;
  api: string;
  turns: number;
  /** A run made to check the platform: marked so when it was started, or made with the mock model. */
  test: boolean;
  judge: { mock: boolean; model: string; locked: boolean };
  tasks: { taskId: string; step: string; score: number | null; provisional: boolean; endedBy: string | null }[];
}

export function listRuns(): RunRow[] {
  const rows: RunRow[] = [];
  for (const id of listRunIds()) {
    settleInterrupted(id);
    const run = readRun(id);
    if (!run) continue;
    rows.push({
      id,
      createdAt: run.createdAt,
      status: run.status,
      model: run.model.modelId,
      api: run.model.api,
      turns: run.turns,
      test: run.test === true || run.model.api === "mock",
      judge: run.judge,
      tasks: run.taskIds.map((taskId) => {
        const dir = taskDir(id, taskId);
        const score = readJson<ScoreFile>(path.join(dir, "score.json"));
        return {
          taskId,
          step: readState(id, taskId)?.step ?? "",
          score: score?.score ?? null,
          provisional: score?.provisional ?? false,
          endedBy: readJson<FinalFile>(path.join(dir, "final.json"))?.endedBy ?? null,
        };
      }),
    });
  }
  return rows;
}
