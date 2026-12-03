import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { taskParts } from "@/harness/prompts";
import { tasksAtOnceFrom } from "@/harness/run";
import { buildAnthropicBody } from "@/providers/anthropic";
import { DEFAULT_SETTINGS } from "@/providers";
import { createLimiter, limiterFor } from "@/providers/limiter";
import { rateSheet } from "@/results/limits";
import type { ModelRequest, ModelSpec } from "@/providers/types";

describe("rate limiter", () => {
  it("holds a second call while the first still has the only slot", async () => {
    let now = 0;
    let waits = 0;
    const limiter = createLimiter({
      maxInFlight: 1,
      now: () => now,
      wait: async (ms) => {
        waits += 1;
        limiter.release("host");
        now += ms;
      },
    });
    await limiter.acquire("host");
    await limiter.acquire("host");
    expect(waits).toBe(1);
  });

  it("waits after a too-many-requests reply, then eases off", async () => {
    let now = 0;
    let waited = 0;
    const limiter = createLimiter({
      maxInFlight: 4,
      now: () => now,
      wait: async (ms) => {
        waited += ms;
        now += ms;
      },
    });
    limiter.penalize("api.example", 1000);
    await limiter.acquire("api.example");
    expect(waited).toBeGreaterThanOrEqual(1000);
    expect(limiter.paceMs("api.example")).toBe(1000);
    limiter.noteSuccess("api.example");
    expect(limiter.paceMs("api.example")).toBe(500);
    limiter.noteSuccess("api.example");
    expect(limiter.paceMs("api.example")).toBe(250);
    limiter.noteSuccess("api.example");
    expect(limiter.paceMs("api.example")).toBe(0);
  });

  it("does not limit this machine", () => {
    expect(limiterFor("127.0.0.1:3000")).toBeNull();
    expect(limiterFor("localhost:9")).toBeNull();
  });
});

describe("prompt cache breakpoint", () => {
  it("marks the system text and the end of the task", () => {
    const parts = taskParts("Paint a door.", []);
    expect(parts[parts.length - 1]).toMatchObject({ cache: true });
    const spec: ModelSpec = { api: "anthropic", baseUrl: "https://api.anthropic.com/v1", modelId: "claude", settings: DEFAULT_SETTINGS };
    const request: ModelRequest = {
      system: "Be brief.",
      turns: [{ role: "user", parts }],
      json: false,
      label: "task",
      meta: { runId: "20260101-000000-abcd", taskId: "door", step: "criteria", turn: 0 },
    };
    const body = buildAnthropicBody(spec, request, true);
    expect(body.system).toEqual([{ type: "text", text: "Be brief.", cache_control: { type: "ephemeral" } }]);
    const messages = body.messages as { content: { cache_control?: { type: string } }[] }[];
    expect(messages[0]!.content[0]!.cache_control).toEqual({ type: "ephemeral" });
  });
});

describe("tasks at once", () => {
  it("keeps the number between 1 and 32", () => {
    expect(tasksAtOnceFrom(undefined)).toBe(1);
    expect(tasksAtOnceFrom("4")).toBe(4);
    expect(() => tasksAtOnceFrom(0)).toThrow(/1 to 32/);
    expect(() => tasksAtOnceFrom(33)).toThrow(/1 to 32/);
  });
});

describe("rate-limit sheet", () => {
  it("counts recorded calls, cache, overlap and a too-many-requests reply", () => {
    const root = path.join(process.cwd(), ".test-tmp", "milestone7", "runs");
    const id = "20261126-120000-lim1";
    const dir = path.join(root, id, "task-one");
    fs.mkdirSync(path.join(dir, "judge"), { recursive: true });
    const start = Date.parse("2026-11-26T12:00:00.000Z");
    fs.writeFileSync(
      path.join(root, id, "run.json"),
      JSON.stringify({
        id,
        createdAt: "2026-11-26T12:00:00.000Z",
        appVersion: "0.1",
        packVersion: "0.1",
        codeRevision: "abc",
        scoringFingerprint: {},
        model: { api: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1", modelId: "model-a", settings: DEFAULT_SETTINGS },
        turns: 3,
        tasksAtOnce: 1,
        taskIds: ["task-one"],
        test: true,
        judge: { mock: true, model: "mock-judge", locked: false, passes: 1 },
        status: "done",
        updatedAt: "2026-11-26T12:05:00.000Z",
      }),
    );
    const call = (at: number, extra: Record<string, unknown>) => ({
      at: new Date(at).toISOString(),
      turn: 1,
      step: "file",
      call: "file",
      label: "page",
      model: "model-a",
      provider: "vendor",
      stop: "stop",
      rawStop: "stop",
      attempts: 1,
      latencyMs: 20_000,
      inputTokens: 100,
      outputTokens: 40,
      reasoningTokens: 10,
      cachedTokens: 25,
      costUsd: 0.01,
      ...extra,
    });
    fs.writeFileSync(
      path.join(dir, "calls.jsonl"),
      `${JSON.stringify(call(start + 20_000, {}))}\n${JSON.stringify(call(start + 30_000, { inputTokens: 50, outputTokens: 5, reasoningTokens: 0, cachedTokens: 0, status: 429, error: "Too many requests", stop: "error" }))}\n`,
    );
    fs.writeFileSync(
      path.join(dir, "judge", "pass-1.json"),
      JSON.stringify({
        pass: 1,
        model: "qwen/qwen3.8-omni-flash",
        providers: { alibaba: 1 },
        usage: { promptTokens: 600, outputTokens: 30, totalTokens: 630, calls: 10 },
        startedAt: "2026-11-26T12:00:00.000Z",
        finishedAt: "2026-11-26T12:01:00.000Z",
      }),
    );
    const sheet = rateSheet({ runsDir: root });
    expect(sheet.models).toHaveLength(1);
    expect(sheet.models[0]).toMatchObject({
      modelId: "model-a",
      testRuns: 1,
      benchmarkRuns: 0,
      tasks: 1,
      calls: 2,
      inputTokens: 150,
      outputTokens: 45,
      reasoningTokens: 10,
      cachedTokens: 25,
      rateLimitReplies: 1,
      peakCallsPerMinute: 2,
      peakInFlight: 2,
      maxOutputTokens: 50,
    });
    expect(sheet.models[0]!.cacheShare).toBeCloseTo(25 / 150);
    expect(sheet.judge).toMatchObject({ model: "qwen/qwen3.8-omni-flash", calls: 10, inputTokens: 600, peakCallsPerMinute: 10 });
    expect(sheet.ask).toMatchObject({
      tasks: 50,
      hours: 2,
      requestsPerMinute: 1,
      inputTokensPerMinute: 63,
      outputTokensPerMinute: 23,
      callsAtOnce: 2,
      maxOutputTokens: 50,
      maxInputTokens: 100,
    });
  });
});
