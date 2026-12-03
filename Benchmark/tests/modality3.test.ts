// Modality 3: the tested model writes programs. The sandbox on its own, then whole runs with
// the mock model and the mock judge. A page is opened in a real browser, as in runs.test.ts.
import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { describeRun } from "@/harness/read";
import { resumeRun, startRun, waitFor } from "@/harness/run";
import { readRun, taskDir, type ErrorFile, type FinalFile } from "@/harness/store";
import { runProgram, type HelperMessage } from "@/modality3/sandbox";
import { DEFAULT_SETTINGS } from "@/providers";
import { readJson, readLines } from "@/util";

const TASK = "5ac1f874-threejs-website";
const TMP = path.join(process.cwd(), ".test-tmp", "modality3");
const LONG = 240_000;

beforeAll(() => {
  process.env.BENCH_RUNS_DIR = path.join(TMP, "runs");
  process.env.BENCH_CACHE_DIR = path.join(TMP, "cache");
  process.env.BENCH_JUDGE_MOCK = "1";
  fs.rmSync(TMP, { recursive: true, force: true });
});

let n = 0;
async function program(code: string, handle: (message: HelperMessage) => Promise<unknown> = async () => null) {
  const workDir = path.join(TMP, "sandbox", String((n += 1)));
  fs.mkdirSync(workDir, { recursive: true });
  const ran = await runProgram({ code, workDir, inputsDir: "", programFile: path.join(workDir, ".programs", "p.cjs"), handle });
  return { ...ran, workDir };
}

describe("the program sandbox", () => {
  it("runs a program in its working folder and reports what it printed", async () => {
    const ran = await program(`const fs = require("fs"); const path = require("path");
fs.writeFileSync(path.join(DELIVERABLES, "a.txt"), "hello"); fs.writeFileSync("notes.txt", "kept");
console.log("cwd is work:", process.cwd() === WORK); return;`);
    expect(ran.exitCode).toBe(0);
    expect(ran.stdout).toContain("cwd is work: true");
    expect(fs.readFileSync(path.join(ran.workDir, "deliverables", "a.txt"), "utf8")).toBe("hello");
    expect(fs.existsSync(path.join(ran.workDir, "notes.txt"))).toBe(true);
  });

  it("lets a program use the listed packages", async () => {
    const ran = await program(`const sharp = require("sharp"); const zlib = require("zlib"); const JSZip = require("jszip"); const { PDFDocument } = require("pdf-lib"); const Pptx = require("pptxgenjs");
await sharp({ create: { width: 8, height: 4, channels: 4, background: "#00604D" } }).png().toFile(DELIVERABLES + "/x.png");
const meta = await sharp(DELIVERABLES + "/x.png").metadata();
console.log(meta.width, meta.height, typeof zlib.deflateSync, typeof JSZip, typeof PDFDocument.create, typeof Pptx);`);
    expect(ran.stderr).toBe("");
    expect(ran.stdout.trim()).toBe("8 4 function function function function");
  });

  it("returns the whole error of a program that fails, with its stack", async () => {
    const ran = await program(`const data = JSON.parse("{not json");`);
    expect(ran.exitCode).toBe(1);
    expect(ran.stderr).toMatch(/SyntaxError/);
    expect(ran.stderr).toMatch(/p\.cjs/);
  });

  it("refuses the network, other processes, other modules and writes outside the working folder, and says which", async () => {
    const tries: Record<string, string> = {
      "child_process": `require("child_process")`,
      "https": `require("https")`,
      "is not available": `require("left-pad")`,
      "network": `await fetch("https://example.com")`,
      "inside its working folder only": `require("fs").writeFileSync(require("path").join(WORK, "..", "escaped.txt"), "x")`,
      "reads its working folder": `require("fs").readFileSync(require("path").join(require("os").homedir(), ".bashrc"))`,
    };
    for (const [expected, code] of Object.entries(tries)) {
      const ran = await program(code);
      expect(ran.exitCode, code).toBe(1);
      expect(ran.stderr, code).toContain(expected);
    }
  });

  it("answers a helper call, and passes a helper's failure to the program as an error it can catch", async () => {
    const ran = await program(
      `const got = await ffprobe(["-version"]); console.log("got", got.echo);
try { await show("nope.png"); } catch (error) { console.log("caught:", error.message); }`,
      async (message) => {
        if (message.type === "ffmpeg") return { echo: `${message.program}:${(message.args as string[]).join(" ")}` };
        throw new Error("no such file");
      },
    );
    expect(ran.exitCode).toBe(0);
    expect(ran.stdout).toContain("got ffprobe:-version");
    expect(ran.stdout).toContain("caught: no such file");
  });

  it("stops a program that runs too long", async () => {
    const workDir = path.join(TMP, "sandbox", "slow");
    const ran = await runProgram({ code: `await new Promise((resolve) => setTimeout(resolve, 60000));`, workDir, inputsDir: "", programFile: path.join(workDir, ".programs", "p.cjs"), handle: async () => null, timeoutMs: 1500 });
    expect(ran.timedOut).toBe(true);
  });
});

