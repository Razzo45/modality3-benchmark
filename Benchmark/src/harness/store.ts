/**
 * The run folder. Everything a run does is a file here, written as it happens, so
 * a run can be read, checked and continued from disk alone. The tested model's key
 * is never part of anything written.
 *
 *   runs/<runId>/run.json                  what was run: model, settings, turns, versions
 *   runs/<runId>/<taskId>/state.json       where the task stands
 *   runs/<runId>/<taskId>/criteria.json    the model's own checks, locked with a hash
 *   runs/<runId>/<taskId>/calls.jsonl      one line per model call: tokens, time, cost, stop
 *   runs/<runId>/<taskId>/turn-N/          requests, replies, composition, built files, views
 *   runs/<runId>/<taskId>/media/           generated pictures, clips and speech, each with its request and cost, and the ledger
 *   runs/<runId>/<taskId>/final.json       which turn's output is judged, and why the turns ended
 *   runs/<runId>/<taskId>/judge/           what the judge saw, the inventory, each pass
 *   runs/<runId>/<taskId>/score.json       the score
 *   runs/<runId>/<taskId>/error.json       why the run stopped, when it did
 */
import fs from "node:fs";
import path from "node:path";
import { runsDir } from "@/config";
import type { GeneratorSettings } from "@/generators/settings";
import type { CallDiagnosis } from "@/providers/errors";
import type { ModelSpec } from "@/providers/types";
import { readJson, writeJson } from "@/util";

export type RunStatus = "running" | "stopped" | "done";

export interface RunFile {
  id: string;
  createdAt: string;
  appVersion: string;
  packVersion: string;
  /** The platform's git revision when the run started. */
  codeRevision: string;
  /** Hash of the task files, the builder, the views and the judge. A run resumes only while it is unchanged. */
  scoringFingerprint: Record<string, string>;
  /** The tested model as entered. The key is not stored. */
  model: ModelSpec;
  /** Turns per task, counting the first. */
  turns: number;
  /** How many tasks of this run may be in progress at once. Absent on older runs, which means one. */
  tasksAtOnce?: number;
  taskIds: string[];
  /** True for a run made to check the platform. Its score is not a benchmark result. */
  test?: boolean;
  judge: { mock: boolean; model: string; locked: boolean; passes: number };
  /** The media generators as they were when the run started. Absent on runs made before the generators existed. */
  generators?: GeneratorSettings;
  /**
   * How the tested model makes its files. Absent: the composition loop. "modality3": it writes
   * Node programs the platform runs (src/harness/programTurns.ts). "modality3-sandbox" marks a
   * run made by the earlier, separate Modality 3 loop; such a run cannot be continued.
   */
  generator?: "modality3" | "modality3-sandbox";
  /** The programs the run was made with (browser and so on), as the setup check found them. */
  programs?: Record<string, string>;
  status: RunStatus;
  updatedAt: string;
}

export type TaskStatus = "queued" | "running" | "stopped" | "done";
/** no_delivery: the model's reply and its one corrected reply delivered no file in any turn. The task is scored 0 without a judge. */
export type EndedBy = "FINAL" | "turn_cap" | "last_good_after_error" | "no_delivery";

export interface TaskState {
  taskId: string;
  status: TaskStatus;
  /** What is happening now, in plain words. */
  step: string;
  /** The highest turn that has finished. */
  turnsDone: number;
  judgeProgress: { pass: number; passes: number; answered: number; total: number } | null;
  updatedAt: string;
}

export interface ErrorFile {
  at: string;
  /** model: the tested model's call failed. output: its reply could not be built or applied twice. judge: judging could not go on. platform: anything else. */
  source: "model" | "output" | "judge" | "platform";
  kind: string;
  message: string;
  help: string;
  /** The step that failed. A retry does this step again. */
  step: "criteria" | "turn" | "judge";
  turn: number;
  /** The call that failed, as the file name stem in the turn folder. */
  call: string | null;
  /** True when a built output from an earlier turn exists and can be judged as it is. */
  canJudgeLastGood: boolean;
  lastGoodTurn: number | null;
  /** True when retrying needs the tested model's key again. */
  retryNeedsKey: boolean;
  /** For a failed model call: which API, which status and what the API said, with any key removed. */
  diagnosis?: CallDiagnosis & { attempts: number };
  /** The saved request of the call that failed, relative to the task folder. */
  requestFile?: string;
}

export interface FinalFile {
  /** The turn whose built files are judged. */
  turn: number;
  endedBy: EndedBy;
  turnsUsed: number;
  turnsAllowed: number;
  files: BuiltRecord[];
}

export interface BuiltRecord {
  id: string;
  kind: string;
  filename: string;
  /** Paths relative to the task folder. */
  path: string;
  folder: string | null;
  entry: string | null;
  bytes: number;
  sha256: string;
  /** What the platform did while building the file that the composition did not ask for in so many words (a font stood in for, a file rewritten). */
  notes?: string[];
}

export interface CallRecord {
  at: string;
  turn: number;
  step: string;
  call: string;
  label: string;
  model: string;
  provider: string | null;
  stop: string;
  rawStop: string | null;
  attempts: number;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  costUsd: number | null;
  /** "prices": worked out from the token counts and the prices entered with the run, because the API reported no cost. Absent: the API's own figure. */
  costFrom?: "prices";
  /** Set when the call failed. */
  error?: string;
  /** The HTTP status of a failed call, when an answer arrived. */
  status?: number | null;
  errorType?: string | null;
  requestId?: string | null;
}

export const RUN_ID = /^[0-9]{8}-[0-9]{6}-[a-z0-9]{4}$/;

export function runDir(runId: string): string {
  if (!RUN_ID.test(runId)) throw new Error("Not a run id");
  return path.join(runsDir(), runId);
}

export function taskDir(runId: string, taskId: string): string {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(taskId)) throw new Error("Not a task id");
  return path.join(runDir(runId), taskId);
}

export function turnDir(runId: string, taskId: string, turn: number): string {
  return path.join(taskDir(runId, taskId), `turn-${turn}`);
}

export function newRunId(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const tail = Math.random().toString(36).slice(2, 6).padEnd(4, "0");
  return `${stamp}-${tail}`;
}

export function readRun(runId: string): RunFile | null {
  return readJson<RunFile>(path.join(runDir(runId), "run.json"));
}

export function writeRun(run: RunFile): void {
  writeJson(path.join(runDir(run.id), "run.json"), { ...run, updatedAt: new Date().toISOString() });
}

export function readState(runId: string, taskId: string): TaskState | null {
  return readJson<TaskState>(path.join(taskDir(runId, taskId), "state.json"));
}

export function writeState(runId: string, state: TaskState): void {
  writeJson(path.join(taskDir(runId, state.taskId), "state.json"), { ...state, updatedAt: new Date().toISOString() });
}

export function listRunIds(): string[] {
  if (!fs.existsSync(runsDir())) return [];
  return fs
    .readdirSync(runsDir())
    .filter((name) => RUN_ID.test(name) && fs.existsSync(path.join(runsDir(), name, "run.json")))
    .sort()
    .reverse();
}
