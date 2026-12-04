// Modality 3: the tested model writes programs. The sandbox on its own, then whole runs with
// the mock model and the mock judge. A page is opened in a real browser, as in runs.test.ts.
import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { applyChange, parseDelivery, programOf, stitchProgram } from "@/harness/programTurns";
import { describeRun, listRuns } from "@/harness/read";
import { exportRun } from "@/results/export";
import { NO_DELIVERY_EVIDENCE, resumeRun, startRun, waitFor } from "@/harness/run";
import { readRun, taskDir, type ErrorFile, type FinalFile } from "@/harness/store";
import { runProgram, type HelperMessage } from "@/modality3/sandbox";
import { DEFAULT_SETTINGS, heldKey } from "@/providers";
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

  it("lets a program check JavaScript with the vm module", async () => {
    const ran = await program(`const vm = require("vm"); new vm.Script("const a = 1;"); try { new vm.Script("const = ;"); } catch (error) { console.log(error.name); }`);
    expect(ran.exitCode).toBe(0);
    expect(ran.stdout.trim()).toBe("SyntaxError");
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
      "worker_threads": `require("worker_threads")`,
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
try { await generateSpeech({ text: "x" }, "a.mp3"); } catch (error) { console.log("caught:", error.message); }`,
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
    "plans, writes one program, inspects and changes the file on turn 2, says FINAL on turn 3, and is judged",
    async () => {
      const id = await start("mock");
      const run = readRun(id)!;
      expect(run).toMatchObject({ status: "done", generator: "modality3" });
      const one = readJson<{ files: { filename: string; sha256: string }[] }>(at(id, "turn-1/built.json"))!.files;
      const two = readJson<{ files: { filename: string; sha256: string }[] }>(at(id, "turn-2/built.json"))!.files;
      expect(one.map((file) => file.filename)).toEqual(["index.html"]);
      expect(two[0]!.sha256).not.toBe(one[0]!.sha256);
      expect(fs.readFileSync(at(id, "turn-2/out/index.html"), "utf8")).toContain("<title>Pomegranate cross-section</title>");
      // Turn 2 was an edit block: two changes, and every other line of the page is the line turn 1 wrote.
      expect(readJson<{ edited: { path: string; changes: number }[] }>(at(id, "turn-2/program.result.json"))!.edited).toEqual([{ path: "deliverables/index.html", changes: 2 }]);
      const before = fs.readFileSync(at(id, "turn-1/out/index.html"), "utf8").split("\n");
      const after = new Set(fs.readFileSync(at(id, "turn-2/out/index.html"), "utf8").split("\n"));
      expect(before.filter((line) => !after.has(line)).length).toBeLessThanOrEqual(4);
      expect(fs.existsSync(at(id, "turn-3/built.json"))).toBe(false);
      expect(readJson<FinalFile>(at(id, "final.json"))).toMatchObject({ turn: 2, endedBy: "FINAL", turnsUsed: 3 });
      expect(fs.readdirSync(at(id, "turn-1/views")).length).toBeGreaterThan(0);
      expect(readJson<{ status: string }>(at(id, "turn-2/assessment.json"))).toMatchObject({ status: "REVISE" });
      expect(readJson<{ status: string }>(at(id, "turn-3/assessment.json"))).toMatchObject({ status: "FINAL" });
      expect(readJson<{ score: number | null }>(at(id, "score.json"))).toBeTruthy();
      // The whole run is seven calls: the checks, then a fixed shape per turn. Nothing ran twice.
      const view = describeRun(id)!;
      expect(view.tasks[0]!.turns.map((turn) => turn.calls.map((call) => call.name))).toEqual([["plan", "program"], ["inspect", "program"], ["inspect"]]);
      expect(readLines<{ step: string }>(at(id, "calls.jsonl")).map((row) => row.step)).toEqual(["criteria", "plan", "program", "revise", "program", "revise"]);
      // The plan and the inspections are planning calls; the programs are building calls and are not asked for as JSON.
      const body = (rel: string) => readJson<{ body: { phase?: string } }>(at(id, rel))!.body;
      expect([body("turn-1/plan.request.json").phase, body("turn-1/program.request.json").phase, body("turn-2/inspect.request.json").phase, body("turn-2/program.request.json").phase]).toEqual(["plan", "build", "plan", "build"]);
      // The page was sent as itself in a file block and written as sent; the program only checked it.
      expect(readJson<{ wrote: { path: string; bytes: number }[] }>(at(id, "turn-1/program.result.json"))!.wrote).toMatchObject([{ path: "deliverables/index.html" }]);
      const reply = fs.readFileSync(at(id, "turn-1/program.reply.txt"), "utf8");
      const sent = reply.slice(reply.indexOf("===\n") + 4, reply.indexOf("=== END FILE ==="));
      expect(fs.readFileSync(at(id, "turn-1/out/index.html"), "utf8")).toBe(sent);
      expect(fs.readFileSync(at(id, "turn-1/program.js"), "utf8").startsWith('const fs = require("fs");')).toBe(true);
    },
    LONG,
  );

  it(
    "joins a program that was cut off at the output limit, and the whole page is delivered",
    async () => {
      const id = await start("mock-cutoff", 1);
      expect(readRun(id)!.status).toBe("done");
      expect(fs.existsSync(at(id, "turn-1/program.part-1.txt"))).toBe(true);
      expect(fs.existsSync(at(id, "turn-1/program.cont-1.request.json"))).toBe(true);
      expect(readJson<{ pieces: number }>(at(id, "turn-1/program.reply.json"))).toMatchObject({ pieces: 2 });
      const page = fs.readFileSync(at(id, "turn-1/out/index.html"), "utf8");
      expect(page.startsWith("<!DOCTYPE html>")).toBe(true);
      expect(page.trimEnd().endsWith("</html>")).toBe(true);
      // A continued reply is one program, not two: no correction was asked for.
      expect(fs.existsSync(at(id, "turn-1/program-fix.js"))).toBe(false);
    },
    LONG,
  );

  it(
    "shows the model a program that failed and takes one corrected program, and no more",
    async () => {
      const id = await start("mock-program-error", 1);
      expect(readRun(id)!.status).toBe("done");
      const first = readJson<{ failed: boolean; told: string }>(at(id, "turn-1/program.result.json"))!;
      expect(first.failed).toBe(true);
      expect(first.told).toContain("stopped with an error");
      expect(first.told).toContain("ENOENT");
      expect(first.told).toContain("You may send one corrected reply. It is the last one this turn.");
      const fix = readJson<{ failed: boolean; told: string }>(at(id, "turn-1/program-fix.result.json"))!;
      expect(fix.failed).toBe(false);
      expect(fix.told).toMatch(/index\.html {2}[\d,]+ bytes {2}\(new by this reply\)/);
      expect(readJson<{ edits: number; note: string }>(at(id, "turn-1/outcome.json"))).toMatchObject({ edits: 2, note: "The first reply failed; the corrected reply worked." });
    },
    LONG,
  );

  it(
    "scores a task 0, with the reason, when the program and its correction deliver no file, and asks no judge",
    async () => {
      const id = await start("mock-program-empty", 2);
      // The task is over: one reply and one correction were given. It is a result, not a stopped run.
      expect(readRun(id)!.status).toBe("done");
      expect(fs.existsSync(at(id, "error.json"))).toBe(false);
      // Two programs ran, and only two. Turn 2 did not run.
      expect(readLines<{ step: string }>(at(id, "calls.jsonl")).filter((row) => row.step === "program").length).toBe(2);
      expect(fs.existsSync(at(id, "turn-2"))).toBe(false);
      expect(readJson<FinalFile>(at(id, "final.json"))).toMatchObject({ turn: 1, endedBy: "no_delivery", turnsUsed: 1, files: [] });
      const score = readJson<Record<string, any>>(at(id, "score.json"))!;
      expect(score.score).toBe(0);
      expect(score.provisional).toBe(false);
      expect(score.notJudged).toMatch(/delivered no file/);
      expect(score.judge).toMatchObject({ model: "not judged", mock: false });
      expect(score.costUsd).toBe(0);
      expect(score.usage.calls).toBe(0);
      expect(score.passes.length).toBe(3);
      expect(score.statements.length).toBeGreaterThan(0);
      expect(score.statements.every((row: any) => row.answers.every((answer: boolean) => answer === false) && row.evidence[0] === NO_DELIVERY_EVIDENCE)).toBe(true);
      // No judge folder: nothing was sent to a judge.
      expect(fs.existsSync(at(id, "judge"))).toBe(false);
      // The pages and the export read it as any finished task.
      expect(describeRun(id)).toBeTruthy();
      expect(listRuns().find((row) => row.id === id)?.tasks[0]).toMatchObject({ score: 0, endedBy: "no_delivery" });
      expect(exportRun(id)).toBeTruthy();
    },
    LONG,
  );

  it(
    "delivers a picture drawn with sharp, and ends when the model says FINAL on turn 2",
    async () => {
      const id = await start("mock-program-png", 3);
      expect(readRun(id)!.status).toBe("done");
      expect(readJson<{ files: { filename: string; kind: string }[] }>(at(id, "turn-1/built.json"))!.files).toMatchObject([{ filename: "mark.png", kind: "image" }]);
      expect(fs.readFileSync(at(id, "turn-2/inspect.request.json"), "utf8")).toContain("640 x 360");
      expect(readJson<FinalFile>(at(id, "final.json"))).toMatchObject({ turn: 1, endedBy: "FINAL", turnsUsed: 2 });
      expect(fs.existsSync(at(id, "turn-2/program.js"))).toBe(false);
    },
    LONG,
  );

  it(
    "opens a delivered page in the browser, and a page that throws there is corrected within the turn",
    async () => {
      const id = await start("mock-page-error", 1);
      expect(readRun(id)!.status).toBe("done");
      const first = readJson<{ failed: boolean; exitCode: number; told: string; pageProblems: string[] }>(at(id, "turn-1/program.result.json"))!;
      // The program ran to its end and the file was there. Only the browser showed the page was broken.
      expect(first.exitCode).toBe(0);
      expect(first.failed).toBe(true);
      expect(first.pageProblems.join(" ")).toMatch(/notDefinedAnywhere/);
      expect(first.told).toContain("THE BROWSER'S CONSOLE");
      expect(first.told).toContain("A page a person opens must load and run without errors.");
      // The correction was asked for with the work itself in front of the model: the page as it opens, in pictures, and the console's message whole.
      const asked = readJson<{ body: { turns: { role: string; parts: { type: string; text?: string; label?: string }[] }[] } }>(at(id, "turn-1/program-fix.request.json"))!.body.turns.at(-1)!;
      expect(asked.parts.some((part) => part.type === "text" && part.text === "YOUR FILES AS THEY ARE NOW, opened by the platform:")).toBe(true);
      expect(asked.parts.filter((part) => part.type === "image").length).toBeGreaterThanOrEqual(2);
      expect(first.told).toMatch(/index\.html \[desktop, mobile\] Uncaught: ReferenceError: notDefinedAnywhere is not defined/);
      expect(first.told.match(/notDefinedAnywhere is not defined/g)!.length).toBe(1);
      const fix = readJson<{ failed: boolean; pageProblems?: string[] }>(at(id, "turn-1/program-fix.result.json"))!;
      expect(fix.failed).toBe(false);
      expect(fix.pageProblems).toBeUndefined();
      // The page's own back-ticks and ${} arrived untouched: nothing was escaped on the way.
      expect(fs.readFileSync(at(id, "turn-1/out/index.html"), "utf8")).toContain("const label = `seed ${7}`;");
    },
    LONG,
  );

  it(
    "reports a failed program and a broken page together, so the one correction can deal with both",
    async () => {
      const id = await start("mock-both-errors", 1);
      expect(readRun(id)!.status).toBe("done");
      const first = readJson<{ failed: boolean; exitCode: number; told: string; pageProblems: string[] }>(at(id, "turn-1/program.result.json"))!;
      expect(first.exitCode).toBe(1);
      // The program's failure did not hide the page's: the page was still opened and its error is in the same message.
      expect(first.told).toContain('require("worker_threads") is not available');
      expect(first.told).toContain("THE BROWSER'S CONSOLE");
      expect(first.pageProblems.join(" ")).toMatch(/notDefinedAnywhere/);
      const fix = readJson<{ failed: boolean; edited: { path: string; changes: number }[]; wrote: unknown[] }>(at(id, "turn-1/program-fix.result.json"))!;
      // The correction was an edit of one line, not the page sent again.
      expect(fix).toMatchObject({ failed: false, edited: [{ path: "deliverables/index.html", changes: 1 }], wrote: [] });
      expect(fs.readFileSync(at(id, "turn-1/out/index.html"), "utf8")).not.toContain("notDefinedAnywhere");
      expect(readJson<{ note: string }>(at(id, "turn-1/outcome.json"))!.note).toBe("The first reply failed; the corrected reply worked.");
    },
    LONG,
  );

  it(
    "does not take a file whose bytes are not what its name says, and lets the model correct it once",
    async () => {
      const id = await start("mock-wrong-type", 2);
      expect(readRun(id)!.status).toBe("done");
      const first = readJson<{ failed: boolean; exitCode: number; told: string }>(at(id, "turn-1/program.result.json"))!;
      // No program failed and a file was there. It simply was not a PNG.
      expect(first).toMatchObject({ failed: true, exitCode: 0 });
      expect(first.told).toContain("FILES THAT DO NOT OPEN");
      expect(first.told).toMatch(/mark\.png is named as a PNG picture, but its bytes are an SVG drawing/);
      expect(first.told).toContain("A file a person is handed must open.");
      expect(readJson<{ failed: boolean }>(at(id, "turn-1/program-fix.result.json"))!.failed).toBe(false);
      expect(readJson<{ files: { filename: string; kind: string }[] }>(at(id, "turn-1/built.json"))!.files).toMatchObject([{ filename: "mark.png", kind: "image" }]);
      expect(fs.readFileSync(at(id, "turn-1/out/mark.png")).subarray(1, 4).toString()).toBe("PNG");
    },
    LONG,
  );

  it("reads a reply's blocks character for character", () => {
    const page = "<script>\nconst a = `x ${1}`;\nconst b = 'it\\'s';\n// === not a marker ===\n</script>";
    const reply = `=== FILE: deliverables/a.html ===\n${page}\n=== END FILE ===\n\n=== FILE: notes/src.svg ===\n<svg/>\n=== END FILE ===\n=== PROGRAM ===\nconsole.log("=== FILE: x ===");\n=== END PROGRAM ===\n`;
    const read = parseDelivery(reply);
    expect(read.files).toEqual([{ path: "deliverables/a.html", content: `${page}\n` }, { path: "notes/src.svg", content: "<svg/>\n" }]);
    expect(read.program).toBe('console.log("=== FILE: x ===");');
    // Windows line breaks in the reply stay inside the content and do not leak from the marker lines.
    expect(parseDelivery("=== FILE: a.txt ===\r\none\r\ntwo\r\n=== END FILE ===\r\n").files).toEqual([{ path: "a.txt", content: "one\r\ntwo\r\n" }]);
    // A block left open ends where the next starts, or at the end of the reply.
    expect(parseDelivery("=== FILE: a.txt ===\none\n=== FILE: b.txt ===\ntwo").files).toEqual([{ path: "a.txt", content: "one\n" }, { path: "b.txt", content: "two\n" }]);
    // A reply with no marker at all is one program.
    expect(parseDelivery("console.log(1);")).toEqual({ files: [], edits: [], program: "console.log(1);" });
    expect(parseDelivery("=== FILE: a.txt ===\nx\n=== END FILE ===").program).toBeNull();
  });

  it("reads an edit block and changes only the lines it names", () => {
    const reply = "=== EDIT: deliverables/a.html ===\n<<<<<<< FIND\n  const speed = 1;\n======= REPLACE\n  const speed = 0.25;\n  const label = `x ${speed}`;\n>>>>>>> END\n<<<<<<< FIND\n<p>old</p>\n======= REPLACE\n>>>>>>> END\n=== END EDIT ===\n";
    const read = parseDelivery(reply);
    expect(read.edits).toEqual([{ path: "deliverables/a.html", changes: [{ find: "  const speed = 1;", replace: "  const speed = 0.25;\n  const label = `x ${speed}`;" }, { find: "<p>old</p>", replace: "" }] }]);
    const page = "<script>\n  const speed = 1;\n  run(speed);\n</script>\n<p>old</p>\n<p>kept</p>\n";
    let text = page;
    for (const change of read.edits[0]!.changes) text = (applyChange(text, change) as { content: string }).content;
    expect(text).toBe("<script>\n  const speed = 0.25;\n  const label = `x ${speed}`;\n  run(speed);\n</script>\n\n<p>kept</p>\n");
  });

  it("refuses a change whose lines are not in the file exactly once, and forgives only line ends", () => {
    const page = "a = 1;\nb = 2;\na = 1;\nc = 3;  \n";
    expect(applyChange(page, { find: "z = 9;", replace: "" })).toMatchObject({ problem: expect.stringMatching(/is not in the file/) });
    expect(applyChange(page, { find: "a = 1;", replace: "" })).toMatchObject({ problem: expect.stringMatching(/occurs 2 times/) });
    expect(applyChange(page, { find: "b = 2;\na = 1;", replace: "b = 3;" })).toEqual({ content: "a = 1;\nb = 3;\nc = 3;  \n" });
    // Spaces at a line's end and Windows line breaks in the file do not stop a match; the file keeps its own line breaks.
    expect(applyChange(page, { find: "c = 3;", replace: "c = 4;" })).toEqual({ content: "a = 1;\nb = 2;\na = 1;\nc = 4;\n" });
    expect(applyChange("x = 1;\r\ny = 2;\r\n", { find: "x = 1;\ny = 2;", replace: "x = 5;\ny = 6;" })).toEqual({ content: "x = 5;\r\ny = 6;\r\n" });
    // A different indent is a different line.
    expect(applyChange("  a();\n", { find: "a();", replace: "b();" })).toEqual({ content: "  b();\n" });
  });

  it("takes a fence off a program and joins a continuation that overlaps or starts again", () => {
    expect(programOf("```js\nconsole.log(1);\n```")).toBe("console.log(1);");
    expect(programOf("const a = `x`;\nconsole.log(a);")).toBe("const a = `x`;\nconsole.log(a);");
    const whole = "const fs = require('fs');\nfs.writeFileSync('a.txt', 'hello world, this is a long line');\n";
    expect(stitchProgram(whole.slice(0, 50), whole.slice(50))).toBe(whole);
    expect(stitchProgram(whole.slice(0, 50), whole.slice(30))).toBe(whole);
    expect(stitchProgram(whole.slice(0, 50), whole)).toBe(whole);
  });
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

  it("answers a search of topic words with the closest commands and every command name, never with nothing", async () => {
    // No command holds all of these words. Before, the answer was "No command matches" and the model had nothing to build with.
    const closest = await searchCraft("gridcraft", "new sheet format bold currency");
    expect(closest.commands!.map((command) => command.id).slice(0, 2).sort()).toEqual(["cell.format", "file.new"]);
    expect(closest.names).toEqual(["file.new", "cell.set", "cell.format"]);
    expect(closest.note).toMatch(/No command holds every word/);
    // Words no command holds at all: the names still come back.
    const none = await searchCraft("gridcraft", "bleed pdfx");
    expect(none).toMatchObject({ total: 0, commands: [], names: ["file.new", "cell.set", "cell.format"] });
    // Punctuation in a search does not hide a word.
    expect((await searchCraft("gridcraft", "cell, set!")).commands!.map((command) => command.id)).toEqual(["cell.set"]);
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

describe("a run of several tasks", () => {
  it(
    "keeps the tested model's key until the turns of every task are over, then lets it go",
    async () => {
      const SECOND = "4a2443c0-slides";
      const run = startRun({ model: { api: "mock", baseUrl: "", modelId: "mock", settings: DEFAULT_SETTINGS }, key: "the-key", turns: 1, taskIds: [TASK, SECOND], generator: "modality3" });
      const firstDone = () => fs.existsSync(path.join(taskDir(run.id, TASK), "final.json"));
      const secondDone = () => fs.existsSync(path.join(taskDir(run.id, SECOND), "final.json"));
      // Watch the key while the first task is finished and the second is not.
      let heldBetween: string | null = null;
      const watch = setInterval(() => {
        if (firstDone() && !secondDone() && heldBetween === null) heldBetween = heldKey(run.id);
      }, 5);
      await waitFor(run.id);
      clearInterval(watch);
      expect(readRun(run.id)!.status).toBe("done");
      expect(heldBetween).toBe("the-key");
      expect(secondDone()).toBe(true);
      expect(heldKey(run.id)).toBe("");
      // The key is in no file of the run.
      const files: string[] = [];
      const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const abs = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(abs);
          else if (/\.(json|jsonl|txt|js|cjs)$/.test(entry.name)) files.push(abs);
        }
      };
      walk(path.dirname(taskDir(run.id, TASK)));
      expect(files.filter((file) => fs.readFileSync(file, "utf8").includes("the-key"))).toEqual([]);
    },
    LONG,
  );
});
