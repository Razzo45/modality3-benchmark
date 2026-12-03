// Whole runs with the mock model and the mock judge: every stage, every stop, every way to continue.
// The pages are opened in a real browser, so the first run of this file takes a while; the views are then cached.
import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { describeRun, listRuns } from "@/harness/read";
import { rejudgeRun, resumeRun, settleInterrupted, startRun, waitFor } from "@/harness/run";
import { readRun, readState, taskDir, writeRun, writeState, type ErrorFile, type FinalFile } from "@/harness/store";
import { DEFAULT_SETTINGS, heldKey } from "@/providers";
import { loadTask } from "@/tasks";
import { readJson, readLines } from "@/util";

const TASK = "5ac1f874-threejs-website";
const KEY = "sk-live-9f8e7d6c5b4a39281706ffeeddccbbaa-TESTKEY";
const TMP = path.join(process.cwd(), ".test-tmp");
const LONG = 240_000;

beforeAll(() => {
  process.env.BENCH_RUNS_DIR = path.join(TMP, "runs");
  process.env.BENCH_CACHE_DIR = path.join(TMP, "cache");
  // The judge here is always the stand-in, also on a machine that has a real key.
  process.env.BENCH_JUDGE_MOCK = "1";
  fs.rmSync(process.env.BENCH_RUNS_DIR, { recursive: true, force: true });
});

async function start(modelId: string, turns = 3, key = ""): Promise<string> {
  const run = startRun({ model: { api: "mock", baseUrl: "", modelId, settings: DEFAULT_SETTINGS }, key, turns, taskIds: [TASK] });
  await waitFor(run.id);
  return run.id;
}

const dirOf = (runId: string) => taskDir(runId, TASK);
const json = <T>(runId: string, rel: string) => readJson<T>(path.join(dirOf(runId), rel));
const has = (runId: string, rel: string) => fs.existsSync(path.join(dirOf(runId), rel));

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const name of fs.readdirSync(dir)) {
    const abs = path.join(dir, name);
    if (fs.statSync(abs).isDirectory()) out.push(...filesUnder(abs));
    else out.push(abs);
  }
  return out;
}

/** Every file that holds the text, anywhere under a folder. */
function filesContaining(dir: string, needle: string): string[] {
  const bytes = Buffer.from(needle, "utf8");
  return filesUnder(dir).filter((file) => fs.readFileSync(file).includes(bytes));
}

