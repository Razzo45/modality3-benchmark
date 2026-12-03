/**
 * Generated media for one task of one run: made once, kept, counted and priced.
 *
 *   <task folder>/media/<kind>-<hash>.<ext>    the file
 *   <task folder>/media/<kind>-<hash>.json     what was asked for and what it cost
 *   <task folder>/media/ledger.jsonl           one line each time an item is made, and each later turn that reuses it
 *
 * The hash covers the generator, its settings and everything asked for (the prompt,
 * the shape, the length, the voice, the bytes of each reference picture). A later turn
 * that leaves an item alone gets the same file again and nothing is paid twice.
 *
 * Nothing here limits how much a task may ask for, and nothing is added to a request:
 * a field the tested model left out is not sent, and the generator decides it.
 */
import fs from "node:fs";
import path from "node:path";
import { probe } from "@/media/ffmpeg";
import { convertImage, sniffImage } from "@/media/imageFormat";
import { appendLine, readJson, readLines, sha256, writeJson } from "@/util";
import { GeneratorError, openRouterBackend, recordedCost, type Backend, type Made, type ReferencePicture } from "./openrouter";
import { IMAGE_GENERATOR, SPEECH_GENERATOR, VIDEO_GENERATOR, type GeneratorSettings } from "./settings";
import { standInBackend } from "./standIn";

export type MediaKind = "image" | "video" | "speech";

/** Where an item is used: the turn, and the file and place in words. */
export interface MediaUse {
  turn: number;
  where: string;
  /** True while a reply is only being tried out. An item made then is paid for and recorded; a reuse is recorded only when the turn's files are really built. */
  trial?: boolean;
}

export interface ImageAsk {
  prompt: string;
  /** One of the generator's shapes, or null for the generator's own choice. */
  aspect: string | null;
  background: "transparent" | "opaque" | null;
  /** Attached pictures, as paths on disk. */
  references: string[];
}

/** A field that is null was left out by the model: it is not sent, and the generator decides. */
export interface VideoAsk {
  prompt: string;
  durationSec: number | null;
  aspect: string | null;
  resolution: string | null;
  references: string[];
}

export interface SpeechAsk {
  text: string;
  voice: string;
  /** "mp3" or "pcm", or null when the model named none. */
  format: string | null;
}

export interface MediaRecord {
  key: string;
  kind: MediaKind;
  /** File name inside the media folder. */
  file: string;
  generator: string;
  settings: Record<string, string>;
  request: Record<string, unknown>;
  /** How much was made: seconds of video (as asked for, or as measured when no length was asked for), one picture, characters of speech. */
  units: number;
  /** For a clip: the frame size and length of the file the generator returned. */
  result?: { width: number; height: number; durationSec: number };
  bytes: number;
  sha256: string;
  costUsd: number | null;
  costSource: Made["costSource"];
  generationId: string | null;
  latencyMs: number;
  standIn: boolean;
  madeAt: string;
  madeTurn: number;
}

export interface LedgerRow {
  at: string;
  turn: number;
  where: string;
  key: string;
  kind: MediaKind;
  file: string;
  /** True when the file came from an earlier turn and nothing was paid. */
  reused: boolean;
  units: number;
  costUsd: number | null;
  costSource: Made["costSource"];
  standIn: boolean;
}

type MediaWant = { kind: "image"; ask: ImageAsk } | { kind: "video"; ask: VideoAsk } | { kind: "speech"; ask: SpeechAsk };

/** One thing to generate, with where it is used. */
export type MediaAsk = MediaWant & { where: string };

export interface MediaMaker {
  readonly settings: GeneratorSettings;
  image(ask: ImageAsk, use: MediaUse): Promise<string>;
  video(ask: VideoAsk, use: MediaUse): Promise<string>;
  speech(ask: SpeechAsk, use: MediaUse): Promise<string>;
}

const MIME: Record<string, string> = { png: "image/png", jpeg: "image/jpeg", webp: "image/webp" };

