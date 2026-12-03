// The media generators: what is asked of them, what is kept, what is counted, and the
// files built from what they make. Nothing here calls a generator: the stand-ins make
// placeholders, and the three real calls are checked against a fetch that answers as
// OpenRouter was measured to answer on 26 November 2026.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import JSZip from "jszip";
import sharp from "sharp";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { avInfo } from "@/compose/av";
import { assertPlacedFilesExist, assertPlatformBuilds, buildComposition } from "@/compose/build";
import { parseComposition } from "@/compose/composition";
import { formatReference, platformFacts } from "@/compose/instructions";
import { createMediaMaker, describeMedia, GeneratorError, mediaTotals, readLedger, settleMediaCosts, type MediaRecord } from "@/generators/media";
import { openRouterBackend, type Backend } from "@/generators/openrouter";
import { generatorSettings, readAspect } from "@/generators/settings";
import { standInBackend } from "@/generators/standIn";
import { readJson } from "@/util";

const LONG = 120_000;
let root = "";
let photo = "";
let notes = "";
let files = new Map<string, string>();

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "bench-generators-"));
  photo = path.join(root, "Photo.png");
  await sharp({ create: { width: 64, height: 64, channels: 3, background: "#c0392b" } }).png().toFile(photo);
  notes = path.join(root, "Notes.txt");
  fs.writeFileSync(notes, "not a picture");
  files = new Map([
    ["photo.png", photo],
    ["notes.txt", notes],
  ]);
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.OPENROUTER_API_KEY;
});

const fresh = (name: string) => fs.mkdtempSync(path.join(root, `${name}-`));

/** The stand-ins, with a count of how often each was really asked. */
function counting(): { backend: Backend; calls: { image: number; video: number; speech: number } } {
  const calls = { image: 0, video: 0, speech: 0 };
  return {
    calls,
    backend: {
      image: (...args) => ((calls.image += 1), standInBackend.image(...args)),
      video: (...args) => ((calls.video += 1), standInBackend.video(...args)),
      speech: (...args) => ((calls.speech += 1), standInBackend.speech(...args)),
    },
  };
}

const compose = (deliverables: unknown[]) => parseComposition(JSON.stringify({ deliverables }), { filesByName: files });

describe("the generator settings", () => {
  it("name the three generators and nothing else: no limit, no resolution, no format of the platform's own", () => {
    expect(generatorSettings()).toEqual({ standIn: true, image: { model: "microsoft/mai-image-2.7" }, video: { model: "alibaba/wan-3.0" }, speech: { model: "elevenlabs/eleven-v4" } });
    process.env.OPENROUTER_API_KEY = "sk-or-not-a-real-key";
    expect(generatorSettings().standIn).toBe(false);
  });

  it("reads a shape however it is written", () => {
    expect(readAspect("16x9")).toBe("16:9");
    expect(readAspect(" 4 / 3 ")).toBe("4:3");
    expect(readAspect("wide")).toBeNull();
  });

  it("are told to the model as what each generator offers, with no limit and no default of the platform's", () => {
    const text = platformFacts();
    expect(text).toMatch(/pictures by Microsoft MAI-Image-2\.7, video clips by Alibaba WAN 3\.0, speech by ElevenLabs Eleven v4/);
    expect(text).toMatch(/A field you leave out is not sent, and the generator decides it/);
    expect(text).toMatch(/"resolution" is one of 480p, 720p, 1080p/);
    expect(text).toMatch(/"voice" is needed/);
    expect(text).toMatch(/There is no music or sound-effect generator/);
    expect(text).toMatch(/it always has a sound track/);
    const whole = formatReference();
    expect(whole).not.toMatch(/at most|limit for one task|counted over all|allowed/i);
    expect(whole).not.toMatch(/\bdefault (13|28|16|contain|white|black|speech|george|5 seconds)/i);
    expect(whole).toMatch(/The platform fills in no other field/);
  });
});

