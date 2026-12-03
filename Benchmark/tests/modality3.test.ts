// Modality 3: the tested model writes programs. The sandbox on its own, then whole runs with
// the mock model and the mock judge. A page is opened in a real browser, as in runs.test.ts.
import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { parseDelivery, programOf, stitchProgram } from "@/harness/programTurns";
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
    "stops and says so when the program and its correction deliver no file, and never calls that done",
    async () => {
      const id = await start("mock-program-empty", 2);
      expect(readRun(id)!.status).toBe("stopped");
      const error = readJson<ErrorFile>(at(id, "error.json"))!;
      expect(error).toMatchObject({ source: "output", kind: "no_files", step: "turn", turn: 1 });
      // Two programs ran, and only two.
      expect(readLines<{ step: string }>(at(id, "calls.jsonl")).filter((row) => row.step === "program").length).toBe(2);
      expect(fs.existsSync(at(id, "final.json"))).toBe(false);
      expect(fs.existsSync(at(id, "score.json"))).toBe(false);
      resumeRun(id, "retry");
      await waitFor(id);
      expect(readRun(id)!.status).toBe("stopped");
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
      expect(first.told).toContain("PAGE CHECK");
      expect(first.told).toContain("A page a person opens must load and run without errors.");
      const fix = readJson<{ failed: boolean; pageProblems?: string[] }>(at(id, "turn-1/program-fix.result.json"))!;
      expect(fix.failed).toBe(false);
      expect(fix.pageProblems).toBeUndefined();
      // The page's own back-ticks and ${} arrived untouched: nothing was escaped on the way.
      expect(fs.readFileSync(at(id, "turn-1/out/index.html"), "utf8")).toContain("const label = `seed ${7}`;");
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
    expect(parseDelivery("console.log(1);")).toEqual({ files: [], program: "console.log(1);" });
    expect(parseDelivery("=== FILE: a.txt ===\nx\n=== END FILE ===").program).toBeNull();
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
