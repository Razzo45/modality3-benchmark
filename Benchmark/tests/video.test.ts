// Cutting a video from clips, taking a frame from one, and drawing a picture larger than
// the browser photographs in one piece. Made with the ffmpeg and the browser that arrive
// with npm install; nothing is fetched and no generator is called.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import { avInfo } from "@/compose/av";
import { assertPlacedFilesExist, assertPlatformBuilds, buildComposition, type BuiltFile } from "@/compose/build";
import { checkComposition } from "@/compose/composition";
import { ffmpeg } from "@/media/ffmpeg";
import { drawSvg } from "@/media/svgDraw";

const TMP = path.join(process.cwd(), ".test-tmp", "video");
const LONG = 240_000;
const files = new Map<string, string>();
let outs = 0;

/** The clip "Counter.mp4" is 30 grey frames at 10 a second; frame N has the brightness 16 + 7N, so a frame says which one it is. */
async function frameNumber(png: string, at: { x: number; y: number } = { x: 5, y: 5 }): Promise<number> {
  const pixel = await sharp(png).extract({ left: at.x, top: at.y, width: 1, height: 1 }).raw().toBuffer();
  return Math.round(((pixel[0]! * 219) / 255) / 7);
}

async function pixel(png: string, x: number, y: number): Promise<number[]> {
  return [...(await sharp(png).removeAlpha().extract({ left: x, top: y, width: 1, height: 1 }).raw().toBuffer())];
}

async function build(deliverables: unknown[]): Promise<BuiltFile[]> {
  const composition = checkComposition({ deliverables });
  assertPlatformBuilds(composition);
  assertPlacedFilesExist(composition, files);
  outs += 1;
  return buildComposition({ composition, outDir: path.join(TMP, `out-${outs}`), filesByName: files });
}

const still = (id: string, from: string, pick: Record<string, number>) => ({ id, filename: `${id}.png`, kind: "image", source: { kind: "frame", from, ...pick } });
const sha = (file: string) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