describe("generated media for one task", () => {
  it(
    "is made once, used again without a second call, and made again only when the request changes",
    async () => {
      const dir = fresh("once");
      const { backend, calls } = counting();
      const maker = createMediaMaker({ dir, settings: generatorSettings(), backend });
      const ask = { prompt: "A red apple", aspect: "1:1", background: null, references: [photo] };

      // The trial build of turn 1 makes it; the real build of turn 1 finds it.
      const first = await maker.image(ask, { turn: 1, where: "a.png: its source", trial: true });
      const again = await maker.image(ask, { turn: 1, where: "a.png: its source" });
      expect(again).toBe(first);
      expect(calls.image).toBe(1);
      expect(readLedger(dir)).toHaveLength(1);

      // Turn 2 leaves it alone: the trial writes nothing, the build records one reuse, a second use in the same turn none.
      await maker.image(ask, { turn: 2, where: "a.png: its source", trial: true });
      await maker.image(ask, { turn: 2, where: "a.png: its source" });
      await maker.image(ask, { turn: 2, where: "deck.pptx: slide 1 image" });
      expect(calls.image).toBe(1);
      expect(readLedger(dir).map((row) => [row.turn, row.reused, row.costUsd])).toEqual([
        [1, false, 0],
        [2, true, 0],
      ]);

      // Another prompt, another shape and another reference file are each a new item.
      await maker.image({ ...ask, prompt: "A green apple" }, { turn: 2, where: "a.png: its source" });
      await maker.image({ ...ask, aspect: "16:9" }, { turn: 2, where: "a.png: its source" });
      const other = path.join(dir, "..", "other.png");
      await sharp({ create: { width: 8, height: 8, channels: 3, background: "#000000" } }).png().toFile(other);
      await maker.image({ ...ask, references: [other] }, { turn: 2, where: "a.png: its source" });
      expect(calls.image).toBe(4);

      const record = readJson<MediaRecord>(path.join(dir, `${path.basename(first, ".png")}.json`))!;
      expect(record).toMatchObject({ kind: "image", generator: "microsoft/mai-image-2.7", units: 1, standIn: true, madeTurn: 1, request: { prompt: "A red apple", aspect: "1:1", references: [{ name: "Photo.png" }] } });
      expect(mediaTotals(dir)).toMatchObject({ made: 4, reused: 1, pictures: 4, videoSeconds: 0, speechChars: 0, costUsd: 0, standIn: true });
      const described = describeMedia(dir)!;
      expect(described.items[0]!.uses).toEqual([
        { turn: 1, where: "a.png: its source", reused: false },
        { turn: 2, where: "a.png: its source", reused: true },
      ]);
      // What each turn made and cost is kept apart, for the run page.
      expect(described.turns).toEqual([
        { turn: 1, made: 1, reused: 0, costUsd: 0, unpriced: 0 },
        { turn: 2, made: 3, reused: 1, costUsd: 0, unpriced: 0 },
      ]);
    },
    LONG,
  );

  it(
    "asks once when the same item is wanted twice at the same moment",
    async () => {
      const dir = fresh("twice");
      const { backend, calls } = counting();
      const maker = createMediaMaker({ dir, settings: generatorSettings(), backend });
      const ask = { text: "One apple, picked this morning.", voice: "sarah", format: "mp3" };
      const [a, b] = await Promise.all([maker.speech(ask, { turn: 1, where: "one" }), maker.speech(ask, { turn: 1, where: "two" })]);
      expect(a).toBe(b);
      expect(calls.speech).toBe(1);
      expect(mediaTotals(dir)).toMatchObject({ made: 1, speechChars: ask.text.length });
    },
    LONG,
  );

  it(
    "sets no limit on how much one task asks for, and sends a generator only what was asked",
    async () => {
      const dir = fresh("no-limit");
      const seen: unknown[] = [];
      const backend: Backend = {
        image: (ask, ...rest) => (seen.push({ aspect: ask.aspect }), standInBackend.image(ask, ...rest)),
        video: (ask, ...rest) => (seen.push({ durationSec: ask.durationSec, aspect: ask.aspect, resolution: ask.resolution }), standInBackend.video(ask, ...rest)),
        speech: (ask, ...rest) => (seen.push({ voice: ask.voice, format: ask.format }), standInBackend.speech(ask, ...rest)),
      };
      const maker = createMediaMaker({ dir, settings: generatorSettings(), backend });
      // Far more than the old limits of 12 pictures and 3,000 characters.
      for (let index = 0; index < 14; index += 1) await maker.image({ prompt: `picture ${index}`, aspect: null, background: null, references: [] }, { turn: 1, where: "a" });
      await maker.speech({ text: "x".repeat(4000), voice: "george", format: null }, { turn: 1, where: "s" });
      // A clip that names nothing: nothing is sent for it, and what came back is measured and kept.
      const clip = await maker.video({ prompt: "an apple", durationSec: null, aspect: null, resolution: null, references: [] }, { turn: 2, where: "v" });
      expect(seen.slice(-2)).toEqual([{ voice: "george", format: null }, { durationSec: null, aspect: null, resolution: null }]);
      expect(seen[0]).toEqual({ aspect: null });
      const totals = mediaTotals(dir);
      expect(totals).toMatchObject({ made: 16, pictures: 14, speechChars: 4000, videoSeconds: 5 });
      const record = describeMedia(dir)!.items.find((item) => item.kind === "video")!;
      expect(record.request).toMatchObject({ duration_sec: null, aspect: null, resolution: null });
      expect(record.result).toMatchObject({ width: 1920, height: 1080 });
      expect(record.settings).toEqual({});
      expect(path.extname(clip)).toBe(".mp4");

      // A clip that names all three is made as asked.
      await maker.video({ prompt: "an apple", durationSec: 2, aspect: "9:16", resolution: "480p", references: [] }, { turn: 2, where: "v" });
      const tall = describeMedia(dir)!.items.at(-1)!;
      expect(tall.request).toMatchObject({ duration_sec: 2, aspect: "9:16", resolution: "480p" });
      expect(tall.result).toMatchObject({ width: 480, height: 854 });
      expect(tall.units).toBe(2);
    },
    LONG,
  );

  it("keeps nothing and counts nothing when the generator fails", async () => {
    const dir = fresh("fails");
    const maker = createMediaMaker({ dir, settings: generatorSettings() });
    const refused = await maker.image({ prompt: "x [stand-in: refuse]", aspect: null, background: null, references: [] }, { turn: 1, where: "a" }).catch((error) => error);
    expect(refused).toBeInstanceOf(GeneratorError);
    expect(refused.kind).toBe("refused");
    const down = await maker.speech({ text: "x [stand-in: outage]", voice: "george", format: null }, { turn: 1, where: "a" }).catch((error) => error);
    expect(down.kind).toBe("platform");
    expect(readLedger(dir)).toEqual([]);
    expect(describeMedia(dir)).toBeNull();
  });
});

