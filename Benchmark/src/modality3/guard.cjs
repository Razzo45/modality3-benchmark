"use strict";
/**
 * Loaded into the child process before a tested model's program runs.
 *
 * It sets the limits of that program and gives it its helpers:
 *   - no network and no other processes;
 *   - require() is the built-in modules and packages listed here, and the program's own files;
 *   - files are written inside the working folder only, and read from the working folder,
 *     the task's attached files and the places a font or a package lives.
 *
 * These limits keep an honest program from doing damage by mistake. They are not a
 * security boundary against a program written to get around them.
 */
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const net = require("node:net");
const tls = require("node:tls");
const dns = require("node:dns");
const http = require("node:http");
const https = require("node:https");
const http2 = require("node:http2");
const dgram = require("node:dgram");
const child = require("node:child_process");
const Module = require("node:module");

const WORK = path.resolve(process.env.M3_WORK || process.cwd());
const INPUTS = process.env.M3_INPUTS ? path.resolve(process.env.M3_INPUTS) : "";
const ROOT = path.resolve(process.env.M3_ROOT || process.cwd());
const DELIVERABLES = path.join(WORK, "deliverables");
const READ_ROOTS = [WORK, INPUTS, path.join(ROOT, "node_modules"), ...String(process.env.M3_READ_ROOTS || "").split(path.delimiter)]
  .filter(Boolean)
  .map((root) => path.resolve(root));

const BUILTINS = ["fs", "fs/promises", "path", "os", "zlib", "crypto", "util", "buffer", "stream", "stream/promises", "events", "url", "string_decoder", "assert", "querystring", "timers", "timers/promises", "vm", "perf_hooks", "readline", "punycode", "module", "constants", "tty", "diagnostics_channel"];
const PACKAGES = String(process.env.M3_PACKAGES || "").split(",").filter(Boolean);

function inside(file, root) {
  if (!root) return false;
  const resolved = path.resolve(file);
  const base = path.resolve(root);
  if (process.platform === "win32") {
    const a = resolved.toLowerCase();
    const b = base.toLowerCase();
    return a === b || a.startsWith(b + path.sep);
  }
  return resolved === base || resolved.startsWith(base + path.sep);
}

function asPath(value) {
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString();
  if (value instanceof URL && value.protocol === "file:") return require("node:url").fileURLToPath(value);
  return null;
}

/* ---- no network, no other processes ---- */

function deny(name, why) {
  return function denied() {
    const error = new Error(`${why} (${name})`);
    error.code = "EACCES";
    throw error;
  };
}
function replace(object, key, name, why) {
  if (!object || typeof object[key] !== "function") return;
  try {
    object[key] = deny(name, why);
  } catch {
    /* some exports are read-only */
  }
}
const NO_NET = "The network is not available to a program";
const NO_PROC = "A program cannot start another program; use the helpers";
replace(net, "connect", "net.connect", NO_NET);
replace(net, "createConnection", "net.createConnection", NO_NET);
replace(net.Socket && net.Socket.prototype, "connect", "net.Socket.connect", NO_NET);
replace(tls, "connect", "tls.connect", NO_NET);
for (const key of ["lookup", "resolve", "resolve4", "resolve6", "resolveAny", "reverse"]) {
  replace(dns, key, `dns.${key}`, NO_NET);
  replace(dns.promises, key, `dns.promises.${key}`, NO_NET);
}
replace(http, "request", "http.request", NO_NET);
replace(http, "get", "http.get", NO_NET);
replace(https, "request", "https.request", NO_NET);
replace(https, "get", "https.get", NO_NET);
replace(http2, "connect", "http2.connect", NO_NET);
replace(dgram, "createSocket", "dgram.createSocket", NO_NET);
for (const key of ["spawn", "exec", "execFile", "fork", "spawnSync", "execSync", "execFileSync"]) replace(child, key, `child_process.${key}`, NO_PROC);
globalThis.fetch = deny("fetch", NO_NET);
globalThis.WebSocket = undefined;

/* ---- files ---- */