beforeAll(async () => {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TMP, { recursive: true });
  process.env.BENCH_CACHE_DIR = path.join(TMP, "cache");
  process.env.BENCH_FONT_FETCH = "off";
  const at = (name: string) => {
    const file = path.join(TMP, name);
    files.set(name.toLowerCase(), file);
    return file;
  };
  await ffmpeg(["-f", "lavfi", "-i", "nullsrc=s=320x180:r=10:d=3,geq=lum='16+N*7':cb=128:cr=128", "-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-c:v", "libx264", "-crf", "8", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", at("Counter.mp4")]);
  await ffmpeg(["-f", "lavfi", "-i", "color=c=red:s=180x320:r=25:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", at("Tall.mp4")]);
  await ffmpeg(["-f", "lavfi", "-i", "sine=frequency=880:duration=3", at("Music.wav")]);
  await sharp({ create: { width: 40, height: 20, channels: 4, background: { r: 0, g: 255, b: 0, alpha: 1 } } }).png().toFile(at("Logo.png"));
}, LONG);

describe("a video cut from clips", () => {
  it(
    "plays the named part of each clip for a whole number of frames, and a frame taken from it is the frame asked for",
    async () => {
      const built = await build([
        { id: "cut", filename: "Cut.mp4", kind: "video", clips: [{ file: "Counter.mp4", start_sec: 0.5, end_sec: 1.5 }, { file: "Counter.mp4", start_sec: 2, end_sec: 2.6 }] },
        still("first", "Cut.mp4", { frame: 0 }),
        still("before", "Cut.mp4", { frame: 9 }),
        still("after", "Cut.mp4", { at_sec: 1 }),
        still("last", "Cut.mp4", { frame: -1 }),
        still("past", "Cut.mp4", { frame: 99 }),
      ]);
      expect(built.map((file) => file.filename)).toEqual(["Cut.mp4", "first.png", "before.png", "after.png", "last.png", "past.png"]);
      // The frame and the rate were not named: both clips have one size and one rate, so those are the video's.
      const info = await avInfo(built[0]!.absPath);
      expect(info).toMatchObject({ width: 320, height: 180, fps: 10, hasAudio: true, sampleRate: 48_000, channels: 2 });
      expect(Math.round(info.duration * 10)).toBe(16);
      // 10 frames of the first part (frames 5 to 14 of the clip), then 6 of the second (20 to 25).
      const numbers = await Promise.all(built.slice(1).map((file) => frameNumber(file.absPath)));
      expect(numbers).toEqual([5, 14, 20, 25, 25]);
      expect(await sharp(built[1]!.absPath).metadata()).toMatchObject({ width: 320, height: 180, format: "png" });
      expect(built[5]!.notes!.join(" ")).toMatch(/asks for frame 99 of "Cut\.mp4", which has 16 frames \(1\.60 seconds\)\. Frame 15, the nearest there is, was taken/);
      expect(built[4]!.notes ?? []).toEqual([]);
    },
    LONG,
  );

  it(
    "asks for the frame, the rate and the fit where the clips do not settle them, and does what is then named",
    async () => {
      const two = [{ file: "Counter.mp4" }, { file: "Tall.mp4" }];
      await expect(build([{ id: "v", filename: "V.mp4", kind: "video", clips: two }])).rejects.toThrow(/V\.mp4: the clips have different frame sizes \(320 x 180, 180 x 320\), so the video needs "width" and "height"/);
      await expect(build([{ id: "v", filename: "V.mp4", kind: "video", width: 320, height: 180, clips: two }])).rejects.toThrow(/different frame rates \(10, 25 frames a second\), so the video needs "fps"/);
      await expect(build([{ id: "v", filename: "V.mp4", kind: "video", width: 320, height: 180, fps: 20, clips: two }])).rejects.toThrow(/clip 2: the clip is 180 x 320 pixels and the frame is 320 x 180, a different shape\. Name "fit"/);
      await expect(build([{ id: "v", filename: "V.mp4", kind: "video", width: 321, height: 180, fps: 20, fit: "cover", clips: two }])).rejects.toThrow(/needs a whole, even number of pixels each way/);
      await expect(build([{ id: "v", filename: "V.mp4", kind: "video", clips: [{ file: "Counter.mp4", start_sec: 1, end_sec: 4 }] }])).rejects.toThrow(/clip 1: "end_sec" is 4 and the clip is 3 seconds long/);

      const built = await build([
        { id: "bars", filename: "Bars.mp4", kind: "video", width: 320, height: 180, fps: 20, clips: [{ file: "Counter.mp4", end_sec: 1 }, { file: "Tall.mp4", end_sec: 1, fit: "contain", pad_color: "#0000ff" }] },
        { id: "fill", filename: "Fill.mp4", kind: "video", width: 320, height: 180, fps: 20, fit: "cover", audio: "mute", clips: [{ file: "Tall.mp4", end_sec: 1 }] },
        still("bars-end", "Bars.mp4", { frame: -1 }),
        still("fill-end", "Fill.mp4", { frame: -1 }),
      ]);
      // One second of each clip at 20 frames a second: 40 frames; the clip with no sound plays in silence.
      const bars = await avInfo(built[0]!.absPath);
      expect(bars).toMatchObject({ width: 320, height: 180, fps: 20, hasAudio: true });
      expect(Math.round(bars.duration * 20)).toBe(40);
      expect(built[0]!.notes!.join(" ")).toMatch(/1 of the 2 clips have no sound track; they play in silence/);
      // Contain: the tall clip stands in the middle, with the named colour at the sides.
      const [edge, middle] = [await pixel(built[2]!.absPath, 10, 90), await pixel(built[2]!.absPath, 160, 90)];
      expect(edge[2]).toBeGreaterThan(200);
      expect(edge[0]).toBeLessThan(40);
      expect(middle[0]).toBeGreaterThan(200);
      // Cover: the clip fills the frame, and the muted video has no sound track.
      expect((await pixel(built[3]!.absPath, 10, 90))[0]).toBeGreaterThan(200);
      expect(await avInfo(built[1]!.absPath)).toMatchObject({ width: 320, height: 180, hasAudio: false });
    },
    LONG,
  );

  it(
    "uses the cropped part of a clip, lays a picture over the frames named, and adds music from the time named",
    async () => {
      const built = await build([
        {
          id: "promo",
          filename: "Promo.mp4",
          kind: "video",
          clips: [{ file: "Counter.mp4", start_sec: 0, end_sec: 2, crop: { x: 160, y: 0, width: 160, height: 90 }, audio: "mute" }],
          overlays: [{ file: "Logo.png", x: 100, y: 60, start_sec: 0.5, end_sec: 1 }],
          music: { file: "Music.wav", at_sec: 1 },
        },
        still("f4", "Promo.mp4", { frame: 4 }),
        still("f5", "Promo.mp4", { frame: 5 }),
        still("f9", "Promo.mp4", { frame: 9 }),
        still("f10", "Promo.mp4", { frame: 10 }),
      ]);
      // The crop is the frame, since no other was named.
      const info = await avInfo(built[0]!.absPath);
      expect(info).toMatchObject({ width: 160, height: 90, fps: 10, hasAudio: true });
      expect(Math.round(info.duration * 10)).toBe(20);
      // The overlay is on frames 5 to 9 (0.5 s up to 1.0 s) and on no other; it keeps its own 40 x 20 pixels.
      const green = async (index: number) => {
        const [r, g, b] = await pixel(built[index]!.absPath, 120, 70);
        return g! > 180 && r! < 90 && b! < 90;
      };
      expect([await green(1), await green(2), await green(3), await green(4)]).toEqual([false, true, true, false]);
      const outside = await pixel(built[2]!.absPath, 145, 70);
      expect(Math.abs(outside[0]! - outside[1]!)).toBeLessThan(12);
      // The clip is muted, so the first second is silent and the music is heard from one second in.
      const level = async (from: number) => {
        const wav = path.join(TMP, `level-${from}.raw`);
        await ffmpeg(["-ss", String(from), "-t", "0.8", "-i", built[0]!.absPath, "-vn", "-f", "s16le", "-ac", "1", "-ar", "8000", wav]);
        const samples = new Int16Array(new Uint8Array(fs.readFileSync(wav)).buffer);
        return Math.max(...samples.map((value) => Math.abs(value)));
      };
      expect(await level(0.05)).toBeLessThan(200);
      expect(await level(1.1)).toBeGreaterThan(2000);
    },
    LONG,
  );

  it(
    "keeps an overlay that runs to the end on the last frame, in a video joined from clips with sound",
    async () => {
      // Joined clips with sound leave frame times a little off the round numbers; the overlay must still land on its frames.
      const built = await build([
        {
          id: "end",
          filename: "End.mp4",
          kind: "video",
          clips: [{ file: "Counter.mp4", start_sec: 0, end_sec: 1.03 }, { file: "Counter.mp4", start_sec: 1, end_sec: 2.07 }, { file: "Counter.mp4", start_sec: 0.33, end_sec: 1.4 }],
          overlays: [{ file: "Logo.png", x: 100, y: 60, start_sec: 2.5, fade_in_sec: 0.2 }, { file: "Logo.png", x: 10, y: 10, start_sec: 0, end_sec: 0.3 }],
        },
        ...[0, 2, 3, 24, 25, 26, 27, 30, -1].map((frame) => still(`e${frame < 0 ? "last" : frame}`, "End.mp4", { frame })),
      ]);
      const info = await avInfo(built[0]!.absPath);
      // 10 + 11 + 11 frames.
      expect(Math.round(info.duration * 10)).toBe(32);
      const green = async (file: BuiltFile, x: number, y: number) => (await pixel(file.absPath, x, y))[1]!;
      const corner = await Promise.all(built.slice(1, 4).map((file) => green(file, 30, 20)));
      // The second overlay is on frames 0 to 2 and gone on frame 3.
      expect(corner[0]).toBeGreaterThan(200);
      expect(corner[1]).toBeGreaterThan(200);
      expect(corner[2]).toBeLessThan(200);
      // The first comes in from frame 25, is fully in two frames later, and is on the last frame, 31.
      const middle = await Promise.all(built.slice(4).map((file) => green(file, 120, 70)));
      const base = middle[0]!;
      expect(Math.abs(middle[1]! - base)).toBeLessThan(40);
      expect(middle[2]).toBeGreaterThan(middle[1]!);
      expect(middle[3]).toBeGreaterThan(230);
      expect(middle[4]).toBeGreaterThan(230);
      expect(middle[5]).toBeGreaterThan(230);
    },
    LONG,
  );

  it(
    "delivers one placed clip as the file it is when nothing is asked of it",
    async () => {
      const built = await build([{ id: "same", filename: "Same.mp4", kind: "video", clips: [{ file: "Counter.mp4" }] }]);
      expect(sha(built[0]!.absPath)).toBe(sha(files.get("counter.mp4")!));
    },
    LONG,
  );

  it("names the frame source it cannot find", () => {
    const composition = checkComposition({ deliverables: [still("cover", "Nowhere.mp4", { frame: 0 })] });
    expect(() => assertPlacedFilesExist(composition, files)).toThrow(/Nowhere\.mp4/);
    expect(() => checkComposition({ deliverables: [{ id: "c", filename: "c.png", kind: "image", source: { kind: "frame", from: "Counter.mp4" } }] })).toThrow(/a frame source needs "at_sec" or "frame"/);
  });
});

describe("a picture larger than the browser photographs in one piece", () => {
  it(
    "is drawn in tiles that join without a seam",
    async () => {
      // 17,000 pixels wide: three tiles. A band runs the whole width, with one black pixel column at each tile edge.
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="17000" height="40" viewBox="0 0 17000 40"><rect width="17000" height="40" fill="#ffffff"/><rect y="10" width="17000" height="20" fill="#ff0000"/><rect x="8191" width="2" height="40" fill="#000000"/><rect x="16999" width="1" height="40" fill="#0000ff"/></svg>`;
      const drawn = await drawSvg(svg);
      expect([drawn.width, drawn.height]).toEqual([17000, 40]);
      const file = path.join(TMP, "wide.png");
      fs.writeFileSync(file, drawn.png);
      expect(await sharp(file, { limitInputPixels: false }).metadata()).toMatchObject({ width: 17000, height: 40 });
      const at = async (x: number, y: number) => [...(await sharp(file, { limitInputPixels: false }).removeAlpha().extract({ left: x, top: y, width: 1, height: 1 }).raw().toBuffer())];
      expect(await at(8190, 20)).toEqual([255, 0, 0]);
      expect(await at(8191, 20)).toEqual([0, 0, 0]);
      expect(await at(8192, 20)).toEqual([0, 0, 0]);
      expect(await at(8193, 20)).toEqual([255, 0, 0]);
      expect(await at(16384, 5)).toEqual([255, 255, 255]);
      expect(await at(16384, 20)).toEqual([255, 0, 0]);
      expect(await at(16999, 20)).toEqual([0, 0, 255]);
    },
    LONG,
  );
});