describe("a full run", () => {
  let runId = "";

  it(
    "goes from the model's own checks to a score",
    async () => {
      runId = await start("mock", 3, KEY);
      expect(readRun(runId)).toMatchObject({ status: "done", turns: 3, packVersion: "0.1", judge: { mock: true, model: "mock-judge", locked: false, passes: 3 } });
      expect(readState(runId, TASK)).toMatchObject({ status: "done", turnsDone: 3 });

      const criteria = json<{ criteria: { id: string; check: string }[]; sha256: string }>(runId, "criteria.json")!;
      expect(criteria.criteria.map((row) => row.id)).toEqual(["c1", "c2", "c3", "c4", "c5", "c6"]);
      expect(criteria.sha256).toMatch(/^[0-9a-f]{64}$/);

      // Turn 1 built the page as the model wrote it; turn 2 edited it; turn 3 said FINAL and changed nothing.
      const first = fs.readFileSync(path.join(dirOf(runId), "turn-1", "out", "index.html"), "utf8");
      const second = fs.readFileSync(path.join(dirOf(runId), "turn-2", "out", "index.html"), "utf8");
      expect(first).toContain("<title>Pomegranite cross-section</title>");
      expect(second).toContain("<title>Pomegranate cross-section</title>");
      expect(second).toContain("fps.textContent");
      expect(json<{ edits: unknown[] }>(runId, "turn-2/edits.json")!.edits).toHaveLength(2);
      expect(json<{ status: string; final: boolean; rebuilt: boolean }>(runId, "turn-2/outcome.json")).toMatchObject({ status: "REVISE", final: false, rebuilt: true });
      expect(json<{ status: string; final: boolean; rebuilt: boolean }>(runId, "turn-3/outcome.json")).toMatchObject({ status: "FINAL", final: true, rebuilt: false });
      expect(has(runId, "turn-3/built.json")).toBe(false);
      expect(json<FinalFile>(runId, "final.json")).toMatchObject({ turn: 2, endedBy: "FINAL", turnsUsed: 3, turnsAllowed: 3 });

      // The page was opened and photographed: two views at two moments, then its controls in use.
      const view = json<{ files: { pictures: { label: string }[]; page: { failure: string | null; requests: { url: string }[] } }[] }>(runId, "turn-1/view.json")!;
      expect(view.files[0]!.page.failure).toBeNull();
      const swept = view.files[0]!.pictures.filter((picture) => picture.label.includes("control sweep"));
      expect(view.files[0]!.pictures.length - swept.length).toBe(4);
      expect(swept.length).toBeGreaterThan(0);
      expect(view.files[0]!.page.requests.some((row) => row.url.includes("three.min.js"))).toBe(true);
    },
    LONG,
  );

  it("is judged in three passes, one statement at a time, and says the judge was a stand-in", () => {
    const score = describeRun(runId)!.tasks[0]!.score!;
    expect(score.judge).toMatchObject({ mock: true, model: "mock-judge", locked: false, passes: 3, retriesPerStatement: 5, statementsPerCall: 1 });
    expect(score.passes).toHaveLength(3);
    expect(score.statements).toHaveLength(50);
    expect(score.passes.every((pass) => pass.yes + pass.no === 50 && pass.unanswered === 0)).toBe(true);
    const sorted = score.passes.map((pass) => pass.percent!).sort((a, b) => a - b);
    expect(score.score).toBe(sorted[1]);
    expect(score.provisional).toBe(false);
    expect(score.final).toMatchObject({ turn: 2, endedBy: "FINAL" });
    expect(score.tested.calls).toBe(6);
    for (const pass of [1, 2, 3]) expect(json<{ seed: number; answers: object }>(runId, `judge/pass-${pass}.json`)).toMatchObject({ seed: pass });
    expect(listRuns().find((row) => row.id === runId)).toMatchObject({ status: "done", tasks: [{ score: score.score, endedBy: "FINAL" }] });
  });

  it("never writes the model's key anywhere", () => {
    expect(heldKey(runId)).toBe("");
    expect(filesContaining(TMP, KEY)).toEqual([]);
    expect(filesContaining(TMP, KEY.slice(8, 40))).toEqual([]);
  });

  it("shows the tested model the task and its own work, and never the rubric", () => {
    const task = loadTask(TASK);
    const requests = filesUnder(dirOf(runId)).filter((file) => file.endsWith(".request.json"));
    expect(requests).toHaveLength(6);
    const sent = requests.map((file) => fs.readFileSync(file, "utf8")).join("\n");
    for (const row of task.rubric) expect(sent).not.toContain(JSON.stringify(row.statement).slice(1, -1));
    expect(sent).not.toMatch(/Style reference|Regular input|acceptance criteria/i);
    expect(sent).toContain("reference-pomegranate-01.png");
    // Later turns show the model its own locked checks and the screenshots of its page.
    const revise = fs.readFileSync(path.join(dirOf(runId), "turn-2", "revise.request.json"), "utf8");
    expect(revise).toContain("The page title spells the fruit's name correctly.");
    expect(revise).toMatch(/desktop screenshot, 1440px wide/);
    expect(revise).toMatch(/phone screenshot, 390px wide/);
    expect(revise).toContain("TEXT FIELD /files/0/content");
    // The judge's files are a separate folder the model's requests never point at.
    expect(sent).not.toMatch(/judge\//);
  });

  it("refuses to continue or re-judge a run that needs neither", () => {
    expect(() => resumeRun(runId, "retry")).toThrow(/not stopped/);
    expect(() => rejudgeRun(runId, "missing")).toThrow(/already has an answer/);
    expect(() => rejudgeRun(runId, "replace_mock")).toThrow(/OPENROUTER_API_KEY/);
  });

  it(
    "marks a run cut short by a restart as stopped, and continues it without redoing finished work",
    async () => {
      const callsBefore = readLines(path.join(dirOf(runId), "calls.jsonl")).length;
      const scoreBefore = json<{ score: number }>(runId, "score.json")!.score;
      fs.rmSync(path.join(dirOf(runId), "score.json"));
      writeRun({ ...readRun(runId)!, status: "running" });
      writeState(runId, { ...readState(runId, TASK)!, status: "running", step: "Judging: pass 2 of 3" });

      settleInterrupted(runId);
      expect(readRun(runId)!.status).toBe("stopped");
      expect(json<ErrorFile>(runId, "error.json")).toMatchObject({ source: "platform", kind: "interrupted", step: "judge", retryNeedsKey: false, canJudgeLastGood: false });

      resumeRun(runId, "retry");
      await waitFor(runId);
      expect(readRun(runId)!.status).toBe("done");
      expect(json<{ score: number }>(runId, "score.json")!.score).toBe(scoreBefore);
      expect(readLines(path.join(dirOf(runId), "calls.jsonl"))).toHaveLength(callsBefore);
      expect(has(runId, "error.json")).toBe(false);
      expect(has(runId, "error-1.json")).toBe(true);
    },
    LONG,
  );
});

describe("turn limits", () => {
  it(
    "judges turn 1 when the run is given one turn",
    async () => {
      const runId = await start("mock", 1);
      expect(json<FinalFile>(runId, "final.json")).toMatchObject({ turn: 1, endedBy: "turn_cap", turnsUsed: 1, turnsAllowed: 1 });
      expect(has(runId, "turn-2")).toBe(false);
      expect(has(runId, "score.json")).toBe(true);
    },
    LONG,
  );

  it(
    "ends at the turn limit when the model never says FINAL",
    async () => {
      const runId = await start("mock-no-final", 3);
      expect(readRun(runId)!.status).toBe("done");
      expect(json<FinalFile>(runId, "final.json")).toMatchObject({ turn: 3, endedBy: "turn_cap", turnsUsed: 3 });
      expect(has(runId, "turn-3/built.json")).toBe(true);
    },
    LONG,
  );

  it("refuses a turn count outside 1 to 10, and a real API without a key", () => {
    const model = { api: "mock" as const, baseUrl: "", modelId: "mock", settings: DEFAULT_SETTINGS };
    expect(() => startRun({ model, key: "", turns: 0, taskIds: [TASK] })).toThrow(/1 to 10/);
    expect(() => startRun({ model, key: "", turns: 11, taskIds: [TASK] })).toThrow(/1 to 10/);
    expect(() => startRun({ model, key: "", turns: 3, taskIds: [] })).toThrow(/at least one task/);
    expect(() => startRun({ model: { ...model, api: "openai-compatible", baseUrl: "https://x.test/v1" }, key: " ", turns: 3, taskIds: [TASK] })).toThrow(/API key/);
  });
});

describe("replies that need a second go", () => {
  it(
    "continues a reply cut off at the output limit and stitches the parts",
    async () => {
      const runId = await start("mock-cutoff", 1);
      expect(readRun(runId)!.status).toBe("done");
      expect(has(runId, "turn-1/file-1.part-1.txt")).toBe(true);
      expect(has(runId, "turn-1/file-1.part-2.txt")).toBe(true);
      expect(has(runId, "turn-1/file-1.cont-1.request.json")).toBe(true);
      const whole = JSON.parse(fs.readFileSync(path.join(dirOf(runId), "turn-1", "file-1.reply.txt"), "utf8")) as { deliverables: unknown[] };
      expect(whole.deliverables).toHaveLength(1);
      expect(json<{ pieces: number }>(runId, "turn-1/file-1.reply.json")).toMatchObject({ complete: true, pieces: 2 });
    },
    LONG,
  );

  it(
    "asks once for a repair when a reply cannot be built, and goes on when the repair works",
    async () => {
      const runId = await start("mock-repair", 1);
      expect(readRun(runId)!.status).toBe("done");
      expect(json<{ problem: string }>(runId, "turn-1/file-1.problem.json")!.problem).toMatch(/HTML needs files/);
      const repair = fs.readFileSync(path.join(dirOf(runId), "turn-1", "file-1.repair.request.json"), "utf8");
      expect(repair).toMatch(/could not be built/);
      expect(has(runId, "turn-1/built.json")).toBe(true);
    },
    LONG,
  );

  it(
    "stops when the repair is broken too, with nothing to judge on turn 1",
    async () => {
      const runId = await start("mock-broken", 3);
      expect(readRun(runId)!.status).toBe("stopped");
      const error = json<ErrorFile>(runId, "error.json")!;
      expect(error).toMatchObject({ source: "output", kind: "broken_output", step: "turn", turn: 1, call: "file-1", canJudgeLastGood: false, lastGoodTurn: null });
      expect(has(runId, "score.json")).toBe(false);
      expect(has(runId, "final.json")).toBe(false);
      expect(() => resumeRun(runId, "judge_last_good")).toThrow(/no earlier built output/);
    },
    LONG,
  );

  it(
    "says so when the whole output limit went on thinking and no text was written",
    async () => {
      const runId = await start("mock-all-thinking", 3);
      expect(readRun(runId)!.status).toBe("stopped");
      const error = json<ErrorFile>(runId, "error.json")!;
      expect(error).toMatchObject({ source: "output", kind: "cut_off", step: "turn", turn: 1, call: "file-1" });
      expect(error.message).toMatch(/reached its output limit \(64,000 tokens used; the limit for this run is 64,000 tokens per reply\) before it wrote any text/);
      expect(error.help).toMatch(/maximum output tokens entered for this model[\s\S]*lower its effort or thinking setting/);
    },
    LONG,
  );
});

describe("a run that stops on a later turn", () => {
  it(
    "stops on a failed call, keeps the finished steps, and continues on retry",
    async () => {
      const runId = await start("mock-fail-once", 3);
      expect(readRun(runId)!.status).toBe("stopped");
      expect(readState(runId, TASK)!.status).toBe("stopped");
      expect(json<ErrorFile>(runId, "error.json")).toMatchObject({ source: "model", kind: "transport", step: "turn", turn: 2, call: "revise", canJudgeLastGood: true, lastGoodTurn: 1 });
      expect(has(runId, "score.json")).toBe(false);

      resumeRun(runId, "retry");
      await waitFor(runId);
      expect(readRun(runId)!.status).toBe("done");
      const calls = readLines<{ step: string; turn: number; error?: string }>(path.join(dirOf(runId), "calls.jsonl"));
      // Turn 1 was not done again: one criteria, one plan, one briefs, one file call.
      expect(calls.filter((row) => row.turn <= 1)).toHaveLength(4);
      expect(calls.filter((row) => row.error)).toHaveLength(1);
      expect(json<FinalFile>(runId, "final.json")).toMatchObject({ turn: 2, endedBy: "FINAL" });
      expect(json<{ tested: { calls: number; failedCalls: number } }>(runId, "score.json")!.tested).toMatchObject({ calls: 7, failedCalls: 1 });
      expect(describeRun(runId)!.tasks[0]!.pastErrors).toHaveLength(1);
    },
    LONG,
  );

  it(
    "keeps a key out of the run folder even when the API's own error text repeats it",
    async () => {
      const runId = await start("mock-leak", 3, KEY);
      expect(readRun(runId)!.status).toBe("stopped");
      const error = json<ErrorFile>(runId, "error.json")!;
      expect(error.kind).toBe("auth");
      expect(error.message).toContain("[redacted]");
      expect(error.message).not.toContain(KEY);
      expect(heldKey(runId)).toBe("");
      expect(filesContaining(TMP, KEY)).toEqual([]);

      resumeRun(runId, "retry", KEY);
      await waitFor(runId);
      expect(readRun(runId)!.status).toBe("done");
      expect(heldKey(runId)).toBe("");
      expect(filesContaining(TMP, KEY)).toEqual([]);
    },
    LONG,
  );

  it(
    "stops when edits fail twice, and can judge the last good output instead",
    async () => {
      const runId = await start("mock-bad-edit", 3);
      expect(readRun(runId)!.status).toBe("stopped");
      const error = json<ErrorFile>(runId, "error.json")!;
      expect(error).toMatchObject({ source: "output", kind: "broken_output", step: "turn", turn: 2, canJudgeLastGood: true, lastGoodTurn: 1 });
      expect(error.message).toMatch(/"find" text is not in/);
      expect(has(runId, "turn-2/revise.problem.json")).toBe(true);
      expect(has(runId, "turn-2/revise.repair.problem.json")).toBe(true);
      expect(has(runId, "turn-2/built.json")).toBe(false);

      resumeRun(runId, "judge_last_good");
      await waitFor(runId);
      expect(readRun(runId)!.status).toBe("done");
      expect(json<FinalFile>(runId, "final.json")).toMatchObject({ turn: 1, endedBy: "last_good_after_error", turnsUsed: 2, turnsAllowed: 3 });
      const score = json<{ score: number; final: { endedBy: string; turn: number } }>(runId, "score.json")!;
      expect(score.final).toMatchObject({ endedBy: "last_good_after_error", turn: 1 });
      expect(typeof score.score).toBe("number");
    },
    LONG,
  );
});

describe("a run that asks for generated media", () => {
  const CHECK = "check-generated-media";
  const at = (runId: string, rel: string) => path.join(taskDir(runId, CHECK), rel);
  async function startCheck(modelId: string): Promise<string> {
    const run = startRun({ model: { api: "mock", baseUrl: "", modelId, settings: DEFAULT_SETTINGS }, key: "", turns: 3, taskIds: [CHECK] });
    await waitFor(run.id);
    return run.id;
  }

  it(
    "makes each item once, reuses what a later turn leaves alone, and reports what was made with the score",
    async () => {
      const runId = await startCheck("mock-media");
      const run = readRun(runId)!;
      // A platform check is always a test run, and the generators it ran with are on record.
      expect(run).toMatchObject({ status: "done", test: true, generators: { standIn: true, video: { model: "alibaba/wan-3.0" } } });
      // The run record holds no limit and no setting of the platform's own for the generators.
      expect(Object.keys(run.generators!).sort()).toEqual(["image", "speech", "standIn", "video"]);
      expect(readJson<{ files: { filename: string }[] }>(at(runId, "turn-1/built.json"))!.files.map((file) => file.filename)).toEqual(["apple.png", "apple-turn.mp4", "apple-line.mp3"]);
      expect(readJson<FinalFile>(at(runId, "final.json"))).toMatchObject({ turn: 2, endedBy: "FINAL" });

      // Turn 2 changed the picture's prompt: a second picture was made, the clip and the line were used again.
      const task = describeRun(runId)!.tasks[0]!;
      expect(task.media!.totals).toMatchObject({ made: 4, reused: 2, pictures: 2, videoSeconds: 2, speechChars: 31, costUsd: 0, standIn: true });
      expect(task.media!.items.map((item) => [item.kind, item.madeTurn, item.uses.map((use) => use.turn)])).toEqual([
        ["image", 1, [1]],
        ["video", 1, [1, 2]],
        ["speech", 1, [1, 2]],
        ["image", 2, [2]],
      ]);
      expect(task.media!.items[0]!.request).toMatchObject({ prompt: "One red apple on a plain white table.", aspect: "1:1", references: [{ name: "apple-reference.png" }] });
      expect(task.score!.media).toMatchObject({ made: 4, pictures: 2, videoSeconds: 2 });
      // What the model chose is on record with each item, and so is what each turn made and cost.
      expect(task.media!.items[1]!.request).toMatchObject({ duration_sec: 2, aspect: "16:9", resolution: "480p" });
      expect(task.media!.items[1]!.result).toMatchObject({ width: 854, height: 480 });
      expect(task.media!.items[2]!.request).toMatchObject({ voice: "sarah", format: "mp3" });
      expect(task.media!.turns).toEqual([
        { turn: 1, made: 3, reused: 0, costUsd: 0, unpriced: 0 },
        { turn: 2, made: 1, reused: 2, costUsd: 0, unpriced: 0 },
      ]);
      // The two turns' pictures differ, the two turns' clips are the same file.
      const sha = (rel: string) => readJson<{ files: { filename: string; sha256: string }[] }>(at(runId, rel))!.files;
      expect(sha("turn-1/built.json")[0]!.sha256).not.toBe(sha("turn-2/built.json")[0]!.sha256);
      expect(sha("turn-1/built.json")[1]!.sha256).toBe(sha("turn-2/built.json")[1]!.sha256);
      // The mock model accepts video and audio, so both files are sent as themselves.
      const view = readJson<{ files: { name: string; delivery?: string; text?: string[]; pictures: unknown[] }[] }>(at(runId, "turn-1/view.json"))!;
      const clip = view.files.find((file) => file.name === "apple-turn.mp4")!;
      expect(clip).toMatchObject({ delivery: "native", pictures: [] });
      expect(clip.text?.join("\n")).toContain("attached as itself");
      expect(view.files.find((file) => file.name === "apple-line.mp3")!.delivery).toBe("native");
    },
    LONG,
  );

  it(
    "tells the model when it leaves out a field a generator cannot do without, or asks for something a generator refuses, and lets it ask again",
    async () => {
      const missing = await startCheck("mock-media-missing");
      expect(readRun(missing)!.status).toBe("done");
      expect(readJson<{ problem: string }>(at(missing, "turn-1/file-3.problem.json"))!.problem).toMatch(/apple-line\.mp3: speech 1 needs "voice": the speech generator does not speak without one/);
      // The reply with no voice made nothing; the reply that replaced it made the line.
      expect(describeRun(missing)!.tasks[0]!.media!.totals).toMatchObject({ videoSeconds: 2, pictures: 2, speechChars: 31, made: 4 });

      const refused = await startCheck("mock-media-refused");
      expect(readRun(refused)!.status).toBe("done");
      expect(readJson<{ problem: string }>(at(refused, "turn-1/file-1.problem.json"))!.problem).toMatch(/The picture generator would not make this/);
    },
    LONG,
  );

  it(
    "stops as the platform's fault when a generator is down, without asking the model to repair anything",
    async () => {
      const runId = await startCheck("mock-media-down");
      expect(readRun(runId)!.status).toBe("stopped");
      const error = readJson<ErrorFile>(at(runId, "error.json"))!;
      expect(error).toMatchObject({ source: "platform", kind: "generator_failed", step: "turn", turn: 1 });
      expect(error.message).toMatch(/generated media could not be made\. apple\.png: The picture generator returned HTTP 503/);
      expect(fs.existsSync(at(runId, "turn-1/file-1.problem.json"))).toBe(false);
      expect(fs.existsSync(at(runId, "turn-1/file-1.repair.request.json"))).toBe(false);
    },
    LONG,
  );
});