describe("files built from generated media", () => {
  it(
    "asks for a generated picture in the shape the model named and no other, and resizes only as the model says",
    async () => {
      const dir = fresh("image");
      const maker = createMediaMaker({ dir: path.join(dir, "media"), settings: generatorSettings() });
      const composition = compose([
        // 4:3 named, and 800 x 600 is that shape: scaled.
        { id: "wide", filename: "wide.jpg", kind: "image", width: 800, height: 600, source: { kind: "generate", prompt: "A red apple", aspect: "4:3", references: ["Photo.png"] } },
        { id: "cut", filename: "cut.png", kind: "image", source: { kind: "generate", prompt: "A red apple, cut out", aspect: "16x9", background: "transparent" } },
        // No shape named: none is sent, whatever size the file is to be.
        { id: "free", filename: "free.png", kind: "image", width: 600, height: 600, source: { kind: "generate", prompt: "A green apple" } },
        // Another shape, with the fit the model chose.
        { id: "crop", filename: "crop.png", kind: "image", width: 400, height: 800, fit: "cover", source: { kind: "generate", prompt: "A green apple" } },
      ]);
      assertPlatformBuilds(composition);
      assertPlacedFilesExist(composition, files);
      const built = await buildComposition({ composition, outDir: path.join(dir, "out"), filesByName: files, media: maker, turn: 1 });
      const sizes = await Promise.all(built.map(async (file) => sharp(file.absPath).metadata().then((meta) => [meta.format, meta.width, meta.height])));
      expect(sizes).toEqual([
        ["jpeg", 800, 600],
        ["png", 1365, 768],
        ["png", 600, 600],
        ["png", 400, 800],
      ]);
      const asked = describeMedia(path.join(dir, "media"))!.items.map((item) => item.request);
      expect(asked).toHaveLength(3);
      expect(asked[0]).toMatchObject({ prompt: "A red apple", aspect: "4:3", background: null, references: [{ name: "Photo.png" }] });
      expect(asked[1]).toMatchObject({ aspect: "16:9", background: "transparent", references: [] });
      expect(asked[2]).toMatchObject({ prompt: "A green apple", aspect: null });

      // Another shape with no fit named: the platform does not choose one.
      const unfit = compose([{ id: "bad", filename: "bad.png", kind: "image", width: 400, height: 800, source: { kind: "generate", prompt: "A green apple" } }]);
      await expect(buildComposition({ composition: unfit, outDir: path.join(dir, "out2"), filesByName: files, media: maker, turn: 1 })).rejects.toThrow(/bad\.png: the picture is 1024 x 1024 pixels and 400 x 800 is asked for, a different shape\. Name "fit"/);
    },
    LONG,
  );

  it(
    "delivers one generated clip as it came, joins clips at the frame and rate named, and removes sound when asked",
    async () => {
      const dir = fresh("video");
      const maker = createMediaMaker({ dir: path.join(dir, "media"), settings: generatorSettings() });
      const clips = [
        { prompt: "An apple turning", duration_sec: 2, aspect: "16:9", resolution: "480p" },
        { prompt: "The apple stops", duration_sec: 3, aspect: "16:9", resolution: "480p", references: ["Photo.png"] },
      ];
      const composition = compose([
        { id: "one", filename: "one.mp4", kind: "video", clips: [clips[0]] },
        { id: "both", filename: "both.mp4", kind: "video", clips },
        { id: "quiet", filename: "quiet.mp4", kind: "video", clips: [{ ...clips[0], end_sec: 1.5 }, { ...clips[1], start_sec: 1, end_sec: 2 }], width: 640, height: 360, fps: 24, audio: "mute" },
      ]);
      assertPlatformBuilds(composition);
      assertPlacedFilesExist(composition, files);
      const built = await buildComposition({ composition, outDir: path.join(dir, "out"), filesByName: files, media: maker, turn: 1 });

      // One generated clip with nothing asked of it is delivered as the generator made it.
      const one = await avInfo(built[0]!.absPath);
      expect(one).toMatchObject({ width: 854, height: 480, hasVideo: true, hasAudio: true });
      expect(one.duration).toBeCloseTo(2, 0);
      const made = describeMedia(path.join(dir, "media"))!;
      expect(fs.readFileSync(built[0]!.absPath).equals(fs.readFileSync(path.join(dir, "media", made.items[0]!.file)))).toBe(true);

      // Clips of one size and one rate need no frame and no fps: the file has theirs.
      const both = await avInfo(built[1]!.absPath);
      expect(both).toMatchObject({ width: 854, height: 480, hasAudio: true, fps: 30 });
      expect(Math.abs(both.duration - 5)).toBeLessThan(0.1);

      // 1.5 s + 1 s at 24 frames a second is exactly 60 frames.
      const quiet = await avInfo(built[2]!.absPath);
      expect(quiet).toMatchObject({ width: 640, height: 360, hasVideo: true, hasAudio: false, fps: 24 });
      expect(Math.abs(quiet.duration - 2.5)).toBeLessThan(0.02);

      // Three files, two clips: each clip was made once, with what was asked and nothing more.
      expect(made.totals).toMatchObject({ made: 2, videoSeconds: 5 });
      expect(made.items.map((item) => item.request)).toMatchObject([
        { duration_sec: 2, aspect: "16:9", resolution: "480p" },
        { duration_sec: 3, resolution: "480p", references: [{ name: "Photo.png" }] },
      ]);
    },
    LONG,
  );

  it(
    "speaks each line in the voice and format named, and joins the lines in order",
    async () => {
      const dir = fresh("audio");
      const maker = createMediaMaker({ dir: path.join(dir, "media"), settings: generatorSettings() });
      const composition = compose([
        {
          id: "line",
          filename: "line.mp3",
          kind: "audio",
          speech: [
            { text: "One apple, picked this morning.", voice: "Sarah", style: "warm", format: "mp3" },
            { text: "And one more for the road, because nobody stops at one.", voice: "george" },
          ],
        },
      ]);
      assertPlatformBuilds(composition);
      const built = await buildComposition({ composition, outDir: path.join(dir, "out"), filesByName: files, media: maker, turn: 1 });
      const info = await avInfo(built[0]!.absPath);
      // The joined file has the sample rate of its first piece: the mp3 line, 44.1 kHz.
      expect(info).toMatchObject({ hasVideo: false, hasAudio: true, sampleRate: 44_100 });
      // Stand-in speech is about sixteen characters a second: 31 and 55 characters.
      expect(Math.abs(info.duration - (31 + 55) / 16)).toBeLessThan(0.4);
      expect(built[0]!.notes?.join(" ")).toMatch(/speech 1: "style" is not used/);
      expect(describeMedia(path.join(dir, "media"))!.items.map((item) => item.request)).toEqual([
        { text: "One apple, picked this morning.", voice: "sarah", format: "mp3" },
        { text: "And one more for the road, because nobody stops at one.", voice: "george", format: null },
      ]);
    },
    LONG,
  );

  it(
    "puts generated files into a site and a deck",
    async () => {
      const dir = fresh("site");
      const maker = createMediaMaker({ dir: path.join(dir, "media"), settings: generatorSettings() });
      const composition = compose([
        {
          id: "site",
          filename: "site.zip",
          kind: "html",
          entry: "index.html",
          files: [{ path: "index.html", content: '<img src="{{asset:hero}}"><video src="{{asset:loop}}"></video><audio src="{{asset:voice}}"></audio>' }],
          assets: [
            { id: "hero", filename: "img/hero.png", source: { kind: "generate", prompt: "A red apple", aspect: "16:9" } },
            { id: "loop", filename: "media/loop.mp4", source: { kind: "generate", prompt: "An apple turning", duration_sec: 2 } },
            { id: "voice", filename: "media/voice.mp3", source: { kind: "generate", prompt: "One apple.", voice: "lily", format: "mp3" } },
          ],
        },
        {
          id: "deck",
          filename: "deck.pptx",
          kind: "pptx",
          width_in: 13.333,
          height_in: 7.5,
          slides: [
            {
              elements: [
                { type: "image", x: 5, y: 5, w: 40, h: 40, source: { kind: "generate", prompt: "A red apple", aspect: "16:9" } },
                { type: "video", x: 50, y: 5, w: 40, h: 40, source: { kind: "generate", prompt: "An apple turning", duration_sec: 2 } },
              ],
            },
          ],
        },
      ]);
      assertPlatformBuilds(composition);
      const built = await buildComposition({ composition, outDir: path.join(dir, "out"), filesByName: files, media: maker, turn: 1 });
      const site = await JSZip.loadAsync(fs.readFileSync(built[0]!.absPath));
      expect(Object.keys(site.files).filter((name) => !name.endsWith("/")).sort()).toEqual(["img/hero.png", "index.html", "media/loop.mp4", "media/voice.mp3"]);
      expect(fs.readFileSync(path.join(built[0]!.folder!, "index.html"), "utf8")).toBe('<img src="img/hero.png"><video src="media/loop.mp4"></video><audio src="media/voice.mp3"></audio>');
      const deck = await JSZip.loadAsync(fs.readFileSync(built[1]!.absPath));
      const media = Object.keys(deck.files).filter((name) => name.startsWith("ppt/media/"));
      expect(media.some((name) => name.endsWith(".mp4"))).toBe(true);
      expect(media.some((name) => name.endsWith(".png"))).toBe(true);
      // The deck used the picture and the clip the site had already asked for.
      expect(describeMedia(path.join(dir, "media"))!.totals).toMatchObject({ made: 3, pictures: 1, videoSeconds: 2, speechChars: 10 });
    },
    LONG,
  );

  it("refuses, before anything is made, what a generator cannot make, and asks for the one field it cannot do without", async () => {
    const video = (clip: object) => () => assertPlatformBuilds(compose([{ id: "v", filename: "v.mp4", kind: "video", clips: [clip] }]));
    expect(video({ prompt: "x", duration_sec: 1.5 })).toThrow(/v\.mp4: clip 1: the video generator makes clips of a whole number of seconds from 2 to 30\. duration_sec 1\.5 is not one/);
    expect(video({ prompt: "x", duration_sec: 31 })).toThrow(/duration_sec 31 is not one/);
    expect(video({ prompt: "x", aspect: "5:4" })).toThrow(/the video generator makes these shapes: 16:9, 9:16, 1:1, 4:3, 3:4, 21:9\. "5:4" is not one of them/);
    expect(video({ prompt: "x", resolution: "4k" })).toThrow(/the video generator makes these resolutions: 480p, 720p, 1080p\. "4k" is not one of them/);
    // Nothing named is not an error: the generator decides.
    expect(video({ prompt: "x" })).not.toThrow();
    expect(video({ prompt: "x", references: Array(9).fill("Photo.png") })).not.toThrow();
    const picture = (source: object) => () => assertPlatformBuilds(compose([{ id: "p", filename: "p.png", kind: "image", source: { kind: "generate", ...source } }]));
    expect(picture({ prompt: "x", aspect: "21:9" })).toThrow(/the picture generator makes these shapes: .*"21:9" is not one of them/);
    expect(picture({ prompt: "x" })).not.toThrow();
    const sound = (item: object) => () => assertPlatformBuilds(compose([{ id: "a", filename: "a.mp3", kind: "audio", ...item }]));
    expect(sound({ speech: [{ text: "Hello", voice: "morgan" }] })).toThrow(/speech 1: the speech generator has these voices: george, sarah, .*"morgan" is not one of them/);
    expect(sound({ speech: [{ text: "Hello" }] })).toThrow(/a\.mp3: speech 1 needs "voice": the speech generator does not speak without one\. Its voices: george, sarah/);
    expect(sound({ speech: [{ text: "Hello", voice: "george", format: "flac" }] })).toThrow(/answers in these formats: mp3, pcm\. "flac" is not one of them/);
    expect(sound({ speech: [{ text: "x".repeat(10_001), voice: "george" }] })).not.toThrow();
    expect(sound({ music: { prompt: "soft piano" } })).toThrow(/There is no music or sound-effect generator/);
    expect(sound({ speech: [{ text: "Hello", voice: "george" }], music: { file: "Photo.png" } })).toThrow(/"music" needs "until": "speech", "music" or "longest"/);

    const reference = compose([{ id: "p", filename: "p.png", kind: "image", source: { kind: "generate", prompt: "x", references: ["Notes.txt"] } }]);
    expect(() => assertPlacedFilesExist(reference, files)).toThrow(/its source uses as a reference "Notes\.txt", which is not a picture/);
    const missing = compose([{ id: "v", filename: "v.mp4", kind: "video", clips: [{ prompt: "x", references: ["Nope.png"] }] }]);
    expect(() => assertPlacedFilesExist(missing, files)).toThrow(/clip 1 uses as a reference "Nope\.png", which does not match an attached filename/);

    const plain = compose([{ id: "p", filename: "p.png", kind: "image", source: { kind: "generate", prompt: "x" } }]);
    await expect(buildComposition({ composition: plain, outDir: fresh("none"), filesByName: files })).rejects.toThrow(/generated media was asked for, and this build was given no generator/);
  });
});

