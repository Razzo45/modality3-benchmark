/**
 * The rate-limit sheet, from the calls and tokens already saved.
 * Nothing here calls a model. A figure is measured when it is counted from those
 * calls, and scaled when it is that measurement stretched to a 50-task run in two hours.
 */
import fs from "node:fs";
import path from "node:path";
import { runsDir } from "@/config";
import { RUN_ID, type CallRecord, type RunFile } from "@/harness/store";
import type { PassFile } from "@/judge/judgeTask";
import { readJson, readLines } from "@/util";

const MINUTE = 60_000;
const ASK_TASKS = 50;
const ASK_MINUTES = 120;

export interface MeasuredModel {
  modelId: string;
  api: string;
  provider: string | null;
  testRuns: number;
  benchmarkRuns: number;
  tasks: number;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  /** Cached tokens divided by input tokens, or null when no input tokens were counted. */
  cacheShare: number | null;
  costUsd: number | null;
  rateLimitReplies: number;
  /** The most calls whose finish times fell inside one minute. */
  peakCallsPerMinute: number;
  peakInputTokensPerMinute: number;
  peakOutputTokensPerMinute: number;
  /** The most calls whose start-to-finish intervals overlapped. */
  peakInFlight: number;
  maxOutputTokens: number;
  maxInputTokens: number;
  maxLatencyMs: number;
  busiestMinute: string | null;
}

export interface ScaledAsk {
  tasks: number;
  hours: number;
  requestsPerMinute: number;
  inputTokensPerMinute: number;
  outputTokensPerMinute: number;
  callsAtOnce: number;
  maxOutputTokens: number;
  maxInputTokens: number;
}

export interface JudgeMeasured {
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  /** The busiest recorded pass, calls divided by the minutes that pass took. */
  peakCallsPerMinute: number | null;
  peakInputTokensPerMinute: number | null;
}

export interface RateSheet {
  models: MeasuredModel[];
  judge: JudgeMeasured | null;
  /** What to send a model owner, scaled from the measured per-task cost. Null when nothing was recorded. */
  ask: ScaledAsk | null;
}

interface Stamp {
  at: number;
  input: number;
  output: number;
  latencyMs: number;
}

export function rateSheet(opts?: { runsDir?: string }): RateSheet {
  const root = opts?.runsDir ?? runsDir();
  const byModel = new Map<string, { model: MeasuredModel; stamps: Stamp[] }>();
  let judge: JudgeMeasured | null = null;
  if (!fs.existsSync(root)) return { models: [], judge: null, ask: null };
  for (const name of fs.readdirSync(root)) {
    if (!RUN_ID.test(name)) continue;
    const run = readJson<RunFile>(path.join(root, name, "run.json"));
    if (!run || run.model.api === "mock") continue;
    const bucket = bucketFor(byModel, run);
    if (run.test === true) bucket.model.testRuns += 1;
    else bucket.model.benchmarkRuns += 1;
    const seenTasks = new Set<string>();
    for (const taskId of run.taskIds) {
      if (!/^[a-z0-9][a-z0-9-]*$/.test(taskId)) continue;
      const dir = path.join(root, name, taskId);
      const calls = readLines<CallRecord>(path.join(dir, "calls.jsonl"));
      if (calls.length) seenTasks.add(taskId);
      for (const call of calls) addCall(bucket, call);
      judge = addJudge(judge, dir);
    }
    bucket.model.tasks += seenTasks.size;
  }
  const models = [...byModel.values()].map((bucket) => finish(bucket.model, bucket.stamps));
  models.sort((a, b) => b.calls - a.calls);
  return { models, judge, ask: scale(models) };
}

function bucketFor(map: Map<string, { model: MeasuredModel; stamps: Stamp[] }>, run: RunFile) {
  const key = `${run.model.api}\n${run.model.modelId}`;
  const found = map.get(key);
  if (found) return found;
  const created: { model: MeasuredModel; stamps: Stamp[] } = {
    model: {
      modelId: run.model.modelId,
      api: run.model.api,
      provider: null,
      testRuns: 0,
      benchmarkRuns: 0,
      tasks: 0,
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cachedTokens: 0,
      cacheShare: null,
      costUsd: 0,
      rateLimitReplies: 0,
      peakCallsPerMinute: 0,
      peakInputTokensPerMinute: 0,
      peakOutputTokensPerMinute: 0,
      peakInFlight: 0,
      maxOutputTokens: 0,
      maxInputTokens: 0,
      maxLatencyMs: 0,
      busiestMinute: null,
    },
    stamps: [],
  };
  map.set(key, created);
  return created;
}

