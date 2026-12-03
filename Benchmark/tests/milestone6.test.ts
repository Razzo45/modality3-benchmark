import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chartLines, leaderboard } from "@/results/leaderboard";
import { exportLeaderboard, exportRun } from "@/results/export";
import { DEFAULT_SETTINGS } from "@/providers";
import { loadTask } from "@/tasks";
import { parseCsvRubric, parseRubricEvidence, parseRubricJson } from "@/tasks/draft";
import { placeTask, readTaskFolder } from "@/tasks/import";
import type { TaskDraft } from "@/tasks/draft";

const TMP = path.join(process.cwd(), ".test-tmp", "milestone6");
const ROOT = path.join(TMP, "app");
const PACKS = path.join(ROOT, "packs");
const SAMPLE = "C:\\Users\\RazvanHome\\AppData\\Local\\Cursor\\AgentStores\\cursor_agent_stores\\bc-f31e0f1e-28a7-4a87-95c8-4333d79ed366\\files\\internal\\samples\\rubric-evidence-sample.json";
const prevRoot = process.env.BENCH_ROOT;
const prevCache = process.env.BENCH_CACHE_DIR;

beforeAll(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(PACKS, { recursive: true });
  process.env.BENCH_ROOT = ROOT;
  process.env.BENCH_CACHE_DIR = path.join(TMP, "cache");
});

afterAll(() => {
  if (prevRoot === undefined) delete process.env.BENCH_ROOT;
  else process.env.BENCH_ROOT = prevRoot;
  if (prevCache === undefined) delete process.env.BENCH_CACHE_DIR;
  else process.env.BENCH_CACHE_DIR = prevCache;
});

