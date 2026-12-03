import { createRequire } from "node:module";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCode, toolCatalog } from "./sandbox/run.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const taskDir = process.argv[2] || "C:\\Users\\RazvanHome\\Desktop\\GDP-case-study-pack\\ee4947c6-image";
const outDir = process.argv[3] || path.join(root, "out");
const modelId = process.argv[4] || "gemini-4-carbon";
const turnsDir = path.join(outDir, "turns");
const benchRoot = "C:\\Benchmark";
const inputsDir = path.join(taskDir, "inputs");

function readStoredKey(file, pattern) {
  const text = fs.readFileSync(file, "utf8");
  const lines = text.split(/\r?\n/).map((row) => row.trim()).filter(Boolean);
  const labeled = pattern ? lines.find((row) => pattern.test(row)) : null;
  const line = labeled || lines[0] || "";
  if (!line) return "";
  if (labeled) return line.replace(pattern, "").trim().replace(/^["']|["']$/g, "");
  const value = line.includes("=") ? line.split("=").slice(1).join("=") : line;
  return value.trim().replace(/^["']|["']$/g, "");
}

const key = readStoredKey(path.join(benchRoot, ".env.local"), /^\s*OPENROUTER_API_KEY\s*=\s*/);
const geminiKey = readStoredKey("C:\\Users\\RazvanHome\\AppData\\Local\\Cursor\\AgentStores\\cursor_agent_stores\\bc-f31e0f1e-28a7-4a87-95c8-4333d79ed366\\files\\uploads\\gemini key.txt", /^(?:export\s+)?[A-Za-z0-9_]+\s*=\s*/);
const carbonModel = String(modelId).endsWith("gemini-4-carbon") ? "gemini-4-carbon" : modelId;
function redact(text) {
  let value = String(text ?? "");
  if (key) value = value.split(key).join("[redacted]");
  if (geminiKey) value = value.split(geminiKey).join("[redacted]");
  return value;
}
process.on("unhandledRejection", (error) => {
  const message = redact(error instanceof Error ? error.message : String(error));
  if (message.includes("KEY_REJECTED")) {
    process.stderr.write("A Carbon key is needed.\n");
    process.exit(3);
  }
  process.stderr.write(`${message}\n`);
  process.exit(1);
});

function docxText(file) {
  const require = createRequire(path.join(benchRoot, "package.json"));
  const JSZip = require("jszip");
  return JSZip.loadAsync(fs.readFileSync(file)).then(async (zip) => {
    const xml = await zip.file("word/document.xml").async("string");
    return xml
      .replace(/<w:p[^>]*>/g, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  });
}

function pdfText(file) {
  const raw = fs.readFileSync(file).toString("latin1");
  const bits = [];
  for (const match of raw.matchAll(/\((?:\\\)|\\.|[^\\)]){3,}\)/g)) {
    const text = match[0]
      .slice(1, -1)
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "")
      .replace(/\\t/g, " ")
      .replace(/\\\(/g, "(")
      .replace(/\\\)/g, ")")
      .replace(/\\\\/g, "\\");
    if (/[A-Za-z]{4,}/.test(text)) bits.push(text);
  }
  return bits.join(" ").replace(/[ \t]{2,}/g, " ").trim();
}

function listFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const found = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) walk(abs);
      else found.push(abs);
    }
  };
  walk(dir);
  return found.sort();
}

async function filePart(file, label) {
  const require = createRequire(path.join(benchRoot, "package.json"));
  const sharp = require("sharp");
  const name = path.basename(file);
  if (/\.(png|jpe?g|webp|gif)$/i.test(name)) {
    const meta = await sharp(file).metadata();
    let payload = fs.readFileSync(file);
    let mime = name.toLowerCase().endsWith("png") ? "image/png" : name.toLowerCase().endsWith("webp") ? "image/webp" : name.toLowerCase().endsWith("gif") ? "image/gif" : "image/jpeg";
    let sent = "original";
    if (payload.length > 4_500_000) {
      payload = await sharp(file).jpeg({ quality: 85 }).toBuffer();
      mime = "image/jpeg";
      sent = "jpeg";
    }
    return {
      record: { name, label, bytes: fs.statSync(file).size, sentBytes: payload.length, width: meta.width, height: meta.height, shown: true, sent },
      parts: [
        { type: "text", text: `${label}: ${name}` },
        { type: "image_url", image_url: { url: `data:${mime};base64,${payload.toString("base64")}` } },
      ],
    };
  }
  return { record: { name, label, bytes: fs.statSync(file).size, shown: false, sent: "not shown" }, parts: [] };
}