/** A reference picture as the generators take it: png, jpg or webp as it is, a gif or an svg drawn to png first. */
async function referencePicture(absPath: string, workDir: string): Promise<ReferencePicture> {
  const bytes = fs.readFileSync(absPath);
  const format = sniffImage(bytes);
  if (!format) throw new Error(`reference "${path.basename(absPath)}" is not a picture (png, jpg, webp, gif, svg)`);
  const mime = MIME[format];
  if (mime) return { absPath, mime };
  const dest = path.join(workDir, `ref-${sha256(bytes).slice(0, 16)}.png`);
  if (!fs.existsSync(dest)) {
    fs.mkdirSync(workDir, { recursive: true });
    await convertImage(absPath, dest, "png");
  }
  return { absPath: dest, mime: "image/png" };
}

const EXT: Record<MediaKind, string> = { image: ".png", video: ".mp4", speech: ".mp3" };

/** The frame size and length of a clip, as measured. */
async function clipFacts(file: string): Promise<{ width: number; height: number; durationSec: number } | null> {
  const data = await probe(file).catch(() => null);
  const video = data?.streams?.find((stream) => stream.codec_type === "video");
  if (!video?.width || !video.height) return null;
  return { width: video.width, height: video.height, durationSec: Number(data?.format?.duration) || Number(video.duration) || 0 };
}

export function ledgerFile(dir: string): string {
  return path.join(dir, "ledger.jsonl");
}

export function readLedger(dir: string): LedgerRow[] {
  return readLines<LedgerRow>(ledgerFile(dir));
}

const recordOf = (dir: string, row: Pick<LedgerRow, "kind" | "key">) => readJson<MediaRecord>(path.join(dir, `${row.kind}-${row.key}.json`));

/**
 * Replace a price that was worked out, or is missing, with the one in OpenRouter's own
 * record of the call, for every item that has such a record. The item's own file is
 * rewritten; the ledger line keeps what was known when the item was made. Returns how
 * many prices changed source.
 */
export async function settleMediaCosts(dir: string, signal?: AbortSignal, lookup: (generationId: string, signal?: AbortSignal) => Promise<number | null> = recordedCost): Promise<number> {
  let settled = 0;
  for (const row of readLedger(dir)) {
    if (row.reused || row.standIn) continue;
    const record = recordOf(dir, row);
    // Only speech answers carry the id of such a record; a picture and a clip report their price themselves.
    if (!record || record.costSource === "reported" || record.kind !== "speech" || !record.generationId) continue;
    const cost = await lookup(record.generationId, signal);
    if (cost === null) continue;
    writeJson(path.join(dir, `${row.kind}-${row.key}.json`), { ...record, costUsd: cost, costSource: "reported" } satisfies MediaRecord);
    settled += 1;
  }
  return settled;
}

/** Totals for a task: what was made, what was reused, and what it cost. */
export function mediaTotals(dir: string) {
  const rows = readLedger(dir);
  const made = rows.filter((row) => !row.reused);
  // The item's own record has the settled price; the ledger line has the one known when it was made.
  const costs = made.map((row) => (recordOf(dir, row) ?? row).costUsd).filter((value): value is number => typeof value === "number");
  const units = (kind: MediaKind) => made.filter((row) => row.kind === kind).reduce((sum, row) => sum + row.units, 0);
  return {
    made: made.length,
    reused: rows.length - made.length,
    pictures: units("image"),
    videoSeconds: units("video"),
    speechChars: units("speech"),
    /** Null when something was made and no price came back for any of it. */
    costUsd: costs.length ? Math.round(costs.reduce((sum, value) => sum + value, 0) * 1e6) / 1e6 : made.length ? null : 0,
    unpriced: made.length - costs.length,
    /** Items whose price is the listed price times what was asked for, because OpenRouter's record of the call had not arrived. */
    workedOut: made.filter((row) => (recordOf(dir, row) ?? row).costSource === "computed" && !row.standIn).length,
    standIn: made.some((row) => row.standIn),
  };
}

