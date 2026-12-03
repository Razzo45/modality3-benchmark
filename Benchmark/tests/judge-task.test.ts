// The judge end to end against a stand-in for OpenRouter: the real client, the real
// retry rule, the real pass files. Nothing leaves the machine: fetch is replaced.
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { JudgeStopError, judgeTask, type JudgeFile } from "@/judge/judgeTask";
import { readJson } from "@/util";

const TMP = path.join(process.cwd(), ".test-tmp", "judge");
const JUDGE_KEY = "sk-or-v1-00000000000000000000000000000000000000000000testjudge";

type Sent = { model: string; seed?: number; temperature: number; max_tokens: number; response_format: { type: string; json_schema?: { name: string } }; reasoning?: { effort: string }; messages: { role: string; content: unknown }[] };
const calls: { auth: string; body: Sent; statement: string | null; pass: number | null }[] = [];
/** Returns a Response for a grading call, or null for the normal Yes. */
let rule: (statementId: string, seed: number) => Response | null = () => null;

function textOf(body: Sent): string {
  const user = body.messages.find((message) => message.role === "user")!;
  return (user.content as { type: string; text?: string }[]).map((part) => part.text ?? "").join("\n");
}

function ok(content: unknown): Response {
  return new Response(JSON.stringify({ model: "qwen/qwen3.8-omni-flash", provider: "StubHost", choices: [{ message: { content: JSON.stringify(content) }, finish_reason: "stop" }], usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020, cost: 0.001 } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

const statements = [
  { id: "s001", seat: 1, tag: "Format/File", statement: "The drawing is an SVG file with a red circle.", scope: "output" as const, inputFileIds: [], outputFile: null },
  { id: "s002", seat: 2, tag: "Content", statement: "The circle sits in the middle of the canvas.", scope: "output" as const, inputFileIds: [], outputFile: null },
  { id: "s003", seat: 3, tag: "Content", statement: "The canvas background is a pale cream colour.", scope: "output" as const, inputFileIds: [], outputFile: null },
  { id: "s004", seat: 4, tag: "Content", statement: "The drawing contains a caption reading Pomegranate.", scope: "output" as const, inputFileIds: [], outputFile: null },
];

let svg = "";

beforeAll(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TMP, { recursive: true });
  svg = path.join(TMP, "mark.svg");
  fs.writeFileSync(svg, '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect width="200" height="200" fill="#f6efe0"/><circle cx="100" cy="100" r="60" fill="#b3122b"/><text x="100" y="190" text-anchor="middle">Pomegranate</text></svg>');
  process.env.BENCH_CACHE_DIR = path.join(TMP, "cache");
  process.env.BENCH_JUDGE_MOCK = "0";
  process.env.OPENROUTER_API_KEY = JUDGE_KEY;
  process.env.BENCH_JUDGE_MODEL = "qwen/qwen3.8-omni-flash";
  process.env.BENCH_JUDGE_CONCURRENCY = "4";
  process.env.BENCH_JUDGE_REASONING = "low";

  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    if (!String(url).startsWith("https://openrouter.ai/api/v1/chat/completions")) throw new Error(`Unexpected request to ${String(url)}`);
    const body = JSON.parse(String(init?.body)) as Sent;
    const auth = String((init?.headers as Record<string, string>).authorization ?? "");
    const match = textOf(body).match(/^\[(s\d+)\] \([^)]*\) (.*)$/m);
    if (!match) {
      // No statement in the request: this is the one defect inventory.
      calls.push({ auth, body, statement: null, pass: null });
      return ok({ defects: ["The caption overlaps the bottom edge of the circle."] });
    }
    const id = match[1]!;
    calls.push({ auth, body, statement: id, pass: body.seed ?? null });
    return rule(id, body.seed ?? 0) ?? ok({ verdicts: [{ id, answer: id === "s003" ? "No" : "Yes", evidence: `Checked in the SVG markup and the drawn picture: ${match[2]}` }] });
  });
});

afterAll(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  calls.length = 0;
  rule = () => null;
});

const input = (name: string) => ({
  judgeDir: path.join(TMP, name),
  statements,
  outputs: [{ id: "out1", name: "mark.svg", absPath: svg }],
  inputs: [],
  taskContext: "Task: a test drawing",
});