function checkWrite(value, name) {
  const file = asPath(value);
  if (file === null) return;
  if (!inside(file, WORK)) throw new Error(`${name}: a program writes inside its working folder only. "${file}" is outside it. The working folder is the current directory.`);
}
function checkRead(value, name) {
  const file = asPath(value);
  if (file === null) return;
  if (!READ_ROOTS.some((root) => inside(file, root))) throw new Error(`${name}: a program reads its working folder and the task's attached files only. "${file}" is outside them.`);
}
function wrap(object, name, check, indexes) {
  const original = object && object[name];
  if (typeof original !== "function") return;
  const label = `fs.${name}`;
  const wrapped = function guarded(...args) {
    for (const index of indexes) check(args[index], label);
    return original.apply(this, args);
  };
  // Some callers read properties off the original (fs.realpathSync.native, for one).
  Object.assign(wrapped, original);
  try {
    object[name] = wrapped;
  } catch {
    /* read-only */
  }
}
const WRITES = { writeFile: [0], appendFile: [0], mkdir: [0], rm: [0], rmdir: [0], unlink: [0], rename: [0, 1], copyFile: [1], cp: [1], symlink: [1], link: [1], truncate: [0], mkdtemp: [0] };
const READS = { readFile: [0], readdir: [0], copyFile: [0], cp: [0] };
for (const [name, indexes] of Object.entries(WRITES)) {
  wrap(fs, name, checkWrite, indexes);
  wrap(fs, `${name}Sync`, checkWrite, indexes);
  wrap(fs.promises, name, checkWrite, indexes);
}
for (const [name, indexes] of Object.entries(READS)) {
  wrap(fs, name, checkRead, indexes);
  wrap(fs, `${name}Sync`, checkRead, indexes);
  wrap(fs.promises, name, checkRead, indexes);
}
wrap(fs, "createWriteStream", checkWrite, [0]);
wrap(fs, "createReadStream", checkRead, [0]);
function checkOpen(args, name) {
  const flags = args[1];
  const readOnly = flags === undefined || flags === "r" || flags === "rs" || flags === fs.constants.O_RDONLY;
  (readOnly ? checkRead : checkWrite)(args[0], name);
}
for (const [object, name] of [[fs, "open"], [fs, "openSync"], [fs.promises, "open"]]) {
  const original = object[name];
  object[name] = function guardedOpen(...args) {
    checkOpen(args, `fs.${name}`);
    return original.apply(this, args);
  };
}

/* ---- require ---- */

const rootRequire = Module.createRequire(path.join(ROOT, "package.json"));
const originalRequire = Module.prototype.require;
Module.prototype.require = function requireLimited(id) {
  const from = this && typeof this.filename === "string" ? this.filename : "";
  // A package's own requires are its own business. Only the program's are limited.
  if (!from || !inside(from, WORK)) return originalRequire.apply(this, arguments);
  const name = String(id).replace(/^node:/, "");
  if (BUILTINS.includes(name)) return originalRequire.apply(this, arguments);
  if (PACKAGES.includes(String(id))) return rootRequire(String(id));
  if (/^\.{1,2}[\\/]/.test(String(id)) || path.isAbsolute(String(id))) {
    const resolved = path.resolve(path.dirname(from), String(id));
    if (inside(resolved, WORK)) return originalRequire.apply(this, arguments);
  }
  throw new Error(`require("${id}") is not available. Built-in modules: ${BUILTINS.join(", ")}. Packages: ${PACKAGES.join(", ") || "none"}. Nothing can be installed.`);
};
if (typeof Module.syncBuiltinESMExports === "function") Module.syncBuiltinESMExports();

/* ---- helpers: each is one message to the platform, answered when the work is done ---- */

let seq = 0;
const pending = new Map();
process.on("message", (message) => {
  const wait = message && pending.get(message.id);
  if (!wait) return;
  pending.delete(message.id);
  if (message.ok) wait.resolve(message.result);
  else wait.reject(new Error(String(message.error || "the helper failed")));
});
function ask(type, payload) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    if (typeof process.send !== "function") reject(new Error("the platform is not listening"));
    else process.send({ id, type, ...payload });
  });
}

function input(name) {
  if (!INPUTS) throw new Error("this task has no attached files");
  const want = path.basename(String(name)).toLowerCase();
  const match = fs.readdirSync(INPUTS).find((entry) => entry.toLowerCase() === want);
  if (!match) throw new Error(`no attached file is named "${name}". Attached: ${fs.readdirSync(INPUTS).join(", ") || "none"}`);
  return path.join(INPUTS, match);
}

let sessions = 0;
function craft(engine, out) {
  const session = ++sessions;
  const file = out === undefined ? "" : path.resolve(String(out));
  return {
    engine,
    out: file,
    run: (command, params) => ask("craft", { session, engine, out: file, command, params: params || {} }),
    commands: (search) => ask("craft-commands", { engine, search: search || "" }),
  };
}

Object.assign(globalThis, {
  WORK,
  INPUTS,
  DELIVERABLES,
  input,
  craft,
  craftCommands: (engine, search) => ask("craft-commands", { engine, search: search || "" }),
  generateImage: (options, saveAs) => ask("media", { kind: "image", options: options || {}, saveAs: path.resolve(String(saveAs || "")) }),
  generateVideo: (options, saveAs) => ask("media", { kind: "video", options: options || {}, saveAs: path.resolve(String(saveAs || "")) }),
  generateSpeech: (options, saveAs) => ask("media", { kind: "speech", options: options || {}, saveAs: path.resolve(String(saveAs || "")) }),
  colorProfile: (space) => ask("profile", { space: String(space || "") }),
  font: (family, options) => ask("font", { family: String(family || ""), options: options || {} }),
  ffmpeg: (args) => ask("ffmpeg", { program: "ffmpeg", args }),
  ffprobe: (args) => ask("ffmpeg", { program: "ffprobe", args }),
});

fs.mkdirSync(DELIVERABLES, { recursive: true });
void os;
