import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fieldsOf, observedNames } from "./schema.mjs";

const root = "C:\\Modality3";
const cacheDir = path.join(root, "sandbox", "cache");
const cacheFile = path.join(cacheDir, "catalog.json");
const textFile = path.join(cacheDir, "tools-catalog.txt");

const BINS = {
  photocraft: "C:\\Modality3\\engines\\photocraft\\photocraft-cli.exe",
  vectorcraft: "C:\\Modality3\\engines\\vectorcraft\\vectorcraft-0.25.1-windows-x64-portable\\vectorcraft-cli.exe",
  filmcraft: "C:\\Modality3\\engines\\filmcraft\\filmcraft-0.21.0-windows-x64-portable\\filmcraft-cli.exe",
  anicraft: "C:\\Modality3\\engines\\anicraft\\anicraft-cli.exe",
  deckcraft: "C:\\Modality3\\engines\\deckcraft\\deckcraft-0.20.0-windows-x64-portable\\deckcraft-cli.exe",
  wordcraft: "C:\\Modality3\\engines\\wordcraft\\wordcraft-0.19.1-windows-x64-portable\\wordcraft-cli.exe",
  gridcraft: "C:\\Modality3\\engines\\gridcraft\\gridcraft-0.20.0-windows-x64-portable\\gridcraft-cli.exe",
  pdfcraft: "C:\\Modality3\\engines\\pdfcraft\\pdfcraft-0.23.2-windows-x64-portable\\pdfcraft-cli.exe",
};

function run(bin, args) {
  return spawnSync(bin, args, { encoding: "utf8", windowsHide: true, timeout: 120000, maxBuffer: 64 * 1024 * 1024 });
}

function parseJson(text) {
  const raw = String(text || "").replace(/^\uFEFF/, "");
  const start = raw.search(/[\[{]/);
  if (start < 0) return null;
  try {
    return JSON.parse(raw.slice(start));
  } catch {
    return null;
  }
}

function keep(engine, id, label, spec) {
  if (!id) return null;
  const params = String(spec || "{}");
  const fields = fieldsOf(params);
  const required = fields.filter((field) => field.defaulted && !field.when?.length).map((field) => field.names.join(" or "));
  for (const name of observedNames(engine, id)) {
    if (!required.includes(name)) required.push(name);
  }
  return {
    engine,
    id,
    params,
    required,
    optional: fields.filter((field) => field.optional && !field.defaulted).map((field) => field.names.join(" or ")),
  };
}

function fromRows(engine, rows) {
  const commands = [];
  for (const row of rows || []) {
    const id = row.id || row.name || row.command;
    const kept = keep(engine, id, row.label || row.title || "", row.params || row.parameters || "");
    if (kept) commands.push(kept);
  }
  return commands;
}

function deckLines(text) {
  const commands = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const match = line.match(/^(\S+)\s+[—-]\s+([^:]+):\s*(\{.*\})/);
    if (!match) continue;
    const kept = keep("deckcraft", match[1], match[2], match[3]);
    if (kept) commands.push(kept);
  }
  return commands;
}

function pdfSpec(schema) {
  const props = schema?.properties || {};
  const required = new Set(schema?.required || []);
  const parts = [];
  for (const [name, info] of Object.entries(props)) {
    if (!info || typeof info !== "object") continue;
    const mark = required.has(name) ? "" : "?";
    const fallback = Object.prototype.hasOwnProperty.call(info, "default") ? `=${JSON.stringify(info.default)}` : "";
    const hint = String(info.description || info.type || "").replace(/[{}]/g, " ").slice(0, 80);
    parts.push(`${name}${mark}: ${hint}${fallback}`);
  }
  return `{${parts.join(", ")}}`;
}

function pdfTools(text) {
  const body = parseJson(text);
  const tools = Array.isArray(body) ? body : body?.tools || body?.items || [];
  const commands = [];
  for (const tool of tools) {
    const id = tool.name || tool.tool || tool.id;
    const spec = pdfSpec(tool.input_schema || tool.inputSchema || tool.parameters || {});
    const kept = keep("pdfcraft", id, tool.description || tool.title || "", spec);
    if (kept) commands.push(kept);
  }
  for (const extra of [
    keep("pdfcraft", "render", "Render a page to an image", "{file: pdf, page: n, dpi: n=96, out: image}"),
    keep("pdfcraft", "text", "Extracted text", "{file: pdf, page?: n}"),
    keep("pdfcraft", "info", "Document summary", "{file: pdf}"),
  ]) {
    if (extra && !commands.some((command) => command.id === extra.id)) commands.push(extra);
  }
  return commands;
}

function loadEngine(engine) {
  const bin = BINS[engine];
  if (engine === "photocraft") return fromRows(engine, parseJson(run(bin, ["commands", "--json"]).stdout));
  if (engine === "deckcraft") return deckLines(run(bin, ["commands"]).stdout);
  if (engine === "pdfcraft") return pdfTools(run(bin, ["tools"]).stdout);
  const ran = run(bin, engine === "filmcraft" ? ["commands", "--json"] : engine === "wordcraft" || engine === "gridcraft" ? ["commands", "--json"] : ["commands"]);
  const body = parseJson(ran.stdout);
  return fromRows(engine, Array.isArray(body) ? body : body?.commands || []);
}

export function catalog() {
  if (fs.existsSync(cacheFile)) return JSON.parse(fs.readFileSync(cacheFile, "utf8"));
  const commands = [];
  for (const engine of Object.keys(BINS)) commands.push(...loadEngine(engine));
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(cacheFile, JSON.stringify(commands));
  const lines = commands.map((command) => {
    const spec = command.params.length > 360 ? `${command.params.slice(0, 360)}…` : command.params;
    return `${command.engine} ${command.id} | ${command.required.join(", ") || "-"} | ${command.optional.join(", ") || "-"} | ${spec}`;
  });
  fs.writeFileSync(textFile, `${lines.join("\n")}\n`);
  return commands;
}

export function catalogText() {
  catalog();
  return fs.readFileSync(textFile, "utf8");
}

export function findCommand(engine, id) {
  return catalog().find((command) => command.engine === engine && command.id === id) || null;
}
