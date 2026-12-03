import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { findCommand } from "./catalog.mjs";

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

function fail(engine, detail) {
  const text = String(detail || "").replace(/\s+/g, " ").trim();
  return { ok: false, error: text ? `${engine} could not be called. ${text}` : `${engine} could not be called.` };
}

function spawn(bin, args) {
  return spawnSync(bin, args, { encoding: "utf8", windowsHide: true, timeout: 180000, maxBuffer: 32 * 1024 * 1024 });
}

function jsonLines(stdout) {
  const rows = [];
  for (const line of String(stdout || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
      /* a progress line is not a result */
    }
  }
  return rows;
}

function warningsOf(rows) {
  const lines = [];
  for (const row of rows) {
    const warnings = row?.result?.warnings || row?.warnings;
    if (Array.isArray(warnings)) lines.push(...warnings.map((item) => String(item)));
  }
  return lines;
}

export function createSession(scratch, deliverable, inputsDir) {
  return { scratch, deliverable, inputsDir, lists: {} };
}

function allowedPath(session, value) {
  if (typeof value !== "string" || !path.isAbsolute(value)) return true;
  const resolved = path.resolve(value);
  const roots = [
    path.dirname(session.deliverable),
    session.scratch,
    session.inputsDir,
    "C:\\Modality3\\fonts\\cache",
    "C:\\Windows\\Fonts",
    path.join(process.env.LOCALAPPDATA || "", "Microsoft", "Windows", "Fonts"),
  ].filter(Boolean).map((item) => path.resolve(item));
  return roots.some((root) => resolved === root || resolved.startsWith(`${root}${path.sep}`));
}

