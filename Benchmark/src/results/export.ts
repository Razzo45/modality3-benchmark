/**
 * JSON export of one run, and of the leaderboard.
 * The run file holds what section 6 of the build plan records. A field an older
 * run never wrote is null.
 */
import fs from "node:fs";
import path from "node:path";
import { runsDir as defaultRunsDir } from "@/config";
import { describeMedia } from "@/generators/media";
import type { ScoreFile } from "@/harness/read";
import { RUN_ID, type CallRecord, type FinalFile, type RunFile } from "@/harness/store";
import type { PassFile } from "@/judge/judgeTask";
import { readJson, readLines } from "@/util";
import { leaderboard, type Leaderboard } from "./leaderboard";

export function exportLeaderboard(version: string, opts?: { runsDir?: string; packsRoot?: string }): Leaderboard {
  return leaderboard(version, opts);
}

export function exportRun(runId: string, opts?: { runsDir?: string }): Record<string, unknown> | null {
  if (!RUN_ID.test(runId)) return null;
  const root = opts?.runsDir ?? defaultRunsDir();
  const run = readJson<RunFile>(path.join(root, runId, "run.json"));
  if (!run) return null;
  const dirOf = (taskId: string) => path.join(root, runId, taskId);
  return {
    run: {
      id: run.id,
      date: run.createdAt,
      modelId: run.model.modelId,
      api: run.model.api,
      baseUrl: run.model.baseUrl,
      settings: run.model.settings,
      appVersion: run.appVersion,
      packVersion: run.packVersion,
      codeRevision: run.codeRevision,
      test: run.test === true,
      status: run.status,
      turnsAllowed: run.turns,
      generators: run.generators ?? null,
      programs: run.programs ?? null,
      judge: run.judge,
    },
    tasks: run.taskIds.filter((taskId) => /^[a-z0-9][a-z0-9-]*$/.test(taskId)).map((taskId) => exportTask(dirOf(taskId), taskId)),
  };
}

function exportTask(dir: string, taskId: string): Record<string, unknown> {
  const final = readJson<FinalFile>(path.join(dir, "final.json"));
  const criteria = readJson<{ criteria: unknown[] }>(path.join(dir, "criteria.json"));
  const score = readJson<ScoreFile>(path.join(dir, "score.json"));
  const calls = readLines<CallRecord>(path.join(dir, "calls.jsonl"));
  const turns: Record<string, unknown>[] = [];
  for (let turn = 1; fs.existsSync(path.join(dir, `turn-${turn}`)); turn += 1) {
    const view = readJson<{ files?: { name?: string; delivery?: string }[] }>(path.join(dir, `turn-${turn}`, "view.json"));
    turns.push({
      turn,
      selfAssessment: readJson(path.join(dir, `turn-${turn}`, "assessment.json")),
      views: (view?.files ?? []).map((file) => ({ name: file.name ?? "", delivery: file.delivery ?? null })),
    });
  }
  const passCount = score?.statements?.[0]?.answers.length ?? 0;
  const passes = Array.from({ length: passCount }, (_, index) => {
    const file = readJson<PassFile>(path.join(dir, "judge", `pass-${index + 1}.json`));
    const provider = file ? topProvider(file.providers) : (score?.judge.providerPinned ?? null);
    return {
      pass: index + 1,
      model: file?.model ?? score?.judge.model ?? null,
      provider,
      providers: file?.providers ?? null,
      settings: score
        ? {
            temperature: score.judge.temperature,
            reasoningEffort: score.judge.reasoningEffort,
            providerPinned: score.judge.providerPinned,
            locked: score.judge.locked,
            mock: score.judge.mock,
          }
        : null,
      verdicts: (score?.statements ?? []).map((statement) => ({
        id: statement.id,
        seat: statement.seat,
        answer: statement.answers[index] ?? null,
        evidence: statement.evidence[index] ?? null,
        error: statement.errors[index] ?? null,
      })),
    };
  });
  return {
    taskId,
    title: score?.taskTitle ?? null,
    turnsUsed: final?.turnsUsed ?? null,
    turnsAllowed: final?.turnsAllowed ?? null,
    endedBy: final?.endedBy ?? null,
    criteriaCount: criteria ? criteria.criteria.length : null,
    turns,
    media: describeMedia(path.join(dir, "media")),
    calls: calls.map((call) => ({
      at: call.at,
      turn: call.turn,
      step: call.step,
      call: call.call,
      label: call.label,
      model: call.model,
      provider: call.provider,
      stop: call.stop,
      attempts: call.attempts,
      retries: Math.max(0, (call.attempts ?? 1) - 1),
      latencyMs: call.latencyMs,
      inputTokens: call.inputTokens,
      outputTokens: call.outputTokens,
      reasoningTokens: call.reasoningTokens,
      cachedTokens: call.cachedTokens,
      costUsd: call.costUsd,
      error: call.error ?? null,
    })),
      judge: score?.judge
      ? { model: score.judge.model, provider: score.judge.providerPinned, passes, score: score.score, provisional: score.provisional }
      : null,
  };
}

function topProvider(providers: Record<string, number> | undefined): string | null {
  const ranked = Object.entries(providers ?? {}).sort((a, b) => b[1] - a[1]);
  return ranked[0]?.[0] ?? null;
}
