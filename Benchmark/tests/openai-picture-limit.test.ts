// OpenAI refuses a picture that covers more than 30,000 squares of 32 px, and does not scale it.
// Run 20261204-143208-312t stopped on exactly that: the model's own 4500 x 8000 logo, shown back to it.
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import { acceptedFor } from "@/providers/limits";
import { patchCount, prepareFile } from "@/views/prepare";

const TMP = path.join(process.cwd(), ".test-tmp", "openai-picture-limit");
const LONG = 120_000;

async function picture(name: string, width: number, height: number, alpha: boolean): Promise<string> {
  const file = path.join(TMP, name);
  const made = sharp({ create: { width, height, channels: alpha ? 4 : 3, background: alpha ? { r: 0, g: 96, b: 77, alpha: 0 } : { r: 0, g: 96, b: 77 } } });
  await made.png({ compressionLevel: 1 }).toFile(file);
  return file;
}
const sentPicture = (view: Awaited<ReturnType<typeof prepareFile>>) => view.parts.find((part): part is Extract<(typeof view.parts)[number], { kind: "inline" }> => typeof part !== "string" && part.kind === "inline")!;

beforeAll(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TMP, { recursive: true });
  process.env.BENCH_CACHE_DIR = path.join(TMP, "cache");
});

describe("a picture too large for OpenAI", () => {
  it("counts squares the way the refusal did", () => {
    // "requires 35250 patches after processing, exceeding the limit of 30000"
    expect(patchCount(4500, 8000, 32)).toBe(35_250);
    expect(patchCount(6912, 4608, 32)).toBe(31_104);
  });

  it(
    "is sent at the largest size the API takes, in the same shape, and stays transparent where it was",
    async () => {
      const openai = acceptedFor("openai-responses")!;
      expect(openai.imagePatches).toEqual({ size: 32, max: 30_000 });
      const logo = await picture("Logo.png", 4500, 8000, true);
      const view = await prepareFile({ id: "o1", name: "Logo.png", absPath: logo }, "YOUR FILE", "model", { delivered: true, send: openai });
      const sent = sentPicture(view);
      const meta = await sharp(Buffer.from(sent.data, "base64")).metadata();
      expect(patchCount(meta.width!, meta.height!, 32)).toBeLessThanOrEqual(30_000);
      // The largest that fits, not a thumbnail: within 2% of the limit.
      expect(patchCount(meta.width!, meta.height!, 32)).toBeGreaterThan(29_400);
      expect(Math.abs(meta.width! / meta.height! - 4500 / 8000)).toBeLessThan(0.002);
      expect(sent.mime).toBe("image/png");
      expect(meta.hasAlpha).toBe(true);
      const said = view.parts.filter((part) => typeof part === "string").join("\n");
      expect(said).toContain("The picture is 4500 x 8000 px.");
      expect(said).toContain("more than 30,000 squares of 32 px");
      expect(said).toContain(`${meta.width} x ${meta.height} px`);
    },
    LONG,
  );

  it(
    "leaves a picture within the limit as it is, and leaves other APIs alone",
    async () => {
      const openai = acceptedFor("openai-responses")!;
      const small = await picture("Small.png", 4000, 4000, false);
      const kept = await prepareFile({ id: "o2", name: "Small.png", absPath: small }, "YOUR FILE", "model", { delivered: true, send: openai });
      expect(kept.parts.filter((part) => typeof part === "string").join("\n")).toContain("attached as itself, at its own size");
      const photo = await picture("Photo.png", 6912, 4608, false);
      const forOpenAi = sentPicture(await prepareFile({ id: "o3", name: "Photo.png", absPath: photo }, "ATTACHED FILE", "model", { send: openai }));
      const fitted = await sharp(Buffer.from(forOpenAi.data, "base64")).metadata();
      expect(patchCount(fitted.width!, fitted.height!, 32)).toBeLessThanOrEqual(30_000);
      expect(forOpenAi.mime).toBe("image/jpeg");
      const forGemini = await prepareFile({ id: "o4", name: "Photo.png", absPath: photo }, "ATTACHED FILE", "model", { send: acceptedFor("gemini")! });
      expect(forGemini.parts.filter((part) => typeof part === "string").join("\n")).toContain("attached as itself, at its own size");
    },
    LONG,
  );
});