async function start(modelId: string, turns = 3): Promise<string> {
  const run = startRun({ model: { api: "mock", baseUrl: "", modelId, settings: DEFAULT_SETTINGS }, key: "", turns, taskIds: [TASK], generator: "modality3" });
  await waitFor(run.id);
  return run.id;
}
const at = (runId: string, rel: string) => path.join(taskDir(runId, TASK), rel);

describe("a Modality 3 run", () => {
  it(
    "writes its checks, builds with a program, changes the file on turn 2, says final on turn 3, and is judged",
    async () => {
      const id = await start("mock");
      const run = readRun(id)!;
      expect(run).toMatchObject({ status: "done", generator: "modality3" });
      // Turn 1 and turn 2 each delivered the page; turn 3 changed nothing.
      const one = readJson<{ files: { filename: string; sha256: string }[] }>(at(id, "turn-1/built.json"))!.files;
      const two = readJson<{ files: { filename: string; sha256: string }[] }>(at(id, "turn-2/built.json"))!.files;
      expect(one.map((file) => file.filename)).toEqual(["index.html"]);
      expect(two[0]!.sha256).not.toBe(one[0]!.sha256);
      expect(fs.readFileSync(at(id, "turn-2/out/index.html"), "utf8")).toContain("<title>Pomegranate cross-section</title>");
      expect(fs.existsSync(at(id, "turn-3/built.json"))).toBe(false);
      expect(readJson<FinalFile>(at(id, "final.json"))).toMatchObject({ turn: 2, endedBy: "FINAL", turnsUsed: 3 });
      // The model was shown its page as screenshots, and its own assessment is on record.
      expect(fs.readdirSync(at(id, "turn-1/views")).length).toBeGreaterThan(0);
      expect(readJson<{ status: string; criteria: unknown[] }>(at(id, "turn-3/assessment.json"))).toMatchObject({ status: "FINAL" });
      // Every call is in the log, and the output was judged.
      expect(readLines<{ step: string }>(at(id, "calls.jsonl")).filter((row) => row.step === "program").length).toBe(5);
      expect(readJson<{ score: number | null }>(at(id, "score.json"))).toBeTruthy();
      // The run page reads the run without knowing which kind it is.
      const view = describeRun(id)!;
      expect(view.tasks[0]!.turns.map((turn) => turn.calls.map((call) => call.name))).toEqual([["plan", "step-1", "step-2"], ["step-1", "step-2"], ["step-1"]]);
      // The plan and the look at its own files are sent as planning calls, the programs as building calls.
      const phaseOf = (rel: string) => readJson<{ body: { phase?: string } }>(at(id, rel))!.body.phase;
      expect([phaseOf("turn-1/plan.request.json"), phaseOf("turn-1/step-1.request.json"), phaseOf("turn-2/step-1.request.json"), phaseOf("turn-2/step-2.request.json")]).toEqual(["plan", "build", "plan", "build"]);
      expect(readJson<{ deliverables: { filename: string }[] }>(at(id, "turn-1/plan.json"))!.deliverables[0]!.filename).toBe("index.html");
    },
    LONG,
  );

  it(
    "joins a program that was cut off at the output limit, and the whole page is delivered",
    async () => {
      const id = await start("mock-cutoff", 1);
      expect(readRun(id)!.status).toBe("done");
      // The first reply stopped half-way through the program; the second piece was asked for and stitched on.
      expect(fs.existsSync(at(id, "turn-1/step-1.part-1.txt"))).toBe(true);
      expect(fs.existsSync(at(id, "turn-1/step-1.cont-1.request.json"))).toBe(true);
      expect(readJson<{ pieces: number }>(at(id, "turn-1/step-1.reply.json"))).toMatchObject({ pieces: 2 });
      const page = fs.readFileSync(at(id, "turn-1/out/index.html"), "utf8");
      expect(page.startsWith("<!DOCTYPE html>")).toBe(true);
      expect(page.trimEnd().endsWith("</html>")).toBe(true);
      expect(page.length).toBeGreaterThan(3000);
    },
    LONG,
  );

  it(
    "tells the model what went wrong in a program, and goes on when the next one works",
    async () => {
      const id = await start("mock-program-error", 1);
      expect(readRun(id)!.status).toBe("done");
      expect(fs.readFileSync(at(id, "turn-1/step-1.output.txt"), "utf8")).toMatch(/ENOENT/);
      const told = readJson<{ result: string }>(at(id, "turn-1/step-1.result.json"))!.result;
      expect(told).toContain("stopped with an error");
      expect(told).toContain("ENOENT");
      expect(told).toMatch(/FILES IN DELIVERABLES NOW:\n {2}\(none\)/);
      expect(readJson<{ result: string }>(at(id, "turn-1/step-2.result.json"))!.result).toMatch(/index\.html {2}[\d,]+ bytes {2}\(new by this program\)/);
    },
    LONG,
  );

  it(
    "stops and says so when no program delivers a file, and never calls that done",
    async () => {
      const id = await start("mock-program-empty", 2);
      expect(readRun(id)!.status).toBe("stopped");
      const error = readJson<ErrorFile>(at(id, "error.json"))!;
      expect(error).toMatchObject({ source: "output", kind: "no_files", step: "turn", turn: 1 });
      expect(error.message).toMatch(/12 programs and delivered no file/);
      expect(fs.existsSync(at(id, "final.json"))).toBe(false);
      expect(fs.existsSync(at(id, "score.json"))).toBe(false);
      // A retry does the turn again from its start.
      resumeRun(id, "retry");
      await waitFor(id);
      expect(readRun(id)!.status).toBe("stopped");
    },
    LONG,
  );

  it(
    "delivers a picture drawn with sharp and shows it back when the program asks",
    async () => {
      const id = await start("mock-program-png", 2);
      expect(readRun(id)!.status).toBe("done");
      const built = readJson<{ files: { filename: string; kind: string; bytes: number }[] }>(at(id, "turn-1/built.json"))!.files;
      expect(built).toMatchObject([{ filename: "mark.png", kind: "image" }]);
      const request = fs.readFileSync(at(id, "turn-1/step-2.request.json"), "utf8");
      expect(request).toContain("SHOWN, as you asked with show(): deliverables/mark.png");
      expect(request).toContain("640 x 360 px");
      expect(readJson<FinalFile>(at(id, "final.json"))).toMatchObject({ turn: 1, endedBy: "FINAL" });
    },
    LONG,
  );
});

