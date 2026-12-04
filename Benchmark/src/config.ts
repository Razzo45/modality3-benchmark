import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** The task pack version is the application version. 1.0 is the finished platform. */
export const PACK_VERSION = "0.1";
export const APP_VERSION = "0.1";

export const DEFAULT_TURNS = 3;
export const JUDGE_PASSES = 3;
/** One try plus this many retries per rubric statement, then a recorded error. */
export const JUDGE_RETRIES = 5;
export const DEFAULT_JUDGE_MODEL = "qwen/qwen4-max";
/** The one provider OpenRouter serves the judge model from. Pinned, with no fallback to another. */
export const DEFAULT_JUDGE_PROVIDER = "alibaba";
export const JUDGE_TEMPERATURE = 0.2;
export const JUDGE_REASONING = "low";
/**
 * The judge was locked on 26 Nov 2026, after it passed the comparison against gdp's
 * current judge on the same outputs (docs/judge-comparison.md). Locked means exactly the
 * model, provider and settings above: a run judged with anything else says so.
 */
export const JUDGE_LOCKED = true;
export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

export function rootDir(): string {
  return process.env.BENCH_ROOT?.trim() || process.cwd();
}

export function runsDir(): string {
  return process.env.BENCH_RUNS_DIR?.trim() || path.join(rootDir(), "runs");
}

export function cacheDir(): string {
  return process.env.BENCH_CACHE_DIR?.trim() || path.join(rootDir(), ".cache");
}

export function packsRoot(): string {
  return path.join(rootDir(), "packs");
}

const VERSION_NAME = /^\d+(?:\.\d+)*$/;

/**
 * The pack new runs use. A saved import can pin a later pack in packs/current.txt.
 * With no pin, the pack is 0.1.
 */
export function currentPackVersion(): string {
  try {
    const text = fs.readFileSync(path.join(packsRoot(), "current.txt"), "utf8").trim();
    if (VERSION_NAME.test(text)) return text;
  } catch {
    /* no pin */
  }
  return PACK_VERSION;
}

export function writeCurrentPackVersion(version: string): void {
  if (!VERSION_NAME.test(version)) throw new Error("A pack version is numbers, like 0.2.");
  fs.mkdirSync(packsRoot(), { recursive: true });
  fs.writeFileSync(path.join(packsRoot(), "current.txt"), `${version}\n`);
}

export function packDir(version = currentPackVersion()): string {
  return path.join(packsRoot(), version);
}

let envLoaded = false;

/**
 * Reads this app's own .env.local into process.env. Next does this itself for the
 * server; the command-line runner and the tests call this. No other file is read,
 * and a value already in the environment is kept.
 */
