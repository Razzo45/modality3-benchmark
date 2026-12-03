import { fork } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { catalog } from "./catalog.mjs";
import { runAutocook } from "./autocook.mjs";
import { createSession, runCall } from "./engines.mjs";
import { publishFont, resolveFont } from "../fonts.mjs";

export function toolCatalog() {
  const lines = [];
  for (const command of catalog()) {
    const spec = command.params.length > 360 ? `${command.params.slice(0, 360)}…` : command.params;
    lines.push(`${command.engine} ${command.id} | ${spec}`);
  }
  return lines.join("\n");
}

function rootsOf(session) {
  return [
    path.dirname(session.deliverable),
    session.scratch,
    session.inputsDir,
    "C:\\Modality3\\fonts\\cache",
    "C:\\Windows\\Fonts",
    path.join(process.env.LOCALAPPDATA || "", "Microsoft", "Windows", "Fonts"),
  ].filter(Boolean);
}

function keepPiece(dir, index, piece) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${index}.json`);
  fs.writeFileSync(file, `${JSON.stringify(piece, null, 2)}\n`);
  return file;
}

export async function runCode(code, opts) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "modality3-"));
  const deliverable = path.resolve(opts.deliverable);
  const gaps = [];
  const written = [];
  let pieces = 0;
  const beside = `${deliverable}.pieces`;
  const session = createSession(scratch, deliverable, opts.inputsDir || "");
  const faces = [];
  try {
    fs.mkdirSync(path.dirname(deliverable), { recursive: true });
    const program = path.join(scratch, "program.cjs");
    const current = opts.current && fs.existsSync(opts.current) ? path.resolve(opts.current) : "";
    fs.writeFileSync(program, programSource(code));
    const child = fork(program, [], {
      execArgv: ["--require", path.join("C:\\Modality3", "sandbox", "guard.cjs")],
      cwd: scratch,
      env: {
        ...baseEnv(),
        MODALITY3_OUT: deliverable,
        MODALITY3_INPUTS: opts.inputsDir || "",
        MODALITY3_SCRATCH: scratch,
        MODALITY3_CURRENT: current,
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("message", (message) => {
      answer(child, message, session, opts, faces, gaps, () => {
        pieces += 1;
        return keepPiece(beside, pieces, message);
      });
    });
    const codeExit = await new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill(); resolve(124); }, 20 * 60_000);
      child.on("exit", (status) => { clearTimeout(timer); resolve(status ?? 1); });
    });
    if (codeExit !== 0) {
      const detail = (stderr || stdout).replace(/\s+/g, " ").trim().slice(0, 300);
      gaps.push(detail ? `the program stopped. ${detail}` : "the program stopped.");
    }
    if (fs.existsSync(deliverable) && fs.statSync(deliverable).isFile() && fs.statSync(deliverable).size > 0) written.push(deliverable);
    return { gaps, written, generatorCostUsd: 0, stdout, stderr };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function baseEnv() {
  const env = {};
  for (const name of ["PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "SYSTEMDRIVE", "PROGRAMFILES"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return env;
}

async function answer(child, message, session, opts, faces, gaps, keep) {
  const id = message?.id;
  if (!id) return;
  try {
    if (message.type === "call") {
      const family = typeof message.params?.font === "string" ? faces.find((face) => face.family === message.params.font) : null;
      if (family && message.engine === "photocraft") publishFont(family.file, family.family, family.style);
      const result = runCall(session, message.engine, message.command, message.params || {});
      if (!result.ok) {
        const beside = keep();
        gaps.push(`${path.basename(session.deliverable)}: ${result.error} The piece is beside the file at ${beside}.`);
      }
      for (const warning of result.warnings || []) gaps.push(`${path.basename(session.deliverable)}: ${message.command} warned: ${warning}`);
      child.send({ id, ok: Boolean(result.ok), result: result.result ?? null, error: result.error || "" });
      return;
    }
    if (message.type === "font") {
      const face = await resolveFont(message.family, message.style || "Regular", opts.inputsDir, message.google === true);
      faces.push(face);
      child.send({ id, ok: true, result: { file: face.file, family: face.family, style: face.style, source: face.source } });
      return;
    }
    if (message.type === "input") {
      const file = findInput(opts.inputsDir, message.name);
      if (!file) {
        child.send({ id, ok: false, error: `file ${message.name} was not attached` });
        return;
      }
      child.send({ id, ok: true, result: file });
      return;
    }
    if (message.type === "html" || message.type === "pptx" || message.type === "media") {
      if (session.packed) {
        child.send({ id, ok: false, error: "this turn already wrote the deliverable" });
        return;
      }
      const result = runAutocook({
        op: message.type,
        plan: message.plan,
        name: message.name,
        args: message.args,
        scratch: session.scratch,
        deliverable: session.deliverable,
        roots: rootsOf(session),
        lastTurn: Number(opts.turn) >= Number(opts.maxTurns) && Number(opts.maxTurns) >= 1,
      });
      if (!result.ok) {
        const beside = keep();
        gaps.push(`${path.basename(session.deliverable)}: ${result.error} The piece is beside the file at ${beside}.`);
        child.send({ id, ok: false, error: result.error || "Autocook was not called." });
        return;
      }
      if (message.type !== "media") session.packed = true;
      child.send({ id, ok: true, result });
      return;
    }
    if (message.type === "deliver") {
      const file = path.resolve(String(message.file || ""));
      const allowed = rootsOf(session).some((root) => file === path.resolve(root) || file.startsWith(`${path.resolve(root)}${path.sep}`));
      if (!allowed || !fs.existsSync(file)) {
        child.send({ id, ok: false, error: "that file is outside the task files and this turn" });
        return;
      }
      fs.copyFileSync(file, session.deliverable);
      session.packed = true;
      child.send({ id, ok: true, result: session.deliverable });
      return;
    }
    if (message.type === "commands") {
      const rows = catalog()
        .filter((command) => command.engine === message.engine)
        .map((command) => ({ id: command.id, params: command.params }));
      child.send({ id, ok: true, result: rows });
      return;
    }
    child.send({ id, ok: false, error: "unknown request" });
  } catch (error) {
    child.send({ id, ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}

function findInput(inputsDir, name) {
  if (!inputsDir || !name || !fs.existsSync(inputsDir)) return "";
  const want = path.basename(String(name)).toLowerCase();
  const match = fs.readdirSync(inputsDir).find((entry) => entry.toLowerCase() === want);
  return match ? path.join(inputsDir, match) : "";
}

function programSource(code) {
  const head = `"use strict";