describe("task import", () => {
  it("reads a csv rubric, including notes", () => {
    const draft = parseCsvRubric('seat,id,family,tag,scope,statement,notes\n1,s1,format,File,output,"A page, one file.",curator only\n');
    expect(draft.statements).toHaveLength(1);
    expect(draft.statements[0]).toMatchObject({ id: "s1", statement: "A page, one file.", notes: "curator only", scope: "output" });
  });

  it("reads a json rubric", () => {
    const draft = parseRubricJson([{ seat: 2, id: "s2", tag: "File", statement: "It is HTML.", scope: "output" }]);
    expect(draft.statements[0]).toMatchObject({ seat: 2, id: "s2", family: "", notes: "" });
  });

  it("reads the rubric-evidence sample and leaves the evidence out", () => {
    const draft = parseRubricEvidence(JSON.parse(fs.readFileSync(SAMPLE, "utf8")) as unknown);
    expect(draft.rubricVersion).toBe("7");
    expect(draft.body).toBe("");
    expect(draft.inputs).toHaveLength(0);
    expect(draft.statements).toHaveLength(50);
    expect(draft.statements[0]).toMatchObject({ id: "5b48b7e3-f92d-4d39-aed7-e3d2414dc788", seat: 1, scope: "output", notes: "" });
    expect(draft.statements[0]).not.toHaveProperty("lint");
    expect(draft.statements[0]).not.toHaveProperty("golden");
    expect(draft.statements[0]).not.toHaveProperty("stability");
    expect(draft.ignored).toEqual(expect.arrayContaining(["lint", "golden", "stability", "gates"]));
  });

  it("uses the folder name when the three.js title is a line of dashes", () => {
    const draft = readTaskFolder(path.join(process.cwd(), "packs", "0.1", "5ac1f874-threejs-website"));
    expect(draft.title).toBe("5ac1f874-threejs-website");
    expect(draft.id).toBe("5ac1f874-threejs-website");
    expect(draft.statements).toHaveLength(50);
    expect(draft.inputs.map((file) => file.filename)).toEqual(["reference-pomegranate-02.png", "reference-pomegranate-01.png"]);
  });

  it("infers input files, keeps notes and roles out of the judge's task, and versions the pack", () => {
    const alpha: TaskDraft = {
      id: "alpha-task",
      title: "Alpha",
      discipline: "web",
      body: "Build alpha.\n",
      rubricVersion: null,
      statements: [{ seat: 1, id: "a1", family: "format", tag: "File", statement: "Alpha exists.", notes: "", scope: "output", inputFileIds: [], inferred: false }],
      inputs: [],
      ignored: [],
      source: "json",
      sourceDir: null,
    };
    expect(placeTask({ packsRoot: PACKS, version: "0.1", draft: alpha }).status).toBe("created");

    const folder = path.join(TMP, "beta-task");
    fs.mkdirSync(path.join(folder, "inputs"), { recursive: true });
    fs.writeFileSync(path.join(folder, "task-body.md"), "Make the page.\r\n");
    fs.writeFileSync(path.join(folder, "acceptance-criteria.md"), "do not import");
    fs.writeFileSync(path.join(folder, "meta.json"), JSON.stringify({ title: "----" }));
    fs.writeFileSync(path.join(folder, "inputs", "brand-guide.pdf"), "guide");
    fs.writeFileSync(path.join(folder, "inputs-manifest.json"), JSON.stringify([{ name: "brand-guide.pdf", filename: "brand-guide.pdf", role: "Distractor" }]));
    fs.writeFileSync(
      path.join(folder, "rubric.json"),
      JSON.stringify([
        { seat: 1, id: "s1", family: "format", tag: "Look", statement: "The colours follow the brand guide.", notes: "for the curator", scope: "inputs" },
        { seat: 2, id: "s2", family: "format", tag: "File", statement: "The page is one HTML file.", notes: "", scope: "output" },
      ]),
    );
    const draft = readTaskFolder(folder);
    expect(draft.title).toBe("beta-task");
    expect(draft.ignored).toContain("acceptance criteria");
    expect(draft.statements[0]).toMatchObject({ inferred: true, inputFileIds: ["in1"], notes: "for the curator" });
    draft.title = "Beta page";
    draft.discipline = "web";
    const saved = placeTask({ packsRoot: PACKS, version: "0.2", draft });
    expect(saved).toMatchObject({ status: "created", basedOn: "0.1" });
    expect(fs.existsSync(path.join(PACKS, "0.2", "alpha-task", "task-body.md"))).toBe(false);
    expect(fs.existsSync(path.join(saved.dir, "acceptance-criteria.md"))).toBe(false);
    const rubric = JSON.parse(fs.readFileSync(path.join(saved.dir, "rubric.json"), "utf8")) as { notes: string; inputFileIds?: string[] }[];
    expect(rubric[0]!.notes).toBe("for the curator");
    expect(rubric[0]!.inputFileIds).toEqual(["in1"]);
    const manifest = JSON.parse(fs.readFileSync(path.join(saved.dir, "inputs-manifest.json"), "utf8")) as { role: string }[];
    expect(manifest[0]!.role).toBe("Distractor");

    const task = loadTask("beta-task", "0.2");
    expect(task.rubric[0]).toMatchObject({ scope: "inputs", inputFileIds: ["in1"] });
    expect(task.rubric[0]).not.toHaveProperty("notes");
    expect("role" in task.inputFiles[0]!).toBe(false);
    expect(loadTask("alpha-task", "0.2").body).toBe("Build alpha.\n");
    expect(placeTask({ packsRoot: PACKS, version: "0.2", draft }).status).toBe("unchanged");

    draft.body = "Make a different page.\n";
    expect(() => placeTask({ packsRoot: PACKS, version: "0.2", draft })).toThrow(/new pack version/);
    const next = placeTask({ packsRoot: PACKS, version: "0.3", draft });
    expect(next.basedOn).toBe("0.2");
    expect(fs.existsSync(path.join(PACKS, "0.3", "alpha-task"))).toBe(false);
    expect(loadTask("beta-task", "0.3").body).toBe("Make a different page.\n");
    expect(loadTask("alpha-task", "0.3").body).toBe("Build alpha.\n");
  });
});

