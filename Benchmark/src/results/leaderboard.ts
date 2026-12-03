/**
 * The saved leaderboard: one row per finished benchmark run of one pack version.
 * A test run is left out. A check task's score is left out of the row.
 */
import fs from "node:fs";
import path from "node:path";
import { packsRoot, runsDir } from "@/config";
import { RUN_ID, type RunFile } from "@/harness/store";
import type { ScoreFile } from "@/harness/read";
import type { HarnessSettings } from "@/providers/types";
import { readJson, median } from "@/util";

export interface BoardTask {
  taskId: string;
  title: string;
  score: number | null;
  provisional: boolean;
}

export interface BoardRow {
  runId: string;
  date: string;
  modelId: string;
  api: string;
  settingsLabel: string;
  headline: number | null;
  mean: number | null;
  provisional: boolean;
  tasks: BoardTask[];
  costUsd: number | null;
  tokens: number;
  modelSeconds: number;
}

export interface Leaderboard {
  version: string;
  tasks: { id: string; title: string }[];
  rows: BoardRow[];
}

export function settingsLabel(settings: Partial<HarnessSettings> | undefined): string {
  if (!settings) return "provider defaults";
  const bits: string[] = [];
  if (typeof settings.temperature === "number") bits.push(`temperature ${settings.temperature}`);
  if (settings.reasoningEffort) bits.push(`effort ${settings.reasoningEffort}`);
  if (settings.thinkingLevel) bits.push(`thinking ${settings.thinkingLevel}`);
  if (settings.planThinking || settings.buildThinking) bits.push(`thinking ${settings.planThinking ?? "default"} to plan, ${settings.buildThinking ?? "default"} to build`);
  if (typeof settings.thinkingBudget === "number") bits.push(`thinking budget ${settings.thinkingBudget}`);
  if (settings.verbosity) bits.push(`verbosity ${settings.verbosity}`);
  if (settings.jsonMode) bits.push("JSON");
  if (settings.sendImages === false) bits.push("no images");
  return bits.length ? bits.join(" · ") : "provider defaults";
}

interface PackTask {
  id: string;
  title: string;
  check?: boolean;
}

function packTasks(root: string, version: string): PackTask[] {
  const pack = readJson<{ tasks?: PackTask[] }>(path.join(root, version, "pack.json"));
  return pack?.tasks ?? [];
}