async function inputParts() {
  const sections = [];
  const parts = [];
  const records = [];
  for (const name of fs.readdirSync(inputsDir).filter((entry) => fs.statSync(path.join(inputsDir, entry)).isFile())) {
    const file = path.join(inputsDir, name);
    if (/\.docx$/i.test(name)) {
      const text = await docxText(file);
      sections.push("", `File: ${name}`, text);
      records.push({ name, shown: true, sent: "text" });
      continue;
    }
    if (/\.pdf$/i.test(name)) {
      const text = pdfText(file);
      sections.push("", `File: ${name}`, text);
      records.push({ name, shown: Boolean(text), sent: text ? "text" : "not shown" });
      continue;
    }
    if (/\.(png|jpe?g|webp|gif)$/i.test(name)) {
      const part = await filePart(file, "File");
      records.push(part.record);
      parts.push(...part.parts);
    }
  }
  return { text: sections.join("\n"), parts, records };
}

async function outputParts(files) {
  const parts = [];
  const records = [];
  for (const file of files.filter((entry) => /\.(png|jpe?g|webp|gif)$/i.test(entry))) {
    const part = await filePart(file, "Built file");
    records.push(part.record);
    parts.push(...part.parts);
  }
  return { parts, records };
}

function onlyJson(body) {
  try {
    JSON.parse(body);
    return true;
  } catch {
    return false;
  }
}

export function extractCode(text) {
  const fence = String(text ?? "").match(/```(?:javascript|js|node)(?![A-Za-z0-9_+-])\s*([\s\S]*?)```/i);
  const body = fence ? fence[1].trim() : "";
  if (!body || onlyJson(body)) return "";
  return body;
}

export function extractJson(text) {
  const source = String(text ?? "").trim();
  const fence = source.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fence ? fence[1].trim() : source;
  try {
    return JSON.parse(body);
  } catch {
    const start = body.indexOf("{");
    const end = body.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(body.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

let replyLimit = 0;

/** Autocook's deliverable call uses LOW so the answer tokens remain for the program. */
export const THINKING_LEVEL = "LOW";

export function replyGenerationConfig(maxOutputTokens) {
  return {
    maxOutputTokens,
    thinkingConfig: { thinkingLevel: THINKING_LEVEL },
  };
}

function geminiParts(content) {
  return content.map((part) => {
    if (part?.type === "text") return part.text ? { text: part.text } : null;
    const url = part?.image_url?.url;
    const match = typeof url === "string" ? url.match(/^data:([^;]+);base64,(.+)$/) : null;
    if (!match) return null;
    return { inlineData: { mimeType: match[1], data: match[2] } };
  }).filter(Boolean);
}

async function loadReplyLimit() {
  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${carbonModel}`, {
    headers: { "x-goog-api-key": geminiKey },
  });
  const raw = await response.text();
  if (response.status === 401 || response.status === 403) throw new Error(`KEY_REJECTED HTTP ${response.status} ${redact(raw).slice(0, 300)}`);
  if (!response.ok) throw new Error(`model lookup failed: HTTP ${response.status} ${redact(raw).slice(0, 300)}`);
  const body = JSON.parse(raw);
  const limit = body.outputTokenLimit;
  if (!Number.isInteger(limit) || limit < 1) throw new Error(`Gemini lists ${carbonModel} with no maximum reply length.`);
  replyLimit = limit;
}

function postJson(url, headers, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json", "Content-Length": body.length },
      timeout: 20 * 60_000,
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("timeout", () => req.destroy(new Error("model call timed out")));
    req.on("error", reject);
    req.end(body);
  });
}

async function callModel(content, system) {
  const generationConfig = replyGenerationConfig(replyLimit);
  const payload = {
    contents: [{ role: "user", parts: geminiParts(content) }],
    generationConfig,
  };
  if (system) payload.systemInstruction = { parts: [{ text: system }] };
  const response = await postJson(
    `https://generativelanguage.googleapis.com/v1beta/models/${carbonModel}:generateContent`,
    { "x-goog-api-key": geminiKey },
    payload,
  );
  const raw = response.text;
  if (response.status === 401 || response.status === 403) throw new Error(`KEY_REJECTED HTTP ${response.status} ${redact(raw).slice(0, 300)}`);
  if (response.status < 200 || response.status >= 300) throw new Error(`model call failed: HTTP ${response.status} ${redact(raw).slice(0, 500)}`);
  const body = JSON.parse(raw);
  const candidate = body.candidates?.[0] ?? {};
  const parts = candidate.content?.parts ?? [];
  const reply = parts.filter((part) => !part.thought && typeof part.text === "string").map((part) => part.text).join("");
  const usage = body.usageMetadata ?? {};
  return {
    reply,
    cost: null,
    promptTokens: usage.promptTokenCount ?? null,
    completionTokens: usage.candidatesTokenCount ?? null,
    thinkingTokens: usage.thoughtsTokenCount ?? 0,
    finishReason: candidate.finishReason ?? null,
  };
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirect && !geminiKey) {
  process.stderr.write("A Carbon key is needed.\n");
  process.exit(3);
}

function readTurnCap() {
  const fromPanel = Number(process.env.MODALITY3_MAX_TURNS);
  if (Number.isInteger(fromPanel) && fromPanel >= 1) return fromPanel;
  const file = path.join(benchRoot, "modality3-turn-cap.json");
  const fallback = 3;
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, `${JSON.stringify({ maxTurns: fallback }, null, 2)}\n`);
    return fallback;
  }
  try {
    const body = JSON.parse(fs.readFileSync(file, "utf8"));
    const max = Number(body.maxTurns);
    if (Number.isInteger(max) && max >= 1) return max;
  } catch {
    /* the panel value is replaced below */
  }
  fs.writeFileSync(file, `${JSON.stringify({ maxTurns: fallback }, null, 2)}\n`);
  return fallback;
}

