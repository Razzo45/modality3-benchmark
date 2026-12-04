/**
 * The eight Craft programs, as a model's program reaches them.
 *
 * Ported from C:\Modality3\sandbox\engines.mjs and catalog.mjs. What is the same: how each
 * program is driven. A Craft CLI keeps no document between two runs, so a session keeps the
 * list of commands it was given and every call runs the whole list again. What changed:
 *   - the programs' paths come from scripts/check-craft-clis.mjs (BENCH_CRAFT_DIR moves them);
 *   - a call does not block the app while the program runs;
 *   - a program's own working folder is the current directory of every Craft run;
 *   - commands are looked up by a search, with each one's full parameter text.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { cacheDir } from "@/config";
import { CRAFT_CLIS } from "../../scripts/check-craft-clis.mjs";

export type CraftEngine = "photocraft" | "vectorcraft" | "filmcraft" | "anicraft" | "deckcraft" | "wordcraft" | "gridcraft" | "pdfcraft";

const ENGINES_HOME = "C:\\Modality3\\engines";
const CALL_TIMEOUT_MS = 10 * 60_000;

/** Where a Craft program is. BENCH_CRAFT_DIR names the folder that stands in for C:\Modality3\engines. */
export function craftBin(engine: string): string | null {
  const cli = CRAFT_CLIS.find((item) => item.id === engine);
  if (!cli) return null;
  const moved = process.env.BENCH_CRAFT_DIR?.trim();
  if (!moved || !cli.bin.startsWith(ENGINES_HOME)) return cli.bin;
  return path.join(moved, ...cli.bin.slice(ENGINES_HOME.length).split("\\").filter(Boolean));
}

const LABELS: Record<string, string> = Object.fromEntries(CRAFT_CLIS.map((cli) => [cli.id, cli.name]));
export const CRAFT_ENGINES = CRAFT_CLIS.map((cli) => cli.id);

interface Ran {
  status: number | null;
  stdout: string;
  stderr: string;
}