function roundCost(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

export function leaderboard(version: string, opts?: { runsDir?: string; packsRoot?: string }): Leaderboard {
  const runs = opts?.runsDir ?? runsDir();
  const packs = opts?.packsRoot ?? packsRoot();
  const listed = packTasks(packs, version).filter((task) => task.check !== true);
  const check = new Set(packTasks(packs, version).filter((task) => task.check === true).map((task) => task.id));
  const rows: BoardRow[] = [];
  if (fs.existsSync(runs)) {
    for (const name of fs.readdirSync(runs)) {
      if (!RUN_ID.test(name)) continue;
      const run = readJson<RunFile>(path.join(runs, name, "run.json"));
      if (!run || run.packVersion !== version || run.status !== "done") continue;
      if (run.test === true || run.model.api === "mock") continue;
      const counted = run.taskIds.filter((id) => !check.has(id));
      if (!counted.length) continue;
      const tasks: BoardTask[] = counted.map((taskId) => {
        const score = readJson<ScoreFile>(path.join(runs, name, taskId, "score.json"));
        return {
          taskId,
          title: listed.find((task) => task.id === taskId)?.title ?? score?.taskTitle ?? taskId,
          score: score?.score ?? null,
          provisional: score?.provisional === true,
        };
      });
      const numbers = tasks.map((task) => task.score).filter((score): score is number => score !== null);
      let cost: number | null = 0;
      let costKnown = false;
      let tokens = 0;
      let modelSeconds = 0;
      for (const taskId of counted) {
        const score = readJson<ScoreFile>(path.join(runs, name, taskId, "score.json"));
        if (!score) continue;
        tokens += score.tested.inputTokens + score.tested.outputTokens;
        modelSeconds += score.tested.modelSeconds;
        if (cost !== null && typeof score.tested.costUsd === "number") {
          cost = roundCost(cost + score.tested.costUsd);
          costKnown = true;
        } else if (score.tested.calls > 0 && score.tested.costUsd == null) cost = null;
        const media = score.media?.costUsd;
        if (cost !== null && typeof media === "number") {
          cost = roundCost(cost + media);
          costKnown = true;
        } else if (score.media && score.media.made > 0 && score.media.unpriced > 0) cost = null;
      }
      rows.push({
        runId: run.id,
        date: run.createdAt,
        modelId: run.model.modelId,
        api: run.model.api,
        // The two ways of making files are different tests, so a row says which one it was.
        settingsLabel: `${run.generator ? "Modality 3 (programs) · " : ""}${settingsLabel(run.model.settings)}`,
        headline: median(numbers),
        mean: numbers.length ? numbers.reduce((sum, value) => sum + value, 0) / numbers.length : null,
        provisional: tasks.some((task) => task.provisional),
        tasks,
        costUsd: costKnown || cost === null ? cost : 0,
        tokens,
        modelSeconds,
      });
    }
  }
  rows.sort((a, b) => a.date.localeCompare(b.date));
  const tasks = listed.length ? listed.map((task) => ({ id: task.id, title: task.title })) : uniqueTasks(rows);
  return { version, tasks, rows };
}

function uniqueTasks(rows: readonly BoardRow[]): { id: string; title: string }[] {
  const seen = new Map<string, string>();
  for (const row of rows) for (const task of row.tasks) if (!seen.has(task.taskId)) seen.set(task.taskId, task.title);
  return [...seen].map(([id, title]) => ({ id, title }));
}

const COLORS = ["#2d4bd8", "#17794a", "#b3261e", "#8a5a00", "#6b3fa0", "#0e7490", "#9d174d", "#3f6212"];

export interface ChartLine {
  modelId: string;
  color: string;
  points: { x: number; y: number; score: number; date: string }[];
}

/** One line per model. The horizontal axis is the run date and the vertical axis is the headline score. */
export function chartLines(rows: readonly BoardRow[], box = { width: 760, height: 260, left: 44, right: 16, top: 16, bottom: 32 }): { lines: ChartLine[]; yTicks: { y: number; label: string }[]; xTicks: { x: number; label: string }[] } {
  const scored = rows.filter((row) => row.headline !== null && !Number.isNaN(new Date(row.date).getTime()));
  const times = scored.map((row) => new Date(row.date).getTime());
  const min = times.length ? Math.min(...times) : 0;
  const max = times.length ? Math.max(...times) : 1;
  const span = Math.max(max - min, 1);
  const innerW = box.width - box.left - box.right;
  const innerH = box.height - box.top - box.bottom;
  const xOf = (date: string) => box.left + ((new Date(date).getTime() - min) / span) * innerW;
  const yOf = (score: number) => box.top + ((100 - score) / 100) * innerH;
  const models = [...new Set(scored.map((row) => row.modelId))];
  const lines: ChartLine[] = models.map((modelId, index) => ({
    modelId,
    color: COLORS[index % COLORS.length]!,
    points: scored
      .filter((row) => row.modelId === modelId)
      .map((row) => ({ x: times.length === 1 ? box.left + innerW / 2 : xOf(row.date), y: yOf(row.headline!), score: row.headline!, date: row.date })),
  }));
  const yTicks = [0, 25, 50, 75, 100].map((label) => ({ y: yOf(label), label: String(label) }));
  const xTicks: { x: number; label: string }[] = [];
  if (scored.length) {
    const ends = times.length === 1 ? [scored[0]!] : [scored[0]!, scored[scored.length - 1]!];
    for (const row of ends) {
      const x = times.length === 1 ? box.left + innerW / 2 : xOf(row.date);
      if (!xTicks.some((tick) => tick.x === x)) xTicks.push({ x, label: new Date(row.date).toLocaleDateString("en-GB", { timeZone: "Europe/London", day: "2-digit", month: "short" }) });
    }
  }
  return { lines, yTicks, xTicks };
}
