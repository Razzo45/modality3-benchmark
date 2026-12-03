/**
 * Judge files that are already on disk. The tested model is not called.
 *
 * The catering logos are the PNGs in the Modality 3 deliverable folder.
 * The other four tasks get small stand-in files so the judge, the three
 * passes, the median, the run record and the leaderboard still run.
 * The run is not a test run.
 */
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PDFDocument, StandardFonts } from "pdf-lib";
import PptxGenJS from "pptxgenjs";
import sharp from "sharp";
import {
  APP_VERSION,
  JUDGE_PASSES,
  codeRevision,
  currentPackVersion,
  fileHash,
  judgeConfig,
  loadEnvLocal,
  scoringFingerprint,
} from "../src/config";
import { generatorSettings } from "../src/generators/settings";
import { describeRun } from "../src/harness/read";
import { resumeRun, waitFor } from "../src/harness/run";
import {
  newRunId,
  runDir,
  taskDir,
  writeRun,
  writeState,
  type BuiltRecord,
  type ErrorFile,
  type FinalFile,
  type RunFile,
} from "../src/harness/store";
import { leaderboard } from "../src/results/leaderboard";
import { loadTask } from "../src/tasks";
import { API_BASE_URLS, DEFAULT_SETTINGS } from "../src/providers";
import { writeJson } from "../src/util";

const require = createRequire(path.join(process.cwd(), "package.json"));
const ffmpeg = require("ffmpeg-static") as string;
const logoDir = "C:\\Modality3\\runs\\ee4947c6-image\\deliverable";
const taskIds = [
  "ee4947c6-image",
  "5ac1f874-threejs-website",
  "4a2443c0-slides",
  "a47b3dc6-vector",
  "19a973f9-video-combined",
];

function place(dir: string, filename: string, bytes: Buffer): BuiltRecord {
  const folder = path.join(dir, "turn-1", "output");
  fs.mkdirSync(folder, { recursive: true });
  const abs = path.join(folder, filename);
  fs.writeFileSync(abs, bytes);
  const hashed = fileHash(abs);
  return {
    id: filename.replace(/\.[^.]+$/, ""),
    kind: path.extname(filename).slice(1).toLowerCase(),
    filename,
    path: path.relative(dir, abs).replace(/\\/g, "/"),
    folder: null,
    entry: null,
    bytes: hashed.bytes,
    sha256: hashed.sha256,
    notes: ["Placed on disk before judging. The tested model was not called."],
  };
}

async function dummyBytes(taskId: string): Promise<{ filename: string; bytes: Buffer }[]> {
  if (taskId === "5ac1f874-threejs-website") {
    return [{ filename: "index.html", bytes: Buffer.from("<!doctype html><html><body><p>Dummy page.</p></body></html>") }];
  }
  if (taskId === "4a2443c0-slides") {
    const deck = new PptxGenJS();
    deck.addSlide().addText("Dummy slide", { x: 0.5, y: 0.5, w: 8, h: 1 });
    const out = await deck.write({ outputType: "nodebuffer" });
    return [{ filename: "deck.pptx", bytes: Buffer.from(out as ArrayBuffer) }];
  }
  if (taskId === "a47b3dc6-vector") {
    const files = [];
    for (let n = 1; n <= 4; n += 1) {
      const pdf = await PDFDocument.create();
      const page = pdf.addPage([200, 200]);
      page.drawText(`Dummy page ${n}`, { x: 20, y: 100, size: 12, font: await pdf.embedFont(StandardFonts.Helvetica) });
      files.push({ filename: `dummy-${n}.pdf`, bytes: Buffer.from(await pdf.save()) });
    }
    return files;
  }
  if (taskId === "19a973f9-video-combined") {
    const clip = path.join(process.cwd(), ".cache", "dummy-clip.mp4");
    fs.mkdirSync(path.dirname(clip), { recursive: true });
    execFileSync(ffmpeg, ["-y", "-f", "lavfi", "-i", "color=c=gray:s=320x180:d=1", "-pix_fmt", "yuv420p", clip], { stdio: "ignore" });
    const video = fs.readFileSync(clip);
    const still = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#888888" } }).png().toBuffer();
    return [
      { filename: "promo.mp4", bytes: video },
      { filename: "promo-clean.mp4", bytes: video },
      { filename: "promo-feed.mp4", bytes: video },
      { filename: "cover.png", bytes: still },
      { filename: "cover-feed.png", bytes: still },
    ];
  }
  throw new Error(`No files for ${taskId}`);
}

async function filesFor(taskId: string, dir: string): Promise<BuiltRecord[]> {
  if (taskId === "ee4947c6-image") {
    const names = fs.readdirSync(logoDir).filter((name) => name.toLowerCase().endsWith(".png")).sort();
    return names.map((name) => place(dir, name, fs.readFileSync(path.join(logoDir, name))));
  }
  const made = await dummyBytes(taskId);
  return made.map((file) => place(dir, file.filename, file.bytes));
}

