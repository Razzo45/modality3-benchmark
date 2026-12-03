/**
 * The panel's Start action. It runs the Modality 3 Node sandbox, not the composition loop.
 * The turn cap is the Modality 3 turns value from the form.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { APP_VERSION, codeRevision, currentPackVersion, JUDGE_PASSES, judgeConfig, rootDir } from "@/config";
import { loadTask } from "@/tasks";
import { writeJson } from "@/util";
import { newRunId, runDir, taskDir, writeRun, writeState, type ErrorFile, type RunFile } from "./store";
import type { ModelSpec } from "@/providers/types";

export const MODALITY3_LOOP = "C:\\Modality3\\loop.mjs";
export const MODALITY3_SANDBOX = "C:\\Modality3\\sandbox\\run.mjs";

const running = new Set<string>();

export function modality3Launch(taskDirectory: string, outDir: string, modelId: string, maxTurns: number) {
  return {
    command: process.execPath,
    args: [MODALITY3_LOOP, taskDirectory, outDir, modelId],
    maxTurns,
    sandbox: MODALITY3_SANDBOX,
  };
}

function capFile(): string {
  return path.join(rootDir(), "modality3-turn-cap.json");
}

function saveCap(maxTurns: number): void {
  fs.writeFileSync(capFile(), `${JSON.stringify({ maxTurns }, null, 2)}\n`);
}

function spawnLoop(taskDirectory: string, outDir: string, modelId: string, maxTurns: number): Promise<void> {
  const launch = modality3Launch(taskDirectory, outDir, modelId, maxTurns);
  return new Promise((resolve, reject) => {
    const child = spawn(launch.command, launch.args, {
      env: { ...process.env, MODALITY3_MAX_TURNS: String(maxTurns) },
      windowsHide: true,
      stdio: "ignore",
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`The Modality 3 sandbox stopped (${code ?? "no status"}).`));
    });
  });
}

function stop(run: RunFile, taskId: string, message: string): void {
  const error: ErrorFile = {
    at: new Date().toISOString(),
    source: "platform",
    kind: "platform_error",
    message,
    help: "Start again from the panel.",
    step: "turn",
    turn: 1,
    call: null,
    canJudgeLastGood: false,
    lastGoodTurn: null,
    retryNeedsKey: false,
  };
  writeJson(path.join(taskDir(run.id, taskId), "error.json"), error);
  writeState(run.id, { taskId, status: "stopped", step: message, turnsDone: 0, judgeProgress: null, updatedAt: "" });
  writeRun({ ...run, status: "stopped" });
}

async function execute(run: RunFile, tasks: { id: string; dir: string }[], maxTurns: number): Promise<void> {
  let current = tasks[0]?.id ?? "";
  try {
    for (const task of tasks) {
      current = task.id;
      writeState(run.id, { taskId: task.id, status: "running", step: "Modality 3 sandbox", turnsDone: 0, judgeProgress: null, updatedAt: "" });
      const outDir = path.join(taskDir(run.id, task.id), "sandbox");
      await spawnLoop(task.dir, outDir, run.model.modelId, maxTurns);
      writeState(run.id, { taskId: task.id, status: "done", step: "Sandbox finished", turnsDone: maxTurns, judgeProgress: null, updatedAt: "" });
    }
    const latest = { ...run, status: "done" as const };
    writeRun(latest);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (current) stop(run, current, message);
    else writeRun({ ...run, status: "stopped" });
  } finally {
    running.delete(run.id);
  }
}

export function startModality3Run(input: { model: ModelSpec; key: string; turns: number; taskIds: string[]; programs?: Record<string, string> }): RunFile {
  const maxTurns = Math.round(input.turns);
  if (!Number.isInteger(maxTurns) || maxTurns < 1) throw new Error("The Modality 3 turn cap is a whole number of at least 1.");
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
    scoringFingerprint: {},
    model: input.model,
    turns: maxTurns,
    tasksAtOnce: 1,
    taskIds: tasks.map((task) => task.id),
    test: tasks.some((task) => task.check),
    judge: { mock: judge.mock, model: judge.mock ? "mock-judge" : judge.model, locked: judge.locked && !judge.mock, passes: JUDGE_PASSES },
    generator: "modality3-sandbox",
    ...(input.programs ? { programs: input.programs } : {}),
    status: "running",
    updatedAt: "",
  };
  fs.mkdirSync(runDir(id), { recursive: true });
  saveCap(maxTurns);
  writeRun(run);
  for (const task of tasks) writeState(id, { taskId: task.id, status: "queued", step: "Waiting for the Modality 3 sandbox", turnsDone: 0, judgeProgress: null, updatedAt: "" });
  running.add(id);
  void execute(run, tasks.map((task) => ({ id: task.id, dir: task.dir })), maxTurns);
  return run;
}