function run(bin: string, args: string[], cwd: string | undefined, signal?: AbortSignal): Promise<Ran> {
  return new Promise((resolve) => {
    execFile(bin, args, { encoding: "utf8", windowsHide: true, timeout: CALL_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, cwd, signal }, (error, stdout, stderr) => {
      const failed = error as (Error & { code?: number | string }) | null;
      const status = !failed ? 0 : typeof failed.code === "number" ? failed.code : 1;
      resolve({ status, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") || (failed && typeof failed.code !== "number" ? failed.message : "") });
    });
  });
}

/* ---- the commands each program has ---- */

export interface CraftCommand {
  engine: string;
  id: string;
  /** The program's own text for the command's parameters, whole. */
  params: string;
}

function parseJson(text: string): unknown {
  const raw = String(text || "").replace(/^\uFEFF/, "");
  const start = raw.search(/[\[{]/);
  if (start < 0) return null;
  try {
    return JSON.parse(raw.slice(start));
  } catch {
    return null;
  }
}

type Row = Record<string, unknown>;

function fromRows(engine: string, rows: unknown): CraftCommand[] {
  const commands: CraftCommand[] = [];
  for (const row of (Array.isArray(rows) ? rows : []) as Row[]) {
    const id = row.id || row.name || row.command;
    if (!id) continue;
    const spec = row.params || row.parameters || "{}";
    commands.push({ engine, id: String(id), params: typeof spec === "string" ? spec : JSON.stringify(spec) });
  }
  return commands;
}

function deckLines(text: string): CraftCommand[] {
  const commands: CraftCommand[] = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const match = line.match(/^(\S+)\s+[—-]\s+([^:]+):\s*(\{.*\})/);
    if (match) commands.push({ engine: "deckcraft", id: match[1]!, params: match[3]! });
  }
  return commands;
}

function pdfSpec(schema: Row): string {
  const props = (schema?.properties || {}) as Record<string, Row>;
  const required = new Set((schema?.required as string[]) || []);
  const parts: string[] = [];
  for (const [name, info] of Object.entries(props)) {
    if (!info || typeof info !== "object") continue;
    const mark = required.has(name) ? "" : "?";
    const fallback = Object.prototype.hasOwnProperty.call(info, "default") ? `=${JSON.stringify(info.default)}` : "";
    const hint = String(info.description || info.type || "").replace(/[{}]/g, " ");
    parts.push(`${name}${mark}: ${hint}${fallback}`);
  }
  return `{${parts.join(", ")}}`;
}

function pdfTools(text: string): CraftCommand[] {
  const body = parseJson(text) as Row | Row[] | null;
  const tools = (Array.isArray(body) ? body : (body?.tools as Row[]) || (body?.items as Row[]) || []) as Row[];
  const commands: CraftCommand[] = [];
  for (const tool of tools) {
    const id = tool.name || tool.tool || tool.id;
    if (!id) continue;
    commands.push({ engine: "pdfcraft", id: String(id), params: pdfSpec((tool.input_schema || tool.inputSchema || tool.parameters || {}) as Row) });
  }
  for (const extra of [
    { engine: "pdfcraft", id: "render", params: "{file: pdf, page: n, dpi: n=96, out: image}" },
    { engine: "pdfcraft", id: "text", params: "{file: pdf, page?: n}" },
    { engine: "pdfcraft", id: "info", params: "{file: pdf}" },
  ]) {
    if (!commands.some((command) => command.id === extra.id)) commands.push(extra);
  }
  return commands;
}

async function loadEngine(engine: string): Promise<CraftCommand[]> {
  const bin = craftBin(engine);
  if (!bin || !fs.existsSync(bin)) throw new Error(`${LABELS[engine] || engine} is not on this machine (looked at ${bin ?? "no path"}).`);
  const json = engine === "photocraft" || engine === "filmcraft" || engine === "wordcraft" || engine === "gridcraft";
  const ran = await run(bin, engine === "pdfcraft" ? ["tools"] : json ? ["commands", "--json"] : ["commands"], undefined);
  let commands: CraftCommand[];
  if (engine === "deckcraft") commands = deckLines(ran.stdout);
  else if (engine === "pdfcraft") commands = pdfTools(ran.stdout);
  else {
    const body = parseJson(ran.stdout) as Row | Row[] | null;
    commands = fromRows(engine, Array.isArray(body) ? body : body?.commands);
  }
  // A program that lists nothing is reported with what it printed, so the cause can be read.
  if (!commands.length) throw new Error(`${LABELS[engine] || engine} listed no commands (exit ${ran.status}). It printed: ${(ran.stderr || ran.stdout).replace(/\s+/g, " ").trim().slice(0, 400) || "nothing"}`);
  return commands;
}

const loaded = new Map<string, Promise<CraftCommand[]>>();

/** Every command of one program, read from the program itself and kept in the cache folder. */
export function craftCatalog(engine: string): Promise<CraftCommand[]> {
  if (!CRAFT_ENGINES.includes(engine)) return Promise.reject(new Error(`"${engine}" is not a Craft program. The programs: ${CRAFT_ENGINES.join(", ")}.`));
  const known = loaded.get(engine);
  if (known) return known;
  const work = (async () => {
    const file = path.join(cacheDir(), "craft-catalog", `${engine}.json`);
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, "utf8")) as CraftCommand[];
    const commands = await loadEngine(engine);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(commands));
    return commands;
  })();
  loaded.set(engine, work);
  work.catch(() => loaded.delete(engine));
  return work;
}

/** The most commands returned with their parameter text. A wider search returns names only. */
export const SEARCH_FULL = 40;

/** The most commands returned in full when no command holds every word of the search. */
export const SEARCH_CLOSEST = 12;

/**
 * Commands of one program that match a search.
 *
 * A command whose name or parameter text holds every word matches; up to 40 come back with their
 * whole parameter text. When no command holds every word, the search does not come back empty:
 * the commands that hold the most of the words come back, those with a word in their name first,
 * together with every command name of the program, so the asker can see what there is. A search
 * of several topic words ("new page bleed cmyk") is how a model asks before it knows the names,
 * and an empty answer to it leaves the model nothing to build with (run 20261204-100546-3oqe).
 * No search: every command name.
 */