describe("the three calls to OpenRouter", () => {
  const KEY = "sk-or-v1-0123456789abcdef0123456789abcdef-NOTREAL";
  type Seen = { url: string; method: string; body: Record<string, unknown> | null; auth: string | null };

  function answer(routes: (seen: Seen) => Response | Promise<Response>): Seen[] {
    const seen: Seen[] = [];
    process.env.OPENROUTER_API_KEY = KEY;
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      const row: Seen = { url: String(url), method: init?.method ?? "GET", body: typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null, auth: new Headers(init?.headers).get("authorization") };
      seen.push(row);
      return routes(row);
    });
    return seen;
  }
  const json = (value: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...headers } });

  it("asks for a picture with its shape, background and references, and reads the price from the answer", async () => {
    const png = await sharp({ create: { width: 16, height: 9, channels: 4, background: { r: 200, g: 0, b: 0, alpha: 0.5 } } }).png().toBuffer();
    const seen = answer(() => json({ data: [{ b64_json: png.toString("base64"), media_type: "image/png" }], usage: { cost: 0.043 } }, 200, { "x-generation-id": "gen-1" }));
    const dest = path.join(fresh("or-image"), "image-abc");
    const made = await openRouterBackend.image({ prompt: "A red apple", aspect: "16:9", background: "transparent", references: [{ absPath: photo, mime: "image/png" }] }, dest);
    expect(made).toMatchObject({ ext: ".png", costUsd: 0.043, costSource: "reported", generationId: "gen-1" });
    expect(fs.readFileSync(`${dest}.png`).equals(png)).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ url: "https://openrouter.ai/api/v1/images", method: "POST", auth: `Bearer ${KEY}` });
    expect(seen[0]!.body).toMatchObject({ model: "microsoft/mai-image-2.7", prompt: "A red apple", aspect_ratio: "16:9", background: "transparent", output_format: "png" });
    const refs = seen[0]!.body!.input_references as { type: string; image_url: { url: string } }[];
    expect(refs).toHaveLength(1);
    expect(refs[0]!.image_url.url.startsWith("data:image/png;base64,")).toBe(true);
  });

  it("tells a refused request from a fault of the platform, and never repeats the key", async () => {
    answer(() => json({ error: { message: `Request blocked by content policy for key ${KEY}` } }, 400));
    const refused = await openRouterBackend.image({ prompt: "x", aspect: null, background: null, references: [] }, path.join(fresh("or-refused"), "x")).catch((error) => error);
    expect(refused).toBeInstanceOf(GeneratorError);
    expect(refused).toMatchObject({ kind: "refused", status: 400 });
    expect(refused.message).toMatch(/The picture generator would not make this: Request blocked by content policy/);
    expect(refused.message).not.toContain(KEY);

    const paid = answer(() => json({ error: { message: "Insufficient credits" } }, 402));
    const broke = await openRouterBackend.speech({ text: "Hello", voice: "george", format: "mp3" }, path.join(fresh("or-credit"), "x")).catch((error) => error);
    expect(broke).toMatchObject({ kind: "platform", status: 402 });
    expect(broke.message).toMatch(/no credit for the speech generator/);
    expect(paid).toHaveLength(1);

    // A bad value that is not about content is the platform's own mistake, not a refusal.
    answer(() => json({ error: { message: "duration must be an integer" } }, 400));
    const wrong = await openRouterBackend.video({ prompt: "x", durationSec: 2, aspect: "16:9", resolution: "720p", references: [] }, path.join(fresh("or-bad"), "x.mp4")).catch((error) => error);
    expect(wrong).toMatchObject({ kind: "platform", status: 400 });

    delete process.env.OPENROUTER_API_KEY;
    const none = await openRouterBackend.image({ prompt: "x", aspect: null, background: null, references: [] }, path.join(fresh("or-nokey"), "x")).catch((error) => error);
    expect(none).toMatchObject({ kind: "platform" });
    expect(none.message).toMatch(/no OpenRouter key/);
  });

  it(
    "starts a video job once, waits for it, fetches the file and reads the price from the finished job",
    async () => {
      const clip = Buffer.alloc(4096, 7);
      let polls = 0;
      const seen = answer((row) => {
        if (row.method === "POST") return json({ id: "job-1", polling_url: "https://openrouter.ai/api/v1/videos/job-1", status: "pending" }, 202);
        if (row.url.endsWith("/content?index=0")) return new Response(clip, { status: 200, headers: { "content-type": "video/mp4" } });
        polls += 1;
        return polls === 1 ? json({ id: "job-1", status: "in_progress" }) : json({ id: "job-1", status: "completed", usage: { cost: 0.15 } });
      });
      const dest = path.join(fresh("or-video"), "video-abc.mp4");
      const status: string[] = [];
      const made = await openRouterBackend.video({ prompt: "An apple turning", durationSec: 2, aspect: "16:9", resolution: "720p", references: [] }, dest, undefined, (text) => status.push(text));
      expect(made).toMatchObject({ costUsd: 0.15, costSource: "reported", generationId: "job-1" });
      expect(fs.readFileSync(dest).equals(clip)).toBe(true);
      expect(seen.filter((row) => row.method === "POST")).toHaveLength(1);
      expect(seen[0]!.body).toEqual({ model: "alibaba/wan-3.0", prompt: "An apple turning", duration: 2, resolution: "720p", aspect_ratio: "16:9" });
      expect(polls).toBe(2);
      expect(status[0]).toMatch(/^in_progress, \d+s$/);
    },
    LONG,
  );

  it(
    "reports a video job that failed for its content as refused",
    async () => {
      answer((row) => (row.method === "POST" ? json({ id: "job-2", status: "pending" }, 202) : json({ id: "job-2", status: "failed", error: "The prompt was flagged by the safety system" })));
      const failed = await openRouterBackend.video({ prompt: "x", durationSec: 2, aspect: "16:9", resolution: "720p", references: [] }, path.join(fresh("or-video-failed"), "x.mp4")).catch((error) => error);
      expect(failed).toMatchObject({ kind: "refused" });
      expect(failed.message).toMatch(/job failed: The prompt was flagged by the safety system/);
    },
    LONG,
  );

  it(
    "saves speech with a worked-out price, and replaces it with the one in OpenRouter's record before the task is scored",
    async () => {
      const sound = Buffer.alloc(2048, 3);
      let ready = false;
      const seen = answer((row) => {
        if (row.method === "POST") return new Response(sound, { status: 200, headers: { "content-type": "audio/mpeg", "x-generation-id": "gen-9" } });
        return ready ? json({ data: { total_cost: 0.0031 } }) : json({ error: { message: "Generation not found" } }, 404);
      });
      const dir = fresh("or-speech");
      const settings = { ...generatorSettings(), standIn: false };
      const maker = createMediaMaker({ dir, settings });
      const file = await maker.speech({ text: "One apple, picked this morning.", voice: "sarah", format: "mp3" }, { turn: 1, where: "line.mp3: speech 1" });
      expect(fs.readFileSync(file).equals(sound)).toBe(true);
      expect(seen).toHaveLength(1);
      expect(seen[0]!.body).toEqual({ model: "elevenlabs/eleven-v4", input: "One apple, picked this morning.", voice: "sarah", response_format: "mp3" });
      // 31 characters at the listed $0.00008 each, marked as worked out.
      expect(describeMedia(dir)!.items[0]).toMatchObject({ costUsd: 0.00248, costSource: "computed", generationId: "gen-9", standIn: false });
      expect(mediaTotals(dir)).toMatchObject({ costUsd: 0.00248, workedOut: 1 });

      // The record is not there yet: nothing changes. Once it is, the recorded price replaces the worked-out one.
      expect(await settleMediaCosts(dir)).toBe(0);
      ready = true;
      expect(await settleMediaCosts(dir)).toBe(1);
      expect(seen.at(-1)!.url).toBe("https://openrouter.ai/api/v1/generation?id=gen-9");
      expect(describeMedia(dir)!.items[0]).toMatchObject({ costUsd: 0.0031, costSource: "reported" });
      expect(mediaTotals(dir)).toMatchObject({ costUsd: 0.0031, workedOut: 0 });
      // Settled once: it is not asked for again.
      const asked = seen.length;
      expect(await settleMediaCosts(dir)).toBe(0);
      expect(seen).toHaveLength(asked);
    },
    LONG,
  );
});