function strayPath(session, params) {
  const found = [];
  const walk = (value) => {
    if (typeof value === "string" && path.isAbsolute(value) && !allowedPath(session, value)) found.push(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") Object.values(value).forEach(walk);
  };
  walk(params);
  return found[0] || "";
}

function listFor(session, engine) {
  if (!session.lists[engine]) session.lists[engine] = [];
  return session.lists[engine];
}

export function checkCall(engine, command) {
  const known = findCommand(engine, command);
  if (!known) return { ok: false, error: `${engine} ${command} is not a command on this machine.` };
  return { ok: true };
}

function replayPhoto(commands, deliverable) {
  const bin = BINS.photocraft;
  const created = commands.find((item) => item.command === "file.new");
  if (!created) return fail("PhotoCraft", "file.new was not called");
  const args = ["run", "--no-gpu", "--metadata", "none", "--new", JSON.stringify(created.params)];
  for (const item of commands) {
    if (item.command === "file.new") continue;
    args.push("--cmd", item.command, "--params", JSON.stringify(item.params || {}));
  }
  args.push("--out", deliverable);
  const ran = spawn(bin, args);
  if (ran.status !== 0 || !fs.existsSync(deliverable)) return fail("PhotoCraft", ran.stderr || ran.stdout);
  return { ok: true, result: jsonLines(ran.stdout).at(-1)?.result ?? null, warnings: warningsOf(jsonLines(ran.stdout)) };
}

function replayVector(commands) {
  const bin = BINS.vectorcraft;
  const args = ["run"];
  for (const item of commands) args.push("--cmd", item.command, "--params", JSON.stringify(item.params || {}));
  const ran = spawn(bin, args);
  const rows = jsonLines(ran.stdout);
  if (ran.status !== 0) return fail("VectorCraft", ran.stderr || ran.stdout);
  return { ok: true, result: rows.at(-1)?.result ?? null, warnings: warningsOf(rows) };
}

function replayDeck(commands, deliverable, scratch) {
  const bin = BINS.deckcraft;
  const file = path.join(scratch, "deck-cmds.txt");
  const lines = commands.map((item) => `${item.command}=${JSON.stringify(item.params || {})}`);
  fs.writeFileSync(file, `${lines.join("\n")}\n`);
  const ran = spawn(bin, ["run", "--cmd-file", file, "--save", deliverable]);
  if (ran.status !== 0 || !fs.existsSync(deliverable)) return fail("DeckCraft", ran.stderr || ran.stdout);
  return { ok: true, result: jsonLines(ran.stdout).at(-1)?.result ?? null, warnings: warningsOf(jsonLines(ran.stdout)) };
}

function replayWord(commands, deliverable) {
  const bin = BINS.wordcraft;
  const args = ["run"];
  for (const item of commands) args.push("--cmd", `${item.command}=${JSON.stringify(item.params || {})}`);
  args.push("--save", deliverable);
  const ran = spawn(bin, args);
  if (ran.status !== 0 || !fs.existsSync(deliverable)) return fail("WordCraft", ran.stderr || ran.stdout);
  return { ok: true, result: null, warnings: [] };
}

function replayGrid(commands, deliverable) {
  const bin = BINS.gridcraft;
  const args = ["run"];
  for (const item of commands) args.push("--cmd", `${item.command}=${JSON.stringify(item.params || {})}`);
  args.push("--out", deliverable);
  const ran = spawn(bin, args);
  if (ran.status !== 0 || !fs.existsSync(deliverable)) return fail("GridCraft", ran.stderr || ran.stdout);
  return { ok: true, result: null, warnings: [] };
}

function replayAni(commands, scratch) {
  const bin = BINS.anicraft;
  const stage = commands.find((item) => item.command === "doc.set_stage");
  if (!stage) return fail("AniCraft", "doc.set_stage was not called");
  const doc = path.join(scratch, "document.anicraft");
  const created = spawn(bin, ["new", "--width", String(stage.params.width), "--height", String(stage.params.height), "--fps", String(stage.params.fps), "--out", doc]);
  if (created.status !== 0) return fail("AniCraft", created.stderr || created.stdout);
  let last = null;
  const warnings = [];
  for (const item of commands) {
    const ran = spawn(bin, ["exec", "--save", doc, "--in-place", doc, item.command, JSON.stringify(item.params || {})]);
    if (ran.status !== 0) return fail("AniCraft", ran.stderr || ran.stdout);
    last = jsonLines(ran.stdout).at(-1)?.result ?? null;
    warnings.push(...warningsOf(jsonLines(ran.stdout)));
  }
  return { ok: true, result: last, warnings, doc };
}

function replayFilm(commands, scratch) {
  const bin = BINS.filmcraft;
  const setup = commands.filter((item) => item.command === "file.newSequence" || item.command === "file.import");
  const rest = commands.filter((item) => item.command !== "file.newSequence" && item.command !== "file.import");
  if (!setup.length) return fail("FilmCraft", "file.newSequence was not called");
  const project = path.join(scratch, "film.fcproj");
  const script = path.join(scratch, "film.jsonl");
  fs.writeFileSync(script, setup.map((item) => JSON.stringify({ id: item.command, params: item.params || {} })).join("\n"));
  if (fs.existsSync(project)) fs.rmSync(project, { force: true });
  const opened = spawn(bin, ["run", script, "--save-as", project]);
  if (opened.status !== 0) return fail("FilmCraft", opened.stderr || opened.stdout);
  const rows = jsonLines(opened.stdout);
  let last = rows.at(-1)?.result ?? null;
  const warnings = warningsOf(rows);
  for (const item of rest) {
    const prefix = item.command.startsWith("file.export") ? ["--project", project, "exec"] : ["--project", project, "--save", "exec"];
    const ran = spawn(bin, [...prefix, item.command, JSON.stringify(item.params || {})]);
    if (ran.status !== 0) return fail("FilmCraft", ran.stderr || ran.stdout);
    const step = jsonLines(ran.stdout);
    last = step.at(-1)?.result ?? last;
    warnings.push(...warningsOf(step));
  }
  return { ok: true, result: last, warnings };
}

function pdfValue(value) {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function replayPdf(command, params) {
  const bin = BINS.pdfcraft;
  const given = params || {};
  let args;
  if (command === "render") args = ["render", given.file, "--page", String(given.page), "--dpi", String(given.dpi), "--out", given.out];
  else if (command === "text") args = ["text", given.file, ...(given.page === undefined ? [] : ["--page", String(given.page)])];
  else if (command === "info") args = ["info", given.file];
  else args = ["run", command, ...Object.entries(given).map(([key, value]) => `${key}=${pdfValue(value)}`)];
  const ran = spawn(bin, args);
  if (ran.status !== 0) return fail("PdfCraft", ran.stderr || ran.stdout);
  if (command === "render" && !fs.existsSync(given.out)) return fail("PdfCraft", ran.stderr || ran.stdout);
  return { ok: true, result: jsonLines(ran.stdout).at(-1) ?? { text: String(ran.stdout || "").slice(0, 400) }, warnings: [] };
}

const LABELS = {
  photocraft: "PhotoCraft",
  vectorcraft: "VectorCraft",
  filmcraft: "FilmCraft",
  anicraft: "AniCraft",
  deckcraft: "DeckCraft",
  wordcraft: "WordCraft",
  gridcraft: "GridCraft",
  pdfcraft: "PdfCraft",
};

export function runCall(session, engine, command, params) {
  const checked = checkCall(engine, command, params);
  if (!checked.ok) return checked;
  const outside = strayPath(session, params);
  if (outside) return fail(LABELS[engine] || engine, "a path was outside the task files and this deliverable");
  const bin = BINS[engine];
  if (!bin || !fs.existsSync(bin)) return fail(LABELS[engine] || engine, "the program is not on this machine");
  const commands = listFor(session, engine);
  if (engine === "deckcraft" && command !== "file.new" && !commands.some((item) => item.command === "file.new")) {
    return { ok: false, error: "file.new was not called. DeckCraft would otherwise start from a title slide." };
  }
  if (engine === "wordcraft" && command !== "layout.pageSetup" && !commands.some((item) => item.command === "layout.pageSetup")) {
    return { ok: false, error: "layout.pageSetup was not called. WordCraft would otherwise use the system paper." };
  }
  if (engine === "anicraft" && command !== "doc.set_stage" && !commands.some((item) => item.command === "doc.set_stage")) {
    return { ok: false, error: "doc.set_stage was not called. AniCraft would otherwise use 1280 by 720, 24 fps, and a white stage." };
  }
  if (engine === "filmcraft" && command !== "file.newSequence" && !commands.some((item) => item.command === "file.newSequence")) {
    return { ok: false, error: "file.newSequence was not called." };
  }
  commands.push({ command, params: params || {} });
  let result;
  if (engine === "photocraft") result = replayPhoto(commands, session.deliverable);
  else if (engine === "vectorcraft") result = replayVector(commands);
  else if (engine === "deckcraft") result = replayDeck(commands, session.deliverable, session.scratch);
  else if (engine === "wordcraft") result = replayWord(commands, session.deliverable);
  else if (engine === "gridcraft") result = replayGrid(commands, session.deliverable);
  else if (engine === "anicraft") result = replayAni(commands, session.scratch);
  else if (engine === "filmcraft") result = replayFilm(commands, session.scratch);
  else if (engine === "pdfcraft") result = replayPdf(command, params || {});
  else result = fail(engine, "the program is not on this machine");
  if (!result.ok) {
    commands.pop();
    if (commands.length) {
      if (engine === "photocraft") replayPhoto(commands, session.deliverable);
      else if (engine === "deckcraft") replayDeck(commands, session.deliverable, session.scratch);
      else if (engine === "wordcraft") replayWord(commands, session.deliverable);
      else if (engine === "gridcraft") replayGrid(commands, session.deliverable);
    }
  }
  return result;
}