export function loadEnvLocal(): void {
  if (envLoaded) return;
  envLoaded = true;
  // Set by the test runner, so that tests cannot pick up a real key.
  if (process.env.BENCH_NO_ENV_FILE === "1") return;
  const file = path.join(rootDir(), ".env.local");
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!match) continue;
    const name = match[1]!;
    const value = match[2]!.replace(/^(["'])(.*)\1$/, "$2");
    if (process.env[name] === undefined || process.env[name] === "") process.env[name] = value;
  }
}

export interface JudgeConfig {
  /** True when no OpenRouter key is set (or the mock is forced). Scores are then not real. */
  mock: boolean;
  model: string;
  provider: string | null;
  concurrency: number;
  temperature: number;
  reasoningEffort: string | null;
  locked: boolean;
  /** How the judge is reached: through OpenRouter, or a Gemini, Anthropic or OpenAI model called directly with files sent by address. */
  route: "openrouter" | "gemini" | "anthropic" | "openai";
  /** The API's base on a direct route. */
  baseUrl: string;
  /** US dollars per million tokens, for a direct route, where the API reports no cost. Null when not entered. */
  priceInput: number | null;
  priceOutput: number | null;
}

/** A direct route's key name in .env.local, and the address its API documents. */
export const DIRECT_JUDGE: Record<"gemini" | "anthropic" | "openai", { keyName: string; baseUrl: string }> = {
  gemini: { keyName: "GEMINI_API_KEY", baseUrl: "https://generativelanguage.googleapis.com/v1beta" },
  anthropic: { keyName: "ANTHROPIC_API_KEY", baseUrl: "https://api.anthropic.com/v1" },
  openai: { keyName: "OPENAI_API_KEY", baseUrl: "https://api.openai.com/v1" },
};

function judgeRoute(): JudgeConfig["route"] {
  const word = process.env.BENCH_JUDGE_ROUTE?.trim().toLowerCase();
  return word === "gemini" || word === "anthropic" || word === "openai" ? word : "openrouter";
}

/** The platform's key for the judge's direct route. Returned to the judge only; never logged or written. */
export function directJudgeKey(): string {
  loadEnvLocal();
  const route = judgeRoute();
  return route === "openrouter" ? "" : (process.env[DIRECT_JUDGE[route].keyName]?.trim() ?? "");
}

export function judgeConfig(): JudgeConfig {
  loadEnvLocal();
  const forced = /^(1|true|yes)$/i.test(process.env.BENCH_JUDGE_MOCK?.trim() ?? "");
  const route = judgeRoute();
  const hasKey = Boolean((route === "openrouter" ? process.env.OPENROUTER_API_KEY : process.env[DIRECT_JUDGE[route].keyName])?.trim());
  const price = (name: string) => {
    const n = Number(process.env[name]?.trim() || NaN);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const concurrency = Math.floor(Number(process.env.BENCH_JUDGE_CONCURRENCY));
  const effort = process.env.BENCH_JUDGE_REASONING?.trim().toLowerCase();
  const model = process.env.BENCH_JUDGE_MODEL?.trim() || DEFAULT_JUDGE_MODEL;
  // The pinned provider belongs to the default model. Another model is routed by OpenRouter unless a provider is named for it.
  const provider = route !== "openrouter" ? null : process.env.BENCH_JUDGE_PROVIDER?.trim() || (model === DEFAULT_JUDGE_MODEL ? DEFAULT_JUDGE_PROVIDER : null);
  const reasoningEffort = effort === "none" ? null : effort || JUDGE_REASONING;
  return {
    mock: forced || !hasKey,
    model,
    provider,
    concurrency: Number.isFinite(concurrency) && concurrency >= 1 ? Math.min(64, concurrency) : 8,
    temperature: JUDGE_TEMPERATURE,
    reasoningEffort,
    locked: route === "openrouter" && JUDGE_LOCKED && model === DEFAULT_JUDGE_MODEL && provider?.toLowerCase() === DEFAULT_JUDGE_PROVIDER && reasoningEffort === JUDGE_REASONING,
    route,
    baseUrl: process.env.BENCH_JUDGE_BASE_URL?.trim() || (route === "openrouter" ? OPENROUTER_BASE_URL : DIRECT_JUDGE[route].baseUrl),
    priceInput: price("BENCH_JUDGE_PRICE_INPUT"),
    priceOutput: price("BENCH_JUDGE_PRICE_OUTPUT"),
  };
}

/** How many model calls may be in flight to one host. BENCH_CALLS_AT_ONCE overrides it. */
export function callsAtOnce(): number {
  const n = Math.floor(Number(process.env.BENCH_CALLS_AT_ONCE));
  return Number.isFinite(n) && n >= 1 ? Math.min(64, n) : 8;
}

/** The platform's OpenRouter key. Returned to the judge client only; never logged or written. */
export function openRouterKey(): string {
  loadEnvLocal();
  return process.env.OPENROUTER_API_KEY?.trim() ?? "";
}

let revision: string | null = null;

/** The platform's own git revision, with "-dirty" when the working tree has changes. */
export function codeRevision(): string {
  if (revision) return revision;
  try {
    const opts = { cwd: rootDir(), encoding: "utf8" as const, stdio: ["ignore", "pipe", "ignore"] as ["ignore", "pipe", "ignore"], windowsHide: true };
    const head = execFileSync("git", ["rev-parse", "--short", "HEAD"], opts).trim();
    const dirty = execFileSync("git", ["status", "--porcelain"], opts).trim().length > 0;
    revision = `${head}${dirty ? "-dirty" : ""}`;
  } catch {
    revision = "unknown";
  }
  return revision;
}

interface KnownHash {
  bytes: number;
  mtimeMs: number;
  sha256: string;
}

const hashes = new Map<string, KnownHash>();
let hashesLoaded = false;
const hashFile = () => path.join(cacheDir(), "input-hashes.json");
function readKnownHashes(): Record<string, KnownHash> | null {
  try {
    return JSON.parse(fs.readFileSync(hashFile(), "utf8")) as Record<string, KnownHash>;
  } catch {
    return null;
  }
}

/**
 * The size and hash of a file. A task is loaded many times and the video task's inputs
 * are 2.4 GB, so a file is read once and then known by its path, size and the time it
 * was last written. The file is read in pieces, never whole.
 */
export function fileHash(absPath: string): { bytes: number; sha256: string } {
  if (!hashesLoaded) {
    for (const [key, value] of Object.entries(readKnownHashes() ?? {})) hashes.set(key, value);
    hashesLoaded = true;
  }
  const stat = fs.statSync(absPath);
  const known = hashes.get(absPath);
  if (known && known.bytes === stat.size && known.mtimeMs === stat.mtimeMs) return { bytes: known.bytes, sha256: known.sha256 };
  const hash = crypto.createHash("sha256");
  const handle = fs.openSync(absPath, "r");
  try {
    const chunk = Buffer.allocUnsafe(8 * 1024 * 1024);
    for (let read = fs.readSync(handle, chunk, 0, chunk.length, null); read > 0; read = fs.readSync(handle, chunk, 0, chunk.length, null)) hash.update(chunk.subarray(0, read));
  } finally {
    fs.closeSync(handle);
  }
  const found = { bytes: stat.size, mtimeMs: stat.mtimeMs, sha256: hash.digest("hex") };
  hashes.set(absPath, found);
  try {
    fs.mkdirSync(path.dirname(hashFile()), { recursive: true });
    fs.writeFileSync(hashFile(), JSON.stringify(Object.fromEntries(hashes)));
  } catch {
    // The cache is a saving only: without it the file is read again next time.
  }
  return { bytes: found.bytes, sha256: found.sha256 };
}

const LARGE_FILE_BYTES = 16 * 1024 * 1024;

function hashTree(dir: string, hash: crypto.Hash, skip: (rel: string) => boolean, base = dir): void {
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir).sort()) {
    const abs = path.join(dir, name);
    const rel = path.relative(base, abs).replace(/\\/g, "/");
    if (skip(rel)) continue;
    const stat = fs.statSync(abs);
    if (stat.isDirectory()) hashTree(abs, hash, skip, base);
    else {
      hash.update(rel);
      // A large file (the video task's footage) goes in by its hash, which is worked out once.
      if (stat.size > LARGE_FILE_BYTES) hash.update(fileHash(abs).sha256);
      else hash.update(fs.readFileSync(abs));
    }
  }
}

/**
 * A hash of everything that can move a score: the task (body, rubric, inputs), the
 * composition builder, the media generators, the views and the judge. A run is resumed only while this is
 * unchanged; a fix to the provider layer or the turn loop does not change it.
 */
export function scoringFingerprint(taskDir: string): string {
  const hash = crypto.createHash("sha256");
  for (const part of ["compose", "views", "judge", "media", "generators"]) hashTree(path.join(rootDir(), "src", part), hash, () => false);
  hashTree(taskDir, hash, () => false);
  return hash.digest("hex").slice(0, 16);
}