async function main(): Promise<void> {
  loadEnvLocal();
  const judge = judgeConfig();
  if (judge.mock) {
    console.error("The real judge is not available. OPENROUTER_API_KEY is not set for this app.");
    process.exitCode = 2;
    return;
  }
  const packVersion = currentPackVersion();
  const tasks = taskIds.map((id) => loadTask(id, packVersion));
  const id = newRunId();
  fs.mkdirSync(runDir(id), { recursive: true });
  const run: RunFile = {
    id,
    createdAt: new Date().toISOString(),
    appVersion: APP_VERSION,
    packVersion,
    codeRevision: codeRevision(),
    scoringFingerprint: Object.fromEntries(tasks.map((task) => [task.id, scoringFingerprint(task.dir)])),
    model: {
      api: "gemini",
      baseUrl: API_BASE_URLS.gemini,
      modelId: "google/gemini-4-carbon",
      settings: { ...DEFAULT_SETTINGS, maxOutputTokens: 32768, maxOutputTokensFrom: "outputTokenLimit" },
    },
    turns: 3,
    tasksAtOnce: 1,
    taskIds,
    test: false,
    judge: { mock: false, model: judge.model, locked: judge.locked, passes: JUDGE_PASSES },
    generators: generatorSettings(),
    status: "stopped",
    updatedAt: "",
  };
  writeRun(run);
  for (const task of tasks) {
    const dir = taskDir(id, task.id);
    fs.mkdirSync(dir, { recursive: true });
    const files = await filesFor(task.id, dir);
    const final: FinalFile = { turn: 1, endedBy: "turn_cap", turnsUsed: 1, turnsAllowed: 3, files };
    writeJson(path.join(dir, "final.json"), final);
    if (task.id === taskIds[0]) {
      const error: ErrorFile = {
        at: new Date().toISOString(),
        source: "judge",
        kind: "not_started",
        message: "The files are already on disk. Judging has not started. The tested model was not called.",
        help: "Retry to judge these files.",
        step: "judge",
        turn: 1,
        call: null,
        canJudgeLastGood: false,
        lastGoodTurn: 1,
        retryNeedsKey: false,
      };
      writeJson(path.join(dir, "error.json"), error);
      writeState(id, { taskId: task.id, status: "stopped", step: "Stopped", turnsDone: 1, judgeProgress: null, updatedAt: "" });
    } else {
      writeState(id, { taskId: task.id, status: "queued", step: "Waiting", turnsDone: 1, judgeProgress: null, updatedAt: "" });
    }
    console.log(`${task.id}: ${files.map((file) => file.filename).join(", ")}`);
  }
  console.log(`Run ${id} seeded. Judge: ${judge.model}, locked ${judge.locked}. Starting the judge.`);
  resumeRun(id, "retry");
  let last = "";
  const timer = setInterval(() => {
    const view = describeRun(id);
    const step = view?.tasks.map((task) => `${task.taskId} ${task.state?.status ?? "?"} ${task.state?.step ?? ""}`).join(" | ") ?? "";
    if (step && step !== last) {
      console.log(step);
      last = step;
    }
  }, 5000);
  await waitFor(id);
  clearInterval(timer);
  const view = describeRun(id);
  const board = leaderboard(packVersion);
  const row = board.rows.find((item) => item.runId === id);
  console.log(`Run folder: ${path.resolve(runDir(id))}`);
  console.log(`test flag: ${view?.run.test === true ? "true" : "false"}`);
  console.log(`status: ${view?.run.status}`);
  for (const task of view?.tasks ?? []) {
    if (task.error) console.log(`${task.taskId} STOPPED: ${task.error.message}`);
    const score = task.score;
    if (!score) continue;
    const passes = score.passes.map((pass) => (pass.percent === null ? "none" : pass.percent.toFixed(1))).join(", ");
    console.log(`${task.taskId} score ${score.score === null ? "none" : score.score.toFixed(1)} passes ${passes} mock ${score.judge.mock} provisional ${score.provisional}`);
  }
  if (row) console.log(`Leaderboard: headline ${row.headline === null ? "none" : row.headline.toFixed(1)}, mean ${row.mean === null ? "none" : row.mean.toFixed(1)}, provisional ${row.provisional}`);
  else console.log("Leaderboard: this run is not on it.");
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message.replace(/AIza[A-Za-z0-9_-]{20,}/g, "[redacted]").replace(/\b(sk|rk|or)-[A-Za-z0-9_-]{8,}/g, "[redacted]"));
  process.exitCode = 1;
});