export async function searchCraft(engine: string, search: string): Promise<{ total: number; names?: string[]; commands?: { id: string; params: string }[]; note?: string }> {
  const all = await craftCatalog(engine);
  const words = [...new Set(String(search || "").toLowerCase().split(/[^a-z0-9.]+/).filter(Boolean))];
  const names = all.map((command) => command.id);
  if (!words.length) return { total: all.length, names, note: "Names only. Search with one or more words to get parameter text." };
  const byName = all.filter((command) => words.every((word) => command.id.toLowerCase().includes(word)));
  const found = byName.length ? byName : all.filter((command) => words.every((word) => `${command.id} ${command.params}`.toLowerCase().includes(word)));
  if (found.length > SEARCH_FULL) return { total: found.length, names: found.map((command) => command.id), note: `More than ${SEARCH_FULL} matches, so names only. Narrow the search to get parameter text.` };
  // A match on every word that is a match by name, or by a short text, is the answer.
  if (byName.length) return { total: found.length, commands: found.map((command) => ({ id: command.id, params: command.params })) };
  // Otherwise rank every command by the words it holds: a word in the name counts for more than one in the long parameter text.
  const scored = all
    .map((command, index) => {
      const id = command.id.toLowerCase();
      const text = command.params.toLowerCase();
      let inName = 0;
      let inText = 0;
      for (const word of words) {
        if (id.includes(word)) inName += 1;
        else if (text.includes(word)) inText += 1;
      }
      return { command, index, inName, held: inName + inText };
    })
    .filter((row) => row.held > 0)
    .sort((a, b) => b.inName - a.inName || b.held - a.held || a.index - b.index);
  if (!scored.length) return { total: 0, commands: [], names, note: `No ${LABELS[engine] || engine} command holds any of these words. Every command name of the program follows.` };
  const give = (rows: CraftCommand[]) => rows.map((command) => ({ id: command.id, params: command.params }));
  if (found.length) {
    // Every word was found, but only in long parameter texts, which is often by chance. Those commands are given,
    // and the commands with a word in their name are given beside them.
    const beside = scored.filter((row) => row.inName > 0 && !found.includes(row.command)).slice(0, Math.max(0, SEARCH_CLOSEST - found.length));
    return {
      total: found.length + beside.length,
      commands: give([...found, ...beside.map((row) => row.command)]),
      names,
      note: `${found.length} command(s) hold every word, in their parameter text.${beside.length ? ` After them come ${beside.length} with a word in their name.` : ""} Every command name of the program follows.`,
    };
  }
  const best = scored.slice(0, SEARCH_CLOSEST);
  return { total: scored.length, commands: give(best.map((row) => row.command)), names, note: `No command holds every word. The ${best.length} that hold the most are given, best first. Every command name of the program follows.` };
}

/* ---- running commands ---- */

interface Step {
  command: string;
  params: Record<string, unknown>;
}

export interface CraftSession {
  engine: string;
  /** The file the program writes, for the programs that write one file per run. */
  out: string;
  commands: Step[];
}

export interface CraftContext {
  workDir: string;
  inputsDir: string;
  /** Folders a path in a command may point into, beside the two above. */
  readRoots: string[];
  signal?: AbortSignal;
}

export interface CraftAnswer {
  result: unknown;
  warnings: string[];
}

function jsonLines(stdout: string): Row[] {
  const rows: Row[] = [];
  for (const line of String(stdout || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      rows.push(JSON.parse(trimmed) as Row);
    } catch {
      /* a progress line is not a result */
    }
  }
  return rows;
}

function warningsOf(rows: Row[]): string[] {
  const lines: string[] = [];
  for (const row of rows) {
    const warnings = (row?.result as Row | undefined)?.warnings || row?.warnings;
    if (Array.isArray(warnings)) lines.push(...warnings.map((item) => String(item)));
  }
  return lines;
}

function refuse(engine: string, detail: string): never {
  const text = String(detail || "").replace(/\s+/g, " ").trim();
  throw new Error(`${LABELS[engine] || engine} did not run the command. ${text.slice(0, 2000) || "It printed nothing."}`);
}

function inside(file: string, root: string): boolean {
  const resolved = path.resolve(file);
  const base = path.resolve(root);
  const [a, b] = process.platform === "win32" ? [resolved.toLowerCase(), base.toLowerCase()] : [resolved, base];
  return a === b || a.startsWith(`${b}${path.sep}`);
}