describe("leaderboard and export", () => {
  const runs = path.join(TMP, "runs");
  const packs = path.join(TMP, "board-packs");

  function writeRun(id: string, patch: Record<string, unknown>, score: number | null, extra?: { test?: boolean; status?: string; api?: string; pack?: string }) {
    const dir = path.join(runs, id, "task-one");
    fs.mkdirSync(path.join(dir, "turn-1"), { recursive: true });
    fs.mkdirSync(path.join(dir, "judge"), { recursive: true });
    const run = {
      id,
      createdAt: patch.createdAt,
      appVersion: "0.1",
      packVersion: extra?.pack ?? "9.9",
      codeRevision: "abc",
      scoringFingerprint: {},
      model: { api: extra?.api ?? "openai-compatible", baseUrl: "https://example.test/v1", modelId: patch.modelId, settings: { ...DEFAULT_SETTINGS, temperature: 0.2, reasoningEffort: "high" } },
      turns: 3,
      taskIds: ["task-one", "check-generated-media"],
      test: extra?.test === true,
      judge: { mock: false, model: "qwen/qwen3.8-omni-flash", locked: true, passes: 1 },
      status: extra?.status ?? "done",
      updatedAt: patch.createdAt,
    };
    fs.writeFileSync(path.join(runs, id, "run.json"), JSON.stringify(run));
    fs.writeFileSync(path.join(dir, "final.json"), JSON.stringify({ turn: 2, endedBy: "FINAL", turnsUsed: 2, turnsAllowed: 3, files: [] }));
    fs.writeFileSync(path.join(dir, "criteria.json"), JSON.stringify({ criteria: [{}, {}], sha256: "x", lockedAt: patch.createdAt }));
    fs.writeFileSync(path.join(dir, "turn-1", "assessment.json"), JSON.stringify({ ready: false }));
    fs.writeFileSync(path.join(dir, "turn-1", "view.json"), JSON.stringify({ files: [{ name: "page.html", delivery: "native" }] }));
    fs.writeFileSync(path.join(dir, "calls.jsonl"), `${JSON.stringify({ at: patch.createdAt, turn: 1, step: "file", call: "file-1", label: "page", model: patch.modelId, provider: "vendor", stop: "stop", rawStop: "stop", attempts: 2, latencyMs: 1500, inputTokens: 10, outputTokens: 5, reasoningTokens: 2, cachedTokens: 0, costUsd: 0.25 })}\n`);
    fs.writeFileSync(
      path.join(dir, "score.json"),
      JSON.stringify({
        taskId: "task-one",
        taskTitle: "One",
        score,
        provisional: false,
        tested: { calls: 1, failedCalls: 0, inputTokens: 10, outputTokens: 5, reasoningTokens: 2, modelSeconds: 1.5, costUsd: 0.25 },
        judge: { mock: false, model: "qwen/qwen3.8-omni-flash", locked: true, temperature: 0.2, reasoningEffort: "low", providerPinned: "alibaba", providers: { alibaba: 1 }, passes: 1, retriesPerStatement: 5, statementsPerCall: 1 },
        statements: [{ id: "s1", seat: 1, tag: "File", statement: "It exists.", answers: [true], evidence: ["the file"], errors: [null], flipped: false }],
      }),
    );
    fs.writeFileSync(path.join(dir, "judge", "pass-1.json"), JSON.stringify({ pass: 1, model: "qwen/qwen3.8-omni-flash", providers: { alibaba: 1 } }));
    const checkDir = path.join(runs, id, "check-generated-media");
    fs.mkdirSync(checkDir, { recursive: true });
    fs.writeFileSync(path.join(checkDir, "score.json"), JSON.stringify({ taskId: "check-generated-media", taskTitle: "Check", score: 99, provisional: false, tested: { calls: 1, failedCalls: 0, inputTokens: 1000, outputTokens: 1000, reasoningTokens: 0, modelSeconds: 50, costUsd: 9 } }));
  }

  it("keeps test runs and check tasks out, and charts score against run date", () => {
    fs.mkdirSync(path.join(packs, "9.9"), { recursive: true });
    fs.writeFileSync(
      path.join(packs, "9.9", "pack.json"),
      JSON.stringify({
        version: "9.9",
        tasks: [
          { id: "task-one", title: "One", discipline: "web" },
          { id: "check-generated-media", title: "Check", discipline: "check", check: true },
        ],
      }),
    );
    writeRun("20261126-120000-aaa1", { createdAt: "2026-11-26T12:00:00.000Z", modelId: "model-a" }, 40);
    writeRun("20261126-150000-aaa2", { createdAt: "2026-11-26T15:00:00.000Z", modelId: "model-a" }, 80);
    writeRun("20261126-160000-bbb1", { createdAt: "2026-11-26T16:00:00.000Z", modelId: "model-b" }, 10);
    writeRun("20261126-170000-ccc1", { createdAt: "2026-11-26T17:00:00.000Z", modelId: "model-a" }, 100, { test: true });
    writeRun("20261126-180000-ddd1", { createdAt: "2026-11-26T18:00:00.000Z", modelId: "mock-model" }, 100, { api: "mock" });
    writeRun("20261126-190000-eee1", { createdAt: "2026-11-26T19:00:00.000Z", modelId: "model-a" }, 100, { status: "running" });
    writeRun("20261126-200000-fff1", { createdAt: "2026-11-26T20:00:00.000Z", modelId: "model-a" }, 100, { pack: "0.1" });

    const board = leaderboard("9.9", { runsDir: runs, packsRoot: packs });
    expect(board.rows.map((row) => row.runId)).toEqual(["20261126-120000-aaa1", "20261126-150000-aaa2", "20261126-160000-bbb1"]);
    expect(board.tasks.map((task) => task.id)).toEqual(["task-one"]);
    expect(board.rows[0]).toMatchObject({ headline: 40, mean: 40, costUsd: 0.25, tokens: 15, modelSeconds: 1.5, settingsLabel: "temperature 0.2 · effort high · JSON" });
    expect(board.rows[0]!.tasks).toHaveLength(1);
    const chart = chartLines(board.rows);
    const line = chart.lines.find((item) => item.modelId === "model-a")!;
    expect(line.points).toHaveLength(2);
    expect(line.points[1]!.x).toBeGreaterThan(line.points[0]!.x);
    expect(line.points[1]!.y).toBeLessThan(line.points[0]!.y);
    expect(exportLeaderboard("9.9", { runsDir: runs, packsRoot: packs }).rows).toHaveLength(3);
  });

  it("exports one run with the recorded fields", () => {
    const file = exportRun("20261126-120000-aaa1", { runsDir: runs });
    expect(file).not.toBeNull();
    const run = file!.run as { modelId: string; api: string; packVersion: string; settings: { temperature: number } };
    expect(run).toMatchObject({ modelId: "model-a", api: "openai-compatible", packVersion: "9.9" });
    expect(run.settings.temperature).toBe(0.2);
    const task = (file!.tasks as Record<string, unknown>[])[0]!;
    expect(task).toMatchObject({ endedBy: "FINAL", turnsUsed: 2, criteriaCount: 2, media: null });
    expect(task.turns).toMatchObject([{ selfAssessment: { ready: false }, views: [{ name: "page.html", delivery: "native" }] }]);
    expect(task.calls).toMatchObject([{ inputTokens: 10, outputTokens: 5, reasoningTokens: 2, cachedTokens: 0, costUsd: 0.25, stop: "stop", retries: 1 }]);
    expect(task.judge).toMatchObject({
      model: "qwen/qwen3.8-omni-flash",
      passes: [{ provider: "alibaba", settings: { temperature: 0.2, reasoningEffort: "low" }, verdicts: [{ id: "s1", answer: true, evidence: "the file" }] }],
    });
  });
});