if (isDirect) {
const maxTurns = readTurnCap();
await loadReplyLimit();
process.stdout.write(`Reply length: ${replyLimit} tokens, the maximum Gemini lists for ${carbonModel}. Thinking level is ${THINKING_LEVEL}, so the reply can be the program. Thinking tokens and output tokens are counted.\n`);

const tools = `${fs.readFileSync(path.join(root, "tools.txt"), "utf8").trimEnd()}\n${toolCatalog().trimEnd()}`;
const taskBody = fs.readFileSync(path.join(taskDir, "task-body.md"), "utf8").trim();
const inputs = await inputParts();
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const calls = [];

async function ask(dir, name, content, system) {
  fs.mkdirSync(dir, { recursive: true });
  const text = content.filter((part) => part.type === "text").map((part) => part.text).join("\n\n");
  fs.writeFileSync(path.join(dir, `${name}-request.txt`), `${text}\n`);
  if (system) fs.writeFileSync(path.join(dir, `${name}-system.txt`), `${system}\n`);
  process.stdout.write(`${name}: calling the model.\n`);
  const result = await callModel(content, system);
  fs.writeFileSync(path.join(dir, `${name}-reply.txt`), result.reply);
  calls.push({
    name,
    dir: path.relative(outDir, dir),
    cost: result.cost,
    promptTokens: result.promptTokens,
    completionTokens: result.completionTokens,
    thinkingTokens: result.thinkingTokens,
    finishReason: result.finishReason,
  });
  process.stdout.write(`${name}: thinking ${result.thinkingTokens}, output ${result.completionTokens ?? "?"}, finish ${result.finishReason}.\n`);
  return result;
}

const taskText = ["Task", taskBody, "", "Input files", inputs.text].join("\n");
const criteriaSystem = [
  "Read the task message and the attached files.",
  "Before you start the work, write the checks you will hold your finished work to. Each check is one concrete thing that can be seen or measured in the files you will deliver.",
  "Reply with JSON only:",
  "{\"criteria\":[{\"id\":\"c1\",\"check\":\"<one check>\"}]}",
  "Do not do the task in this step.",
  "The checks are fixed once you send them.",
].join("\n");
const listSystem = [
  "Read the task message and the attached files.",
  "Reply with JSON only:",
  "{\"deliverables\":[{\"filename\":\"string\",\"note\":\"what this file is\"}]}",
  "One object per file you will produce. This answer is how many files, and their names.",
  "Do not generate the files in this step. Do not rewrite the task message.",
].join("\n");
const buildSystem = [
  "Write one Node program for one deliverable.",
  "Reply with one javascript fence and nothing else.",
  "The fence is this file only. Do not write any other deliverable in this reply.",
].join("\n");
const reviseSystem = [
  "The deliverable already exists.",
  "Reply with one javascript fence and nothing else.",
  "The fence changes this file only. Do not write any other deliverable in this reply.",
  "Do not restate the task.",
].join("\n");

function userContent(text, extraParts = []) {
  return [{ type: "text", text: `${text}\n\n${taskText}` }, ...inputs.parts, ...extraParts];
}

function namedDeliverables(parsed) {
  if (!parsed || !Array.isArray(parsed.deliverables)) return [];
  return parsed.deliverables.map((item, index) => ({
    id: String(item?.id ?? "").trim() || `file-${index + 1}`,
    filename: String(item?.filename ?? item?.name ?? "").trim(),
    note: String(item?.note ?? "").trim(),
  })).filter((item) => item.filename);
}

let countedTurns = 0;

async function untilShape(dir, name, content, system, ready) {
  let misses = 0;
  while (misses < 2) {
    const result = await ask(dir, name, content, system);
    const spent = result.thinkingTokens ?? 0;
    const parsed = extractJson(result.reply);
    if (ready(parsed, result.reply)) return { result, parsed, spent };
    fs.writeFileSync(path.join(dir, `${name}-unread.txt`), result.reply || "");
    process.stdout.write(`Not a turn: thinking ${spent}, output ${result.completionTokens ?? "?"}, no plan.\n`);
    misses += 1;
  }
  return null;
}

const criteriaDir = path.join(outDir, "criteria");
const criteriaReply = await untilShape(
  criteriaDir,
  "criteria",
  userContent("Read the task and the attached files."),
  criteriaSystem,
  (parsed) => Boolean(parsed && Array.isArray(parsed.criteria) && parsed.criteria.length),
);
const criteria = criteriaReply
  ? criteriaReply.parsed.criteria.map((row, index) => `${row.id || `c${index + 1}`}. ${String(row.check ?? "").trim()}`).filter((line) => !line.endsWith(". ")).join("\n")
  : "";
fs.writeFileSync(path.join(outDir, "criteria.txt"), `${criteria}\n`);

const listDir = path.join(outDir, "plan");
const listed = criteria
  ? await untilShape(listDir, "names", userContent("Name the deliverable files."), listSystem, (parsed) => namedDeliverables(parsed).length > 0)
  : null;
const planned = listed ? namedDeliverables(listed.parsed) : [];
fs.writeFileSync(path.join(listDir, "plan.json"), `${JSON.stringify({ deliverables: planned }, null, 2)}\n`);

const turns = [];
const filesDone = [];
let gapsNamed = false;
let generatorSpend = 0;
const deliverableDir = path.join(outDir, "deliverable");
fs.mkdirSync(deliverableDir, { recursive: true });

for (let index = 0; index < planned.length; index += 1) {
  const item = planned[index];
  const fileDir = path.join(outDir, "files", String(index + 1));
  let latest = "";
  let latestCode = "";
  let latestGaps = [];
  for (let turn = 1; turn <= maxTurns; turn += 1) {
    const turnDir = path.join(fileDir, `turn-${turn}`);
    const picture = latest && fs.existsSync(latest) && fs.statSync(latest).isFile() ? [latest] : [];
    const shown = picture.length ? await outputParts(picture.filter((file) => /\.(png|jpe?g|webp|gif)$/i.test(file))) : { parts: [], records: [] };
    const text = turn === 1
      ? [
        `Deliverable ${index + 1} of ${planned.length}: ${item.filename}`,
        item.note,
        "",
        "Tools",
        tools,
        "",
        "Return one program for this file only.",
      ].join("\n")
      : [
        "Locked acceptance criteria. Do not change them.",
        criteria,
        "",
        `Deliverable: ${item.filename}`,
        latestGaps.length ? `Left out of the last build:\n${latestGaps.join("\n")}` : "Nothing was left out of the last build.",
        "",
        "A picture of the built file is attached when the file is a picture. current() is the previous file. Return one program for this file only.",
        latestCode ? `Previous program:\n${latestCode}` : "",
      ].join("\n");
    const got = await untilShape(
      turnDir,
      turn === 1 ? "build" : "manipulate",
      userContent(text, shown.parts),
      turn === 1 ? buildSystem : reviseSystem,
      (_parsed, reply) => Boolean(extractCode(reply)),
    );
    if (!got) break;
    const code = extractCode(got.result.reply);
    fs.writeFileSync(path.join(turnDir, "program.cjs"), `${code}\n`);
    const deliverable = path.resolve(turnDir, item.filename);
    if (deliverable !== path.resolve(turnDir) && !deliverable.startsWith(`${path.resolve(turnDir)}${path.sep}`)) {
      const built = { gaps: [`${item.filename} is outside this turn.`], written: [], generatorCostUsd: 0 };
      fs.writeFileSync(path.join(turnDir, "gaps.txt"), `${built.gaps.join("\n")}\n`);
      latestGaps = built.gaps;
      continue;
    }
    let built;
    try {
      built = await runCode(code, { deliverable, inputsDir, current: latest && fs.existsSync(latest) ? latest : "", turn, maxTurns });
    } catch (error) {
      built = { gaps: [error instanceof Error ? error.message : String(error)], written: [], generatorCostUsd: 0 };
    }
    generatorSpend += built.generatorCostUsd;
    fs.writeFileSync(path.join(turnDir, "gaps.txt"), `${built.gaps.join("\n")}\n`);
    if (turn > 1 && latestGaps.length) {
      const request = fs.readFileSync(path.join(turnDir, "manipulate-request.txt"), "utf8");
      gapsNamed = gapsNamed || latestGaps.every((gap) => request.includes(gap));
    }
    const record = {
      deliverable: item.filename,
      turn,
      files: built.written.map((file) => path.basename(file)),
      gaps: built.gaps,
      filesShown: shown.records,
      finishReason: got.result.finishReason,
      thinkingTokens: got.spent,
      generatorCostUsd: built.generatorCostUsd,
    };
    turns.push(record);
    countedTurns += 1;
    fs.writeFileSync(path.join(turnDir, "turn.json"), `${JSON.stringify(record, null, 2)}\n`);
    latest = built.written[0] || "";
    latestCode = code;
    latestGaps = built.gaps;
    if (latest) {
      const dest = path.resolve(deliverableDir, item.filename);
      if (dest.startsWith(`${path.resolve(deliverableDir)}${path.sep}`)) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(latest, dest);
      }
    }
    process.stdout.write(`${item.filename} turn ${turn}: ${built.written.length} file(s), ${built.gaps.length} gap(s).\n`);
  }
  if (latest) filesDone.push({ filename: item.filename, dir: latest });
}