function addCall(bucket: { model: MeasuredModel; stamps: Stamp[] }, call: CallRecord): void {
  const model = bucket.model;
  model.calls += 1;
  model.inputTokens += call.inputTokens || 0;
  model.outputTokens += call.outputTokens || 0;
  model.reasoningTokens += call.reasoningTokens || 0;
  model.cachedTokens += call.cachedTokens || 0;
  if (typeof call.costUsd === "number") model.costUsd = Math.round(((model.costUsd ?? 0) + call.costUsd) * 1e6) / 1e6;
  else if (model.calls > 0 && call.costUsd == null && model.costUsd !== null && (call.inputTokens || call.outputTokens)) model.costUsd = null;
  if (!model.provider && call.provider) model.provider = call.provider;
  const output = (call.outputTokens || 0) + (call.reasoningTokens || 0);
  if (output > model.maxOutputTokens) model.maxOutputTokens = output;
  if ((call.inputTokens || 0) > model.maxInputTokens) model.maxInputTokens = call.inputTokens;
  if ((call.latencyMs || 0) > model.maxLatencyMs) model.maxLatencyMs = call.latencyMs;
  if (call.status === 429 || /too many requests|rate limit/i.test(call.error ?? "")) model.rateLimitReplies += 1;
  const at = Date.parse(call.at);
  if (Number.isFinite(at)) bucket.stamps.push({ at, input: call.inputTokens || 0, output, latencyMs: call.latencyMs || 0 });
}

function finish(model: MeasuredModel, stamps: Stamp[]): MeasuredModel {
  model.cacheShare = model.inputTokens > 0 ? model.cachedTokens / model.inputTokens : null;
  const sorted = stamps.slice().sort((a, b) => a.at - b.at);
  let start = 0;
  let input = 0;
  let output = 0;
  let busiestAt: number | null = null;
  for (let end = 0; end < sorted.length; end += 1) {
    input += sorted[end]!.input;
    output += sorted[end]!.output;
    while (sorted[end]!.at - sorted[start]!.at > MINUTE) {
      input -= sorted[start]!.input;
      output -= sorted[start]!.output;
      start += 1;
    }
    const calls = end - start + 1;
    if (calls > model.peakCallsPerMinute || (calls === model.peakCallsPerMinute && input > model.peakInputTokensPerMinute)) {
      model.peakCallsPerMinute = calls;
      model.peakInputTokensPerMinute = input;
      model.peakOutputTokensPerMinute = output;
      busiestAt = sorted[start]!.at;
    }
  }
  model.busiestMinute = busiestAt === null ? null : new Date(busiestAt).toISOString();
  model.peakInFlight = peakInFlight(sorted);
  return model;
}

function peakInFlight(stamps: readonly Stamp[]): number {
  const events: { t: number; d: number }[] = [];
  for (const stamp of stamps) {
    events.push({ t: stamp.at - Math.max(0, stamp.latencyMs), d: 1 }, { t: stamp.at, d: -1 });
  }
  events.sort((a, b) => a.t - b.t || b.d - a.d);
  let now = 0;
  let peak = 0;
  for (const event of events) {
    now += event.d;
    if (now > peak) peak = now;
  }
  return peak;
}

function addJudge(soFar: JudgeMeasured | null, dir: string): JudgeMeasured | null {
  let judge = soFar;
  for (let pass = 1; fs.existsSync(path.join(dir, "judge", `pass-${pass}.json`)); pass += 1) {
    const file = readJson<PassFile>(path.join(dir, "judge", `pass-${pass}.json`));
    if (!file?.usage) continue;
    judge = judge ?? { model: file.model, calls: 0, inputTokens: 0, outputTokens: 0, peakCallsPerMinute: null, peakInputTokensPerMinute: null };
    if (file.model) judge.model = file.model;
    judge.calls += file.usage.calls || 0;
    judge.inputTokens += file.usage.promptTokens || 0;
    judge.outputTokens += file.usage.outputTokens || 0;
    const started = Date.parse(file.startedAt);
    const finished = Date.parse(file.finishedAt);
    const minutes = Number.isFinite(started) && Number.isFinite(finished) ? Math.max((finished - started) / MINUTE, 1 / 60) : 0;
    if (minutes > 0 && file.usage.calls) {
      const perMinute = file.usage.calls / minutes;
      const tokens = file.usage.promptTokens / minutes;
      if (judge.peakCallsPerMinute === null || perMinute > judge.peakCallsPerMinute) {
        judge.peakCallsPerMinute = perMinute;
        judge.peakInputTokensPerMinute = tokens;
      }
    }
  }
  return judge;
}

function scale(models: readonly MeasuredModel[]): ScaledAsk | null {
  const tasks = models.reduce((sum, model) => sum + model.tasks, 0);
  const calls = models.reduce((sum, model) => sum + model.calls, 0);
  if (!tasks || !calls) return null;
  const input = models.reduce((sum, model) => sum + model.inputTokens, 0);
  const output = models.reduce((sum, model) => sum + model.outputTokens + model.reasoningTokens, 0);
  const per = (total: number) => Math.ceil((total / tasks) * ASK_TASKS / ASK_MINUTES);
  return {
    tasks: ASK_TASKS,
    hours: ASK_MINUTES / 60,
    requestsPerMinute: per(calls),
    inputTokensPerMinute: per(input),
    outputTokensPerMinute: per(output),
    callsAtOnce: Math.max(...models.map((model) => model.peakInFlight), 1),
    maxOutputTokens: Math.max(...models.map((model) => model.maxOutputTokens)),
    maxInputTokens: Math.max(...models.map((model) => model.maxInputTokens)),
  };
}
