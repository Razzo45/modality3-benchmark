import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { extractCode } from "../loop.mjs";
import { runCode } from "../sandbox/run.mjs";

const require = createRequire("C:\\Modality3\\autocook-main\\package.json");
export const JSZip = require("jszip");

export const capFile = "C:\\Benchmark\\modality3-turn-cap.json";
export const keyFile = "C:\\Users\\RazvanHome\\AppData\\Local\\Cursor\\AgentStores\\cursor_agent_stores\\bc-f31e0f1e-28a7-4a87-95c8-4333d79ed366\\files\\uploads\\gemini key (2).txt";

export function fence(code) {
  return "```javascript\n" + code + "\n```";
}

export function readCap() {
  const body = JSON.parse(fs.readFileSync(capFile, "utf8"));
  const maxTurns = Number(body.maxTurns);
  if (!Number.isInteger(maxTurns) || maxTurns < 1) throw new Error("the turn cap file is not a whole number of at least 1");
  return maxTurns;
}

/** A stand-in reply. This is not a model run and does not call Carbon. */
export async function runStandIn(reply, deliverable, turn, maxTurns) {
  const code = extractCode(reply);
  if (!code) return { code: "", gaps: [], written: [], stdout: "", stderr: "" };
  const result = await runCode(code, { deliverable, inputsDir: "", turn, maxTurns });
  return { code, ...result };
}

export async function slideSize(file) {
  if (!fs.existsSync(file)) return "";
  const deck = await JSZip.loadAsync(fs.readFileSync(file));
  const xml = await deck.file("ppt/presentation.xml").async("string");
  return xml.match(/sldSz[^/]*\/>/)?.[0] || "";
}

export function proofDir(name) {
  const dir = path.join("C:\\Modality3\\tests\\out", name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
