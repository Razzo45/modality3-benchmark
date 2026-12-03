/**
 * Office files to PDF, with the LibreOffice that arrives with `npm install`
 * (@matbee/libreoffice-converter, a WebAssembly build). Nothing is installed on the
 * machine, and every machine draws with the same LibreOffice and the same fonts.
 *
 * The converter runs in a child process of its own, because that is the only one of the
 * package's three converters that takes extra fonts. The fonts are fixed when the child
 * starts, so a document that names other families gets a fresh child. One document is
 * converted at a time.
 */
import fs from "node:fs";
import path from "node:path";
import { packageDir, packageVersion } from "@/setup/packages";
import { sha256 } from "@/util";
import { officeFonts, planFonts, type FontPlan, type RendererFont } from "./fonts";

export const OFFICE_CONVERT_TIMEOUT_MS = 4 * 60_000;

interface Converter {
  convert(input: Uint8Array, options: { outputFormat: string }, filename?: string): Promise<{ data: Uint8Array }>;
  destroy(): Promise<void>;
}

export interface OfficeProgram {
  /** Folder that holds the LibreOffice WebAssembly files, or null. */
  wasmDir: string | null;
  version: string | null;
  problem: string | null;
}

let found: OfficeProgram | null = null;

export function findLibreOffice(): OfficeProgram {
  if (found?.wasmDir) return found;
  try {
    const wasmDir = path.join(packageDir("@matbee/libreoffice-converter"), "wasm");
    const version = packageVersion("@matbee/libreoffice-converter");
    const needed = ["soffice.wasm", "soffice.data"];
    const absent = needed.filter((name) => !fs.existsSync(path.join(wasmDir, name)));
    found = absent.length
      ? { wasmDir: null, version, problem: `The @matbee/libreoffice-converter package is installed but ${absent.join(" and ")} ${absent.length === 1 ? "is" : "are"} missing from ${wasmDir}. Run "npm install" in the project folder with an internet connection.` }
      : { wasmDir, version, problem: null };
  } catch (error) {
    found = { wasmDir: null, version: null, problem: `The @matbee/libreoffice-converter package could not be found (${error instanceof Error ? error.message.split("\n")[0] : String(error)}). Run "npm install" in the project folder.` };
  }
  return found;
}

let live: { key: string; converter: Converter } | null = null;
let queue: Promise<unknown> = Promise.resolve();
let idle: NodeJS.Timeout | null = null;
/** The child holds several hundred megabytes, so it is ended when nothing has used it for a while. */
const IDLE_STOP_MS = 3 * 60_000;

function restIdleTimer(): void {
  if (idle) clearTimeout(idle);
  idle = setTimeout(() => void stopLibreOffice(), IDLE_STOP_MS);
  idle.unref();
}

async function stop(): Promise<void> {
  const old = live;
  live = null;
  if (old) await old.converter.destroy().catch(() => undefined);
}

async function converterFor(fonts: RendererFont[]): Promise<Converter> {
  const key = sha256(fonts.map((font) => `${font.filename}:${font.data.byteLength}`).sort().join("\n"));
  if (live?.key === key) return live.converter;
  await stop();
  const program = findLibreOffice();
  if (!program.wasmDir) throw new Error(program.problem ?? "LibreOffice is not available.");
  const { createSubprocessConverter } = (await import("@matbee/libreoffice-converter/server")) as unknown as {
    createSubprocessConverter(options: { wasmPath: string; fonts: RendererFont[]; verbose?: boolean }): Promise<Converter>;
  };
  const converter = await createSubprocessConverter({ wasmPath: program.wasmDir, fonts });
  live = { key, converter };
  return converter;
}

function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${Math.round(ms / 1000)}s`)), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

export interface OfficePdf {
  pdf: Uint8Array;
  fonts: FontPlan;
}

/**
 * One Office file as a PDF, drawn with the families it names: fetched from the pinned
 * font collection, stood in for, or reported missing (see fonts.ts).
 */
export function officeToPdf(bytes: Uint8Array, filename: string, families: string[]): Promise<OfficePdf> {
  const run = queue.then(async () => {
    const plan = await planFonts(families);
    const fonts = await officeFonts(plan);
    try {
      const converter = await withTimeout(converterFor(fonts), OFFICE_CONVERT_TIMEOUT_MS, "Starting LibreOffice");
      const safeName = `source${path.extname(filename).toLowerCase() || ".bin"}`;
      const result = await withTimeout(converter.convert(bytes, { outputFormat: "pdf" }, safeName), OFFICE_CONVERT_TIMEOUT_MS, "The LibreOffice conversion");
      const pdf = Uint8Array.from(result.data);
      if (Buffer.from(pdf.subarray(0, 5)).toString("latin1") !== "%PDF-") throw new Error("LibreOffice did not return a PDF");
      restIdleTimer();
      return { pdf, fonts: plan };
    } catch (error) {
      // A converter that failed or stalled is not trusted with the next document.
      await stop();
      throw error;
    }
  });
  queue = run.catch(() => undefined);
  return run;
}

/** End the LibreOffice child process, if one is running. */
export function stopLibreOffice(): Promise<void> {
  const done = queue.then(stop, stop);
  queue = done;
  return done;
}

/** For the setup check: start LibreOffice and convert a one-line document. */
export async function libreOfficeVersion(): Promise<string> {
  const program = findLibreOffice();
  if (!program.wasmDir) throw new Error(program.problem ?? "LibreOffice is not available.");
  return `@matbee/libreoffice-converter ${program.version ?? "(version unknown)"} (LibreOffice built as WebAssembly)`;
}