export type MediaTotals = ReturnType<typeof mediaTotals>;

export interface MediaItem extends MediaRecord {
  /** Every place the item was used, by turn. The first is where it was made. */
  uses: { turn: number; where: string; reused: boolean }[];
}

export interface MediaTurn {
  turn: number;
  /** Items made in this turn, and items from an earlier turn used again. */
  made: number;
  reused: number;
  /** What the items made in this turn cost. Null when none of them has a price. */
  costUsd: number | null;
  unpriced: number;
}

/** What each turn made and what it cost, in turn order. A turn that made and reused nothing is not listed. */
export function mediaByTurn(dir: string): MediaTurn[] {
  const turns = new Map<number, MediaTurn>();
  for (const row of readLedger(dir)) {
    const turn = turns.get(row.turn) ?? { turn: row.turn, made: 0, reused: 0, costUsd: null, unpriced: 0 };
    turns.set(row.turn, turn);
    if (row.reused) {
      turn.reused += 1;
      continue;
    }
    turn.made += 1;
    const cost = (recordOf(dir, row) ?? row).costUsd;
    if (typeof cost === "number") turn.costUsd = Math.round(((turn.costUsd ?? 0) + cost) * 1e6) / 1e6;
    else turn.unpriced += 1;
  }
  return [...turns.values()].sort((a, b) => a.turn - b.turn);
}

/** Everything generated for a task, in the order it was made, with where each item was used, and the cost of each turn. */
export function describeMedia(dir: string): { items: MediaItem[]; totals: MediaTotals; turns: MediaTurn[] } | null {
  const rows = readLedger(dir);
  if (!rows.length) return null;
  const items: MediaItem[] = [];
  for (const row of rows) {
    let item = items.find((one) => one.key === row.key);
    if (!item) {
      const record = readJson<MediaRecord>(path.join(dir, `${row.kind}-${row.key}.json`));
      if (!record) continue;
      item = { ...record, uses: [] };
      items.push(item);
    }
    item.uses.push({ turn: row.turn, where: row.where, reused: row.reused });
  }
  return { items, totals: mediaTotals(dir), turns: mediaByTurn(dir) };
}