function strayPath(ctx: CraftContext, params: unknown): string {
  const roots = [ctx.workDir, ctx.inputsDir, ...ctx.readRoots].filter(Boolean);
  let found = "";
  const walk = (value: unknown) => {
    if (found) return;
    if (typeof value === "string" && path.isAbsolute(value) && !roots.some((root) => inside(value, root))) found = value;
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") Object.values(value).forEach(walk);
  };
  walk(params);
  return found;
}

async function replay(session: CraftSession, ctx: CraftContext): Promise<CraftAnswer> {
  const { engine, commands, out } = session;
  const bin = craftBin(engine)!;
  const go = (args: string[]) => run(bin, args, ctx.workDir, ctx.signal);
  const scratch = path.join(ctx.workDir, ".tmp");
  fs.mkdirSync(scratch, { recursive: true });
  const last = (rows: Row[]) => rows.at(-1)?.result ?? null;

  if (engine === "photocraft") {
    const created = commands.find((item) => item.command === "file.new")!;
    const args = ["run", "--no-gpu", "--metadata", "none", "--new", JSON.stringify(created.params)];
    for (const item of commands) if (item.command !== "file.new") args.push("--cmd", item.command, "--params", JSON.stringify(item.params));
    args.push("--out", out);
    const ran = await go(args);
    if (ran.status !== 0 || !fs.existsSync(out)) refuse(engine, ran.stderr || ran.stdout);
    const rows = jsonLines(ran.stdout);
    return { result: last(rows), warnings: warningsOf(rows) };
  }
  if (engine === "vectorcraft") {
    const args = ["run"];
    for (const item of commands) args.push("--cmd", item.command, "--params", JSON.stringify(item.params));
    const ran = await go(args);
    if (ran.status !== 0) refuse(engine, ran.stderr || ran.stdout);
    const rows = jsonLines(ran.stdout);
    return { result: last(rows), warnings: warningsOf(rows) };
  }
  if (engine === "deckcraft") {
    const file = path.join(scratch, "deck-cmds.txt");
    fs.writeFileSync(file, `${commands.map((item) => `${item.command}=${JSON.stringify(item.params)}`).join("\n")}\n`);
    const ran = await go(["run", "--cmd-file", file, "--save", out]);
    if (ran.status !== 0 || !fs.existsSync(out)) refuse(engine, ran.stderr || ran.stdout);
    const rows = jsonLines(ran.stdout);
    return { result: last(rows), warnings: warningsOf(rows) };
  }
  if (engine === "wordcraft" || engine === "gridcraft") {
    const args = ["run"];
    for (const item of commands) args.push("--cmd", `${item.command}=${JSON.stringify(item.params)}`);
    args.push(engine === "wordcraft" ? "--save" : "--out", out);
    const ran = await go(args);
    if (ran.status !== 0 || !fs.existsSync(out)) refuse(engine, ran.stderr || ran.stdout);
    return { result: null, warnings: [] };
  }
  if (engine === "anicraft") {
    const stage = commands.find((item) => item.command === "doc.set_stage")!;
    const doc = path.join(scratch, "document.anicraft");
    const created = await go(["new", "--width", String(stage.params.width), "--height", String(stage.params.height), "--fps", String(stage.params.fps), "--out", doc]);
    if (created.status !== 0) refuse(engine, created.stderr || created.stdout);
    let result: unknown = null;
    const warnings: string[] = [];
    for (const item of commands) {
      const ran = await go(["exec", "--save", doc, "--in-place", doc, item.command, JSON.stringify(item.params)]);
      if (ran.status !== 0) refuse(engine, ran.stderr || ran.stdout);
      const rows = jsonLines(ran.stdout);
      result = last(rows);
      warnings.push(...warningsOf(rows));
    }
    return { result, warnings };
  }
  if (engine === "filmcraft") {
    const isSetup = (item: Step) => item.command === "file.newSequence" || item.command === "file.import";
    const project = path.join(scratch, "film.fcproj");
    const script = path.join(scratch, "film.jsonl");
    fs.writeFileSync(script, commands.filter(isSetup).map((item) => JSON.stringify({ id: item.command, params: item.params })).join("\n"));
    fs.rmSync(project, { force: true });
    const opened = await go(["run", script, "--save-as", project]);
    if (opened.status !== 0) refuse(engine, opened.stderr || opened.stdout);
    const first = jsonLines(opened.stdout);
    let result: unknown = last(first);
    const warnings = warningsOf(first);
    for (const item of commands.filter((step) => !isSetup(step))) {
      const prefix = item.command.startsWith("file.export") ? ["--project", project, "exec"] : ["--project", project, "--save", "exec"];
      const ran = await go([...prefix, item.command, JSON.stringify(item.params)]);
      if (ran.status !== 0) refuse(engine, ran.stderr || ran.stdout);
      const rows = jsonLines(ran.stdout);
      result = last(rows) ?? result;
      warnings.push(...warningsOf(rows));
    }
    return { result, warnings };
  }
  throw new Error(`${engine} is not a Craft program.`);
}