describe("judging a task", () => {
  it("asks one statement per call, three passes, each pass with its own seed, and takes the middle score", async () => {
    const judged = await judgeTask(input("clean"));
    const grading = calls.filter((call) => call.statement);
    expect(calls.filter((call) => !call.statement)).toHaveLength(1);
    expect(grading).toHaveLength(12);
    for (const pass of [1, 2, 3]) expect(grading.filter((call) => call.pass === pass).map((call) => call.statement).sort()).toEqual(["s001", "s002", "s003", "s004"]);
    for (const call of grading) {
      expect(call.auth).toBe(`Bearer ${JUDGE_KEY}`);
      expect(call.body).toMatchObject({ model: "qwen/qwen3.8-omni-flash", temperature: 0.2, max_tokens: 8192, reasoning: { effort: "low" }, provider: { order: ["alibaba"], allow_fallbacks: false }, response_format: { type: "json_schema", json_schema: { name: "verdicts" } } });
      expect(new Set(textOf(call.body).match(/\[s\d{3}\]/g))).toEqual(new Set([`[${call.statement}]`]));
      expect(textOf(call.body)).toContain("STATEMENTS TO GRADE (1)");
    }
    expect(judged.score).toBe(75);
    expect(judged.spread).toBe(0);
    expect(judged.provisional).toBe(false);
    expect(judged.judge).toMatchObject({ mock: false, model: "qwen/qwen3.8-omni-flash", locked: true, providerPinned: "alibaba", passes: 3, statementsPerCall: 1, retriesPerStatement: 5, providers: { StubHost: 13 } });
    expect(judged.usage.calls).toBe(13);
    expect(judged.costUsd).toBeCloseTo(0.013, 6);

    // Nothing the judge leaves on disk holds its key.
    const dir = path.join(TMP, "clean");
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      if (fs.statSync(file).isFile()) expect(fs.readFileSync(file, "utf8")).not.toContain(JUDGE_KEY);
    }
    expect(fs.existsSync(path.join(dir, "observation.json"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "inventory.json"))).toBe(true);
  });

  it("leaves a statement out of a pass after six failed tries, marks the score provisional, and re-asks only that statement later", async () => {
    rule = (id, seed) => (id === "s003" && seed === 2 ? new Response(JSON.stringify({ error: { message: "Provider overloaded" } }), { status: 503, headers: { "retry-after": "0" } }) : null);
    const judged = await judgeTask(input("flaky"));
    expect(calls.filter((call) => call.statement === "s003" && call.pass === 2)).toHaveLength(6);
    expect(judged.provisional).toBe(true);
    expect(judged.errorCount).toBe(1);
    // Pass 2 is scored on the three statements that were answered: 3 of 3. The others are 3 of 4.
    expect(judged.passes.map((pass) => pass.percent)).toEqual([75, 100, 75]);
    expect(judged.passes[1]).toMatchObject({ yes: 3, no: 0, unanswered: 1 });
    expect(judged.score).toBe(75);
    const row = judged.statements.find((item) => item.id === "s003")!;
    expect(row.answers).toEqual([false, null, false]);
    expect(row.errors[1]).toMatch(/HTTP 503.*Provider overloaded.*\(6 tries\)/);
    const saved = readJson<{ errors: Record<string, string>; attempts: Record<string, number> }>(path.join(TMP, "flaky", "pass-2.json"))!;
    expect(saved.attempts.s003).toBe(6);
    expect(Object.keys(saved.errors)).toEqual(["s003"]);

    // Judged again once the provider is well: one call, for the one missing answer.
    calls.length = 0;
    rule = () => null;
    const again = await judgeTask(input("flaky"));
    expect(calls.map((call) => [call.statement, call.pass])).toEqual([["s003", 2]]);
    expect(again.provisional).toBe(false);
    expect(again.errorCount).toBe(0);
    expect(again.passes.map((pass) => pass.percent)).toEqual([75, 75, 75]);
    expect(readJson<JudgeFile>(path.join(TMP, "flaky", "judge.json"))!.provisional).toBe(false);
  }, 60_000);

  it("stops at once when the key is rejected, without using up the retries, and keeps what was answered", async () => {
    rule = (_, seed) => (seed === 2 ? new Response(JSON.stringify({ error: { message: `No auth credentials found for ${JUDGE_KEY}` } }), { status: 401 }) : null);
    const error = await judgeTask(input("rejected")).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(JudgeStopError);
    expect((error as Error).message).toMatch(/HTTP 401/);
    expect((error as Error).message).not.toContain(JUDGE_KEY);
    expect(calls.filter((call) => call.pass === 2).length).toBeLessThanOrEqual(4);
    expect(calls.filter((call) => call.pass === 3)).toHaveLength(0);
    expect(Object.keys(readJson<{ answers: object }>(path.join(TMP, "rejected", "pass-1.json"))!.answers)).toHaveLength(4);
    expect(fs.existsSync(path.join(TMP, "rejected", "judge.json"))).toBe(false);
    expect(fs.readFileSync(path.join(TMP, "rejected", "pass-2.json"), "utf8")).not.toContain(JUDGE_KEY);

    // With the key fixed, judging goes on from pass 2; pass 1 is not asked again.
    calls.length = 0;
    rule = () => null;
    const judged = await judgeTask(input("rejected"));
    expect(calls.filter((call) => call.pass === 1)).toHaveLength(0);
    expect(calls.filter((call) => call.pass === 2)).toHaveLength(4);
    expect(calls.filter((call) => call.pass === 3)).toHaveLength(4);
    expect(judged.provisional).toBe(false);
    expect(judged.score).toBe(75);
  });

  it("falls back to plain JSON mode for a provider that does not take a schema", async () => {
    process.env.BENCH_JUDGE_MODEL = "vendor/no-schema-model";
    let refused = 0;
    rule = () => null;
    const original = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Sent;
      if (body.response_format.type === "json_schema") {
        refused += 1;
        return new Response(JSON.stringify({ error: { message: "response_format json_schema is not supported by this provider" } }), { status: 400 });
      }
      return original(url, init);
    });
    try {
      const judged = await judgeTask({ ...input("plain"), passes: 1 });
      expect(refused).toBe(1);
      expect(calls.every((call) => call.body.response_format.type === "json_object")).toBe(true);
      expect(judged.passes).toHaveLength(1);
      expect(judged.score).toBe(75);
      // Another model is not the locked judge, and the locked judge's provider is not forced on it.
      expect(judged.judge).toMatchObject({ model: "vendor/no-schema-model", locked: false, providerPinned: null });
      expect(calls.every((call) => !("provider" in call.body))).toBe(true);
    } finally {
      vi.stubGlobal("fetch", original);
      process.env.BENCH_JUDGE_MODEL = "qwen/qwen3.8-omni-flash";
    }
  });
});