// The real Craft programs are Windows programs kept outside git. This stand-in answers the two
// calls the platform makes of GridCraft, so the path from a program to a Craft CLI is exercised.
import { craftCall, searchCraft, type CraftSession } from "@/modality3/craft";

describe.skipIf(process.platform === "win32")("the path to a Craft program", () => {
  const home = path.join(TMP, "craft");
  const work = path.join(TMP, "craft-work");
  beforeAll(() => {
    const bin = path.join(home, "gridcraft", "gridcraft-0.20.0-windows-x64-portable", "gridcraft-cli.exe");
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.mkdirSync(work, { recursive: true });
    fs.writeFileSync(bin, `#!/bin/sh\nexec node "$(dirname "$0")/stand-in.cjs" "$@"\n`, { mode: 0o755 });
    fs.writeFileSync(
      path.join(path.dirname(bin), "stand-in.cjs"),
      `
const fs = require("fs");
const args = process.argv.slice(2);
if (args[0] === "commands") { console.log(JSON.stringify([{ id: "file.new", params: "{sheets:n=1}" }, { id: "cell.set", params: "{ref:str,value:any (the cell's value)}" }, { id: "cell.format", params: "{ref:str,bold:bool=false}" }])); process.exit(0); }
const cmds = []; let out = "";
for (let i = 1; i < args.length; i += 2) { if (args[i] === "--cmd") cmds.push(args[i + 1]); if (args[i] === "--out") out = args[i + 1]; }
if (cmds.some((cmd) => cmd.includes('"boom"'))) { console.error("cell.set: boom is not a value"); process.exit(2); }
fs.writeFileSync(out, cmds.join("\\n"));
`,
    );
    process.env.BENCH_CRAFT_DIR = home;
  });

  it("finds commands by a search and returns their whole parameter text", async () => {
    expect(await searchCraft("gridcraft", "")).toMatchObject({ total: 3, names: ["file.new", "cell.set", "cell.format"] });
    expect(await searchCraft("gridcraft", "cell set")).toMatchObject({ total: 1, commands: [{ id: "cell.set", params: "{ref:str,value:any (the cell's value)}" }] });
    await expect(searchCraft("nocraft", "x")).rejects.toThrow(/not a Craft program/);
  });

  it("runs a session's commands in order, and leaves the session as it was when one fails", async () => {
    const out = path.join(work, "deliverables", "book.xlsx");
    const session: CraftSession = { engine: "gridcraft", out, commands: [] };
    const ctx = { workDir: work, inputsDir: "", readRoots: [] };
    await craftCall(session, "file.new", { sheets: 1 }, ctx);
    await craftCall(session, "cell.set", { ref: "A1", value: 4 }, ctx);
    await expect(craftCall(session, "cell.set", { ref: "A2", value: "boom" }, ctx)).rejects.toThrow(/boom is not a value/);
    await expect(craftCall(session, "cell.paint", {}, ctx)).rejects.toThrow(/no command "cell.paint"/);
    await expect(craftCall(session, "cell.set", { ref: "A2", value: "/etc/passwd" }, ctx)).rejects.toThrow(/outside the working folder/);
    expect(fs.readFileSync(out, "utf8")).toBe('file.new={"sheets":1}\ncell.set={"ref":"A1","value":4}');
    expect(session.commands.length).toBe(2);
  });
});