async function pdfCall(command: string, params: Record<string, unknown>, ctx: CraftContext): Promise<CraftAnswer> {
  const bin = craftBin("pdfcraft")!;
  const value = (item: unknown) => (typeof item === "string" ? item : JSON.stringify(item));
  let args: string[];
  if (command === "render") args = ["render", String(params.file), "--page", String(params.page), "--dpi", String(params.dpi), "--out", String(params.out)];
  else if (command === "text") args = ["text", String(params.file), ...(params.page === undefined ? [] : ["--page", String(params.page)])];
  else if (command === "info") args = ["info", String(params.file)];
  else args = ["run", command, ...Object.entries(params).map(([key, item]) => `${key}=${value(item)}`)];
  const ran = await run(bin, args, ctx.workDir, ctx.signal);
  if (ran.status !== 0) refuse("pdfcraft", ran.stderr || ran.stdout);
  if (command === "render" && !fs.existsSync(path.resolve(ctx.workDir, String(params.out)))) refuse("pdfcraft", ran.stderr || ran.stdout);
  return { result: jsonLines(ran.stdout).at(-1) ?? { text: String(ran.stdout || "") }, warnings: [] };
}

/** What a session's first command must be, where the program cannot start a document without it. */
const FIRST: Record<string, string> = { photocraft: "file.new", deckcraft: "file.new", wordcraft: "layout.pageSetup", anicraft: "doc.set_stage", filmcraft: "file.newSequence" };
const NEEDS_OUT = new Set(["photocraft", "deckcraft", "wordcraft", "gridcraft"]);

/**
 * Run one command in a session. The session's earlier commands are run again first, because
 * the program keeps nothing between two runs. A command that fails is taken off the list, so
 * the session is as it was before it.
 */
export async function craftCall(session: CraftSession, command: string, params: Record<string, unknown>, ctx: CraftContext): Promise<CraftAnswer> {
  const { engine } = session;
  const all = await craftCatalog(engine);
  if (!all.some((item) => item.id === command)) {
    const near = all.filter((item) => item.id.toLowerCase().includes(String(command).toLowerCase().split(".").pop() || "")).slice(0, 12).map((item) => item.id);
    throw new Error(`${LABELS[engine]} has no command "${command}".${near.length ? ` Close names: ${near.join(", ")}.` : ""} Use commands(search) to find one.`);
  }
  const outside = strayPath(ctx, params);
  if (outside) throw new Error(`${LABELS[engine]}: "${outside}" is outside the working folder and the attached files.`);
  if (engine === "pdfcraft") return pdfCall(command, params, ctx);
  if (NEEDS_OUT.has(engine)) {
    if (!session.out) throw new Error(`${LABELS[engine]} writes one file per session. Name it: craft("${engine}", "<path of the file>").`);
    if (!inside(session.out, ctx.workDir)) throw new Error(`${LABELS[engine]}: "${session.out}" is outside the working folder.`);
    fs.mkdirSync(path.dirname(session.out), { recursive: true });
  }
  const first = FIRST[engine];
  if (first && command !== first && !session.commands.some((item) => item.command === first)) {
    throw new Error(`${LABELS[engine]}: the first command of a session is ${first}. It was not called.`);
  }
  session.commands.push({ command, params });
  try {
    return await replay(session, ctx);
  } catch (error) {
    session.commands.pop();
    // The file on disk is put back to what the commands that worked make.
    if (NEEDS_OUT.has(engine) && session.commands.length) await replay(session, ctx).catch(() => undefined);
    throw error;
  }
}