const modelSpend = calls.reduce((sum, call) => sum + (typeof call.cost === "number" ? call.cost : 0), 0);
const promptTokens = calls.reduce((sum, call) => sum + (call.promptTokens ?? 0), 0);
const outputTokens = calls.reduce((sum, call) => sum + (call.completionTokens ?? 0), 0);
const thinkingTokens = calls.reduce((sum, call) => sum + (call.thinkingTokens ?? 0), 0);
const summary = {
  model: carbonModel,
  criteriaWrittenBeforeBuild: Boolean(criteria),
  callOrder: [
    "criteria: system, task body, inputs",
    "names: system, task body, inputs; how many deliverables and their names",
    "for each name: one program, run on this machine, then more programs up to the turn cap set on the benchmark panel; later turns show that file and the locked criteria",
  ],
  deliverableCount: planned.length,
  turns: turns.length,
  gapsNamed,
  promptTokens,
  outputTokens,
  thinkingTokens,
  modelCostUsd: Math.round(modelSpend * 1e6) / 1e6,
  generatorCostUsd: Math.round(generatorSpend * 1e6) / 1e6,
  totalCostUsd: Math.round((modelSpend + generatorSpend) * 1e6) / 1e6,
  deliverable: deliverableDir,
  filesDone,
  files: listFiles(deliverableDir).map((file) => path.relative(deliverableDir, file)),
  turnsDetail: turns,
  calls,
};
fs.writeFileSync(path.join(outDir, "loop.json"), `${JSON.stringify(summary, null, 2)}\n`);
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}