export function createMediaMaker(opts: { dir: string; settings: GeneratorSettings; signal?: AbortSignal; backend?: Backend; onStatus?: (text: string) => void }): MediaMaker {
  const { dir, settings } = opts;
  const backend = opts.backend ?? (settings.standIn ? standInBackend : openRouterBackend);
  const inFlight = new Map<string, Promise<MediaRecord>>();

  function log(record: MediaRecord, use: MediaUse, reused: boolean): void {
    appendLine(ledgerFile(dir), {
      at: new Date().toISOString(),
      turn: use.turn,
      where: use.where,
      key: record.key,
      kind: record.kind,
      file: record.file,
      reused,
      units: record.units,
      costUsd: reused ? 0 : record.costUsd,
      costSource: record.costSource,
      standIn: record.standIn,
    } satisfies LedgerRow);
  }

  const referenceFacts = (paths: string[]) => paths.map((abs) => ({ name: path.basename(abs), sha256: sha256(fs.readFileSync(abs)) }));

  /** What identifies an item: the generator, its settings and everything asked of it. */
  function spec(one: MediaWant): { kind: MediaKind; generator: string; generatorSettings: Record<string, string>; request: Record<string, unknown>; units: number; key: string } {
    const made: { generator: string; generatorSettings: Record<string, string>; request: Record<string, unknown>; units: number } =
      one.kind === "image"
        ? { generator: IMAGE_GENERATOR.model, generatorSettings: {}, request: { prompt: one.ask.prompt, aspect: one.ask.aspect, background: one.ask.background, references: referenceFacts(one.ask.references) }, units: 1 }
        : one.kind === "video"
          ? { generator: VIDEO_GENERATOR.model, generatorSettings: {}, request: { prompt: one.ask.prompt, duration_sec: one.ask.durationSec, aspect: one.ask.aspect, resolution: one.ask.resolution, references: referenceFacts(one.ask.references) }, units: one.ask.durationSec ?? 0 }
          : { generator: SPEECH_GENERATOR.model, generatorSettings: {}, request: { text: one.ask.text, voice: one.ask.voice, format: one.ask.format }, units: one.ask.text.length };
    const key = sha256(JSON.stringify({ v: 2, kind: one.kind, generator: made.generator, settings: made.generatorSettings, request: made.request, standIn: settings.standIn })).slice(0, 24);
    return { kind: one.kind, ...made, key };
  }

  async function obtain(one: MediaWant, use: MediaUse, make: (dest: string) => Promise<Made & { ext?: string }>): Promise<string> {
    const { kind, generator, generatorSettings, request, units, key } = spec(one);
    const stem = `${kind}-${key}`;
    const recordFile = path.join(dir, `${stem}.json`);
    const saved = readJson<MediaRecord>(recordFile);
    if (saved && fs.existsSync(path.join(dir, saved.file))) {
      // Used again in a later turn: no call, no cost, and the reuse is on record once per turn.
      const seen = use.trial || readLedger(dir).some((row) => row.key === key && row.turn === use.turn);
      if (!seen) log(saved, use, true);
      return path.join(dir, saved.file);
    }
    const running = inFlight.get(key);
    if (running) return path.join(dir, (await running).file);

    const work = (async (): Promise<MediaRecord> => {
      fs.mkdirSync(dir, { recursive: true });
      // A picture and a spoken line come back in a format the answer names, so the backend adds the extension.
      const made = await make(path.join(dir, kind === "video" ? `${stem}${EXT[kind]}` : stem));
      const file = `${stem}${made.ext ?? EXT[kind]}`;
      const bytes = fs.readFileSync(path.join(dir, file));
      const result = kind === "video" ? await clipFacts(path.join(dir, file)) : null;
      const record: MediaRecord = {
        key,
        kind,
        file,
        generator,
        settings: generatorSettings,
        request,
        // A clip whose length the model left to the generator is counted at the length it came back with.
        units: kind === "video" && !units && result ? Math.round(result.durationSec * 100) / 100 : units,
        ...(result ? { result } : {}),
        bytes: bytes.byteLength,
        sha256: sha256(bytes),
        costUsd: made.costUsd,
        costSource: made.costSource,
        generationId: made.generationId,
        latencyMs: made.latencyMs,
        standIn: settings.standIn,
        madeAt: new Date().toISOString(),
        madeTurn: use.turn,
      };
      writeJson(recordFile, record);
      log(record, use, false);
      return record;
    })();
    inFlight.set(key, work);
    try {
      return path.join(dir, (await work).file);
    } finally {
      inFlight.delete(key);
    }
  }

  const referenced = async (paths: string[]) => {
    const pictures: ReferencePicture[] = [];
    for (const abs of paths) pictures.push(await referencePicture(abs, path.join(dir, ".refs")));
    return pictures;
  };

  return {
    settings,
    async image(ask, use) {
      return obtain({ kind: "image", ask }, use, async (dest) => backend.image({ prompt: ask.prompt, aspect: ask.aspect, background: ask.background, references: await referenced(ask.references) }, dest, opts.signal));
    },
    async video(ask, use) {
      return obtain({ kind: "video", ask }, use, async (dest) =>
        backend.video({ prompt: ask.prompt, durationSec: ask.durationSec, aspect: ask.aspect, resolution: ask.resolution, references: await referenced(ask.references) }, dest, opts.signal, (text) => opts.onStatus?.(`${use.where}: ${text}`)),
      );
    },
    async speech(ask, use) {
      return obtain({ kind: "speech", ask }, use, (dest) => backend.speech({ text: ask.text, voice: ask.voice, format: ask.format }, dest, opts.signal));
    },
  };
}

export { GeneratorError };