const fs = require("fs");
const path = require("path");
const target = process.env.MODALITY3_OUT;
const inputs = process.env.MODALITY3_INPUTS;
const scratch = process.env.MODALITY3_SCRATCH;
const currentFile = process.env.MODALITY3_CURRENT || "";

function inside(file, root) {
  if (!root) return false;
  const resolved = path.resolve(file);
  const base = path.resolve(root);
  return resolved === base || resolved.startsWith(base + path.sep);
}
function guardWrite(file) {
  if (path.resolve(file) !== path.resolve(target)) throw new Error("this turn writes only " + path.basename(target));
}
const writeFileSync = fs.writeFileSync;
fs.writeFileSync = (file, data, ...rest) => { guardWrite(file); return writeFileSync(file, data, ...rest); };
const readFileSync = fs.readFileSync;
fs.readFileSync = (file, ...rest) => {
  if (typeof file === "string" && !inside(file, inputs) && !inside(file, scratch) && path.resolve(file) !== path.resolve(target) && path.resolve(file) !== path.resolve(currentFile)) {
    throw new Error("this turn reads only the task files and this deliverable");
  }
  return readFileSync(file, ...rest);
};

let seq = 0;
const pending = new Map();
process.on("message", (message) => {
  const wait = pending.get(message.id);
  if (!wait) return;
  pending.delete(message.id);
  wait(message);
});
function ask(payload) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, resolve);
    if (!process.send(Object.assign({ id }, payload))) reject(new Error("the runner is not listening"));
  });
}
async function call(engine, command, params) {
  const reply = await ask({ type: "call", engine, command, params });
  if (!reply.ok) throw new Error(reply.error || "the call was not made");
  return reply.result;
}
async function html(plan) {
  const reply = await ask({ type: "html", plan });
  if (!reply.ok) throw new Error(reply.error || "the page was not written");
  return reply.result;
}
async function pptx(plan) {
  const reply = await ask({ type: "pptx", plan });
  if (!reply.ok) throw new Error(reply.error || "the deck was not written");
  return reply.result;
}
async function media(name, args) {
  const reply = await ask({ type: "media", name, args });
  if (!reply.ok) throw new Error(reply.error || "the tool was not called");
  return reply.result;
}
async function deliver(file) {
  const reply = await ask({ type: "deliver", file });
  if (!reply.ok) throw new Error(reply.error || "the file was not copied");
  return reply.result;
}
async function font(options) {
  const reply = await ask({ type: "font", family: options && options.family, style: options && options.style, google: Boolean(options && options.google) });
  if (!reply.ok) throw new Error(reply.error || "font was not found");
  return reply.result;
}
async function input(name) {
  const reply = await ask({ type: "input", name });
  if (!reply.ok) throw new Error(reply.error || "the file was not attached");
  return reply.result;
}
function out() { return target; }
function current() { return currentFile; }
function writeFile(body) { fs.writeFileSync(target, body); }
async function commands(engine) {
  const reply = await ask({ type: "commands", engine });
  if (!reply.ok) throw new Error(reply.error || "the command list was not read");
  return reply.result;
}

(async () => {
`;
  const tail = `
})().then(() => {
  process.exit(0);
}).catch((error) => {
  console.error(error && error.message ? error.message : String(error));
  process.exit(1);
});
`;
  return head + code + tail;
}
