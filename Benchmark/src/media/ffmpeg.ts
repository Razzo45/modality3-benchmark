/**
 * ffmpeg and ffprobe, as they arrive with `npm install` (the ffmpeg-static and
 * @ffprobe-installer/ffprobe packages). A program of the same name installed on the
 * machine is never used, so every machine encodes and measures with the same build.
 *
 * BENCH_FFMPEG and BENCH_FFPROBE can each name another build by its full path. That is
 * an explicit choice and is shown on the Setup page.
 */
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);

export interface ProgramChoice {
  path: string | null;
  source: "npm install" | "environment" | null;
  problem: string | null;
}

function choose(envName: string, load: () => string | null | undefined, pkg: string): ProgramChoice {
  const chosen = process.env[envName]?.trim();
  if (chosen) {
    if (fs.existsSync(chosen)) return { path: chosen, source: "environment", problem: null };
    return { path: null, source: null, problem: `${envName} names ${chosen}, and no file is there. Correct it, or remove it to use the one npm install brings.` };
  }
  try {
    const found = load();
    if (found && fs.existsSync(found)) return { path: found, source: "npm install", problem: null };
    return { path: null, source: null, problem: `The ${pkg} package is installed but its program is missing${found ? ` (expected at ${found})` : ""}. Run "npm install" in the project folder with an internet connection.` };
  } catch (error) {
    return { path: null, source: null, problem: `The ${pkg} package could not be loaded (${error instanceof Error ? error.message.split("\n")[0] : String(error)}). Run "npm install" in the project folder.` };
  }
}

let ffmpegChoice: ProgramChoice | null = null;
let ffprobeChoice: ProgramChoice | null = null;

export function findFfmpeg(): ProgramChoice {
  if (ffmpegChoice?.path) return ffmpegChoice;
  ffmpegChoice = choose("BENCH_FFMPEG", () => require("ffmpeg-static") as string | null, "ffmpeg-static");
  return ffmpegChoice;
}

export function findFfprobe(): ProgramChoice {
  if (ffprobeChoice?.path) return ffprobeChoice;
  ffprobeChoice = choose("BENCH_FFPROBE", () => (require("@ffprobe-installer/ffprobe") as { path?: string }).path, "@ffprobe-installer/ffprobe");
  return ffprobeChoice;
}

function need(choice: ProgramChoice, name: string): string {
  if (!choice.path) throw new Error(choice.problem ?? `${name} is not available.`);
  return choice.path;
}

export const FFMPEG_TIMEOUT_MS = 10 * 60_000;

/** Run ffmpeg to the end. Throws with the last of its own messages when it fails. */
export async function ffmpeg(args: string[], timeoutMs = FFMPEG_TIMEOUT_MS): Promise<void> {
  const bin = need(findFfmpeg(), "ffmpeg");
  try {
    await execFileAsync(bin, ["-hide_banner", "-nostdin", "-y", ...args], { maxBuffer: 32 * 1024 * 1024, windowsHide: true, timeout: timeoutMs, killSignal: "SIGKILL" });
  } catch (error) {
    const failed = error as { killed?: boolean; code?: string | number; stderr?: string; message?: string };
    if (failed.killed || failed.code === "ETIMEDOUT") throw new Error(`ffmpeg timed out after ${Math.round(timeoutMs / 1000)}s`);
    const tail = String(failed.stderr ?? failed.message ?? "").trim().split(/\r?\n/).slice(-4).join(" | ");
    throw new Error(`ffmpeg failed: ${tail.slice(0, 500)}`);
  }
}

/** Run one of the two programs and return what it printed on one stream, or null when it printed nothing or could not run. */
export function runText(program: "ffmpeg" | "ffprobe", args: string[], stream: "stdout" | "stderr", timeoutMs: number): Promise<string | null> {
  const choice = program === "ffmpeg" ? findFfmpeg() : findFfprobe();
  if (!choice.path) return Promise.resolve(null);
  const bin = choice.path;
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const chunks: Buffer[] = [];
    child[stream]?.on("data", (chunk: Buffer) => chunks.push(chunk));
    // The stream that is not read must still be drained, or a talkative run stalls.
    child[stream === "stdout" ? "stderr" : "stdout"]?.resume();
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve(null);
    }, timeoutMs);
    child.once("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.once("exit", () => {
      clearTimeout(timer);
      const text = Buffer.concat(chunks).toString("utf8");
      resolve(text.trim() ? text : null);
    });
  });
}

export interface ProbeStream {
  codec_type?: string;
  codec_name?: string;
  profile?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  avg_frame_rate?: string;
  nb_frames?: string;
  pix_fmt?: string;
  color_space?: string;
  color_transfer?: string;
  color_primaries?: string;
  bit_rate?: string;
  sample_rate?: string;
  channels?: number;
  channel_layout?: string;
  duration?: string;
  /** A phone video recorded upright carries a rotation here; players turn the picture by it. */
  side_data_list?: { rotation?: number }[];
  tags?: { rotate?: string };
}

export interface ProbeJson {
  format?: { duration?: string; format_name?: string; bit_rate?: string; size?: string };
  streams?: ProbeStream[];
}

/** What ffprobe reports about a media file, or null when it cannot read it. */
export async function probe(file: string): Promise<ProbeJson | null> {
  const raw = await runText("ffprobe", ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", file], "stdout", 30_000);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as ProbeJson;
  } catch {
    return null;
  }
}

async function versionOf(program: "ffmpeg" | "ffprobe"): Promise<string> {
  const text = await runText(program, ["-version"], "stdout", 15_000);
  const line = text?.split(/\r?\n/)[0]?.trim();
  if (!line) throw new Error(`${program} did not start`);
  return line.replace(/\s+Copyright.*$/, "");
}

export const ffmpegVersion = () => versionOf("ffmpeg");
export const ffprobeVersion = () => versionOf("ffprobe");
