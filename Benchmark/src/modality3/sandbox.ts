/**
 * Runs one program a tested model wrote, in its own Node process.
 *
 * The program's working folder is the task's `work` folder, which is kept from step to
 * step and from turn to turn. guard.cjs is loaded first: it sets the program's limits and
 * gives it the helpers. A helper is a message to this process, answered by `handle`.
 *
 * What comes back is what happened: the exit status, everything the program printed, and
 * whether it was stopped for running too long. Nothing is tidied or guessed.
 */
import { fork } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { rootDir } from "@/config";

/** Packages a program may require, beside Node's own modules. All are this platform's own dependencies. */
export const PROGRAM_PACKAGES = ["sharp", "pptxgenjs", "pdf-lib", "@pdf-lib/fontkit", "jszip"];

/** How long one program may run. */
export const PROGRAM_TIMEOUT_MS = 20 * 60_000;

/** The most of each output stream that is kept. A program that prints more keeps the start and the end. */
const STREAM_KEEP = 200_000;

export interface HelperMessage {
  id: number;
  type: string;
  [key: string]: unknown;
}

export interface ProgramResult {
  /** Null when the program was stopped by a signal. */
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  seconds: number;
}

export function guardFile(): string {
  return path.join(rootDir(), "src", "modality3", "guard.cjs");
}

/** Where a font may be read from, beside the working folder and the attached files. */
function fontRoots(): string[] {
  if (process.platform === "win32") {
    return [path.join(process.env.WINDIR || "C:\\Windows", "Fonts"), path.join(process.env.LOCALAPPDATA || "", "Microsoft", "Windows", "Fonts")].filter((dir) => dir && fs.existsSync(dir));
  }
  return ["/usr/share/fonts", "/usr/local/share/fonts", "/System/Library/Fonts", "/Library/Fonts"].filter((dir) => fs.existsSync(dir));
}

/** The program's environment: what Node and the system need, and nothing of the platform's own (no keys). */
function programEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: Record<string, string> = {};
  for (const name of ["PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "SYSTEMDRIVE", "PROGRAMFILES", "HOME", "LANG", "LC_ALL"]) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  return { ...env, ...extra } as NodeJS.ProcessEnv;
}

function keep(buffer: string, chunk: string): string {
  const next = buffer + chunk;
  if (next.length <= STREAM_KEEP) return next;
  const half = STREAM_KEEP / 2;
  return `${next.slice(0, half)}\n[... ${next.length - STREAM_KEEP} characters left out ...]\n${next.slice(-half)}`;
}

/** The program as it is run: the model's code inside one async function, so it may use await and return. */
export function programSource(code: string): string {
  return `(async () => {\n${code}\n})().then(() => process.exit(0), (error) => { console.error(error && error.stack ? error.stack : String(error)); process.exit(1); });\n`;
}

export async function runProgram(opts: {
  code: string;
  /** The task's working folder. Created when missing. */
  workDir: string;
  /** The folder holding the task's attached files, or "" when it has none. */
  inputsDir: string;
  /** Where the program is saved, inside the working folder. */
  programFile: string;
  /** Answers one helper call. A thrown error goes back to the program as that helper's failure. */
  handle: (message: HelperMessage) => Promise<unknown>;
  /** More folders a program may read from. */
  readRoots?: string[];
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<ProgramResult> {
  const started = Date.now();
  const tmp = path.join(opts.workDir, ".tmp");
  fs.mkdirSync(tmp, { recursive: true });
  fs.mkdirSync(path.dirname(opts.programFile), { recursive: true });
  fs.writeFileSync(opts.programFile, programSource(opts.code));

  const child = fork(opts.programFile, [], {
    execArgv: ["--require", guardFile()],
    cwd: opts.workDir,
    env: programEnv({
      M3_WORK: opts.workDir,
      M3_INPUTS: opts.inputsDir,
      M3_ROOT: rootDir(),
      M3_PACKAGES: PROGRAM_PACKAGES.join(","),
      M3_READ_ROOTS: [...fontRoots(), ...(opts.readRoots ?? [])].join(path.delimiter),
      TMP: tmp,
      TEMP: tmp,
      TMPDIR: tmp,
    }),
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });

  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout = keep(stdout, chunk);
  });
  child.stderr?.on("data", (chunk: string) => {
    stderr = keep(stderr, chunk);
  });

  let fatal: unknown = null;
  child.on("message", (raw) => {
    const message = raw as HelperMessage;
    if (!message || typeof message.id !== "number") return;
    opts.handle(message).then(
      (result) => {
        if (child.connected) child.send({ id: message.id, ok: true, result: result ?? null });
      },
      (error: unknown) => {
        // A failure the program cannot fix ends the program; the caller is given it to raise.
        if (error instanceof FatalHelperError) {
          fatal = error.cause;
          child.kill();
          return;
        }
        if (child.connected) child.send({ id: message.id, ok: false, error: error instanceof Error ? error.message : String(error) });
      },
    );
  });

  let timedOut = false;
  const exitCode = await new Promise<number | null>((resolve) => {
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, opts.timeoutMs ?? PROGRAM_TIMEOUT_MS);
    const onAbort = () => child.kill();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    if (opts.signal?.aborted) child.kill();
    child.on("error", (error) => {
      stderr = keep(stderr, `\nThe program could not be started: ${error.message}`);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve(status);
    });
  });
  if (opts.signal?.aborted) throw new Error("The run was cancelled.");
  if (fatal) throw fatal;
  return { exitCode, timedOut, stdout, stderr, seconds: Math.round((Date.now() - started) / 100) / 10 };
}

/** Thrown by a helper handler for a failure the tested model cannot fix. It ends the program and is raised to the run. */
export class FatalHelperError extends Error {
  constructor(public readonly cause: unknown) {
    super("fatal helper error");
    this.name = "FatalHelperError";
  }
}
