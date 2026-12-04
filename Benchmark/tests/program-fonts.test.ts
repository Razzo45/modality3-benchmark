// font(family, { weight, italic }) for a program: what the platform has, then an attached file,
// then the Google Fonts collection, and a stop that names the font when none of them has it.
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { familyOfFont, FontUnavailableError, resolveFont, weightOf } from "@/modality3/fonts";
import { TASK_CONDITIONS } from "@/harness/conditions";
import { criteriaSystem } from "@/harness/prompts";
import { programSystem } from "@/modality3/instructions";
import { profileFacts, resolveProfile } from "@/modality3/profiles";
import { FatalHelperError, runProgram, type HelperMessage } from "@/modality3/sandbox";

const TMP = path.join(process.cwd(), ".test-tmp", "program-fonts");
const SOURCE = path.join(process.cwd(), "tests", "fixtures", "fonts");
const LONG = 300_000;
let server: http.Server;
let asked = 0;

// Any font file of the fixture collection, to stand for an installed font and an attached one.
function fixtureFonts(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(path.join(dir, entry.name));
      else if (/\.(ttf|otf)$/i.test(entry.name)) out.push(path.join(dir, entry.name));
    }
  };
  walk(SOURCE);
  return out.sort();
}

const machine = path.join(TMP, "machine-fonts");
const inputs = path.join(TMP, "inputs");
let works = 0;
const work = () => {
  const dir = path.join(TMP, `work-${(works += 1)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

beforeAll(async () => {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(machine, { recursive: true });
  fs.mkdirSync(inputs, { recursive: true });
  server = http.createServer((req, res) => {
    asked += 1;
    const file = path.join(SOURCE, decodeURIComponent((req.url ?? "/").split("?")[0]!));
    if (!file.startsWith(SOURCE) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200).end(fs.readFileSync(file));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.BENCH_CACHE_DIR = path.join(TMP, "cache");
  process.env.BENCH_FONT_SOURCE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.BENCH_FONT_DIRS = machine;
  delete process.env.BENCH_FONT_FETCH;
}, LONG);

afterAll(async () => {
  delete process.env.BENCH_FONT_DIRS;
  await new Promise((resolve) => server.close(resolve));
});

describe("a font for a program", () => {
  it("reads a weight given as a number or a name", () => {
    expect([weightOf(700), weightOf("Bold"), weightOf("semi-bold"), weightOf("500"), weightOf(undefined), weightOf("Medium")]).toEqual([700, 700, 600, 500, 400, 500]);
  });

  it(
    "takes the font from the machine, then from the task's attached files, then from Google Fonts, in that order",
    async () => {
      const fonts = fixtureFonts();
      expect(fonts.length).toBeGreaterThan(0);
      const file = fonts[0]!;
      const family = familyOfFont(file)!;
      expect(family).toBeTruthy();
      const ctx = () => ({ workDir: work(), inputsDir: inputs });

      // 3. Nothing on the machine, nothing attached: the collection is asked, and the file lands in the working folder.
      const fetched = await resolveFont(family, { weight: "Bold" }, ctx());
      expect(fetched.from).toBe("Google Fonts");
      expect(asked).toBeGreaterThan(0);
      expect(fetched.file).toMatch(/[\\/]fonts[\\/][A-Za-z0-9]+-\w+\.(ttf|otf)$/);
      expect(fs.statSync(fetched.file).size).toBeGreaterThan(1000);
      expect(familyOfFont(fetched.file)).toBeTruthy();

      // 1. A family fetched before is something the platform has: the collection is not asked again.
      const before = asked;
      expect((await resolveFont(family, {}, ctx())).from).toBe("Google Fonts");
      expect(asked).toBe(before);

      // 2. A family only an attached file has. It is given a name no other source knows by attaching it under a cache with nothing in it.
      process.env.BENCH_CACHE_DIR = path.join(TMP, "cache-empty");
      process.env.BENCH_FONT_FETCH = "0";
      fs.copyFileSync(file, path.join(inputs, "Brand-Font.ttf"));
      expect((await resolveFont(family, {}, ctx())).from).toBe("the task's attached files");

      // 1 again. Installed on the machine wins over the attached file. A new folder, because a machine's fonts are read once.
      const installed = path.join(TMP, "machine-fonts-2");
      fs.mkdirSync(installed, { recursive: true });
      fs.copyFileSync(file, path.join(installed, path.basename(file)));
      process.env.BENCH_FONT_DIRS = installed;
      expect((await resolveFont(family, {}, ctx())).from).toBe("this machine");

      // None of the three: an error that names the font and nothing else.
      const error = await resolveFont("Nope Sans Nowhere", {}, ctx()).catch((e) => e);
      expect(error).toBeInstanceOf(FontUnavailableError);
      expect(String(error.message)).toMatch(/"Nope Sans Nowhere" could not be had.*not installed on this machine.*attached files.*Google Fonts.*for this reason alone/);
      process.env.BENCH_CACHE_DIR = path.join(TMP, "cache");
      delete process.env.BENCH_FONT_FETCH;
    },
    LONG,
  );

  it(
    "gives a program a file pdf-lib can embed, and ends the program when the font is nowhere",
    async () => {
      const family = familyOfFont(fixtureFonts()[0]!)!;
      const workDir = work();
      const handle = async (message: HelperMessage): Promise<unknown> => {
        if (message.type !== "font") throw new Error("unexpected helper");
        return resolveFont(String(message.family), (message.options ?? {}) as Record<string, unknown>, { workDir, inputsDir: inputs }).catch((error) => {
          throw error instanceof FontUnavailableError ? new FatalHelperError(error) : error;
        });
      };
      const run = (code: string) => runProgram({ code, workDir, inputsDir: inputs, programFile: path.join(workDir, ".programs", "p.cjs"), handle });
      const ran = await run(`const fs = require("fs"); const { PDFDocument } = require("pdf-lib");
const got = await font(${JSON.stringify(family)}, { weight: 700 });
const doc = await PDFDocument.create(); doc.registerFontkit(require("@pdf-lib/fontkit"));
const face = await doc.embedFont(fs.readFileSync(got.file), { subset: true });
doc.addPage([300, 100]).drawText("Stand C24", { x: 20, y: 40, size: 24, font: face });
fs.writeFileSync(DELIVERABLES + "/a.pdf", await doc.save());
console.log(got.from, got.weight, fs.statSync(DELIVERABLES + "/a.pdf").size > 1000);`);
      expect(ran.stderr).toBe("");
      expect(ran.stdout.trim()).toMatch(/^(this machine|Google Fonts) \d+ true$/);
      await expect(run(`await font("Nope Sans Nowhere"); console.log("went on");`)).rejects.toBeInstanceOf(FontUnavailableError);
    },
    LONG,
  );

  it("gives a CMYK and an sRGB colour profile, the platform's own unless the task attached one", async () => {
    const empty = path.join(TMP, "no-inputs");
    fs.mkdirSync(empty, { recursive: true });
    const cmyk = await resolveProfile("cmyk", { workDir: work(), inputsDir: empty });
    expect(cmyk).toMatchObject({ space: "cmyk", from: "the platform" });
    expect(cmyk.file).toMatch(/[\\/]profiles[\\/]cmyk\.icc$/);
    expect(profileFacts(fs.readFileSync(cmyk.file))!.space).toBe("CMYK");
    expect(cmyk.name.length).toBeGreaterThan(2);
    expect(cmyk.bytes).toBeGreaterThan(10_000);
    const srgb = await resolveProfile("sRGB", { workDir: work(), inputsDir: empty });
    expect(profileFacts(fs.readFileSync(srgb.file))!.space).toBe("RGB ");
    // A profile attached to the task is the one given.
    const withProfile = path.join(TMP, "inputs-with-profile");
    fs.mkdirSync(withProfile, { recursive: true });
    fs.copyFileSync(cmyk.file, path.join(withProfile, "Press.icc"));
    expect((await resolveProfile("cmyk", { workDir: work(), inputsDir: withProfile })).from).toBe("the task's attached files");
    await expect(resolveProfile("lab", { workDir: work(), inputsDir: empty })).rejects.toThrow(/"cmyk" or "srgb"/);
  });

  it("tells the model which system its program runs on, and that the two helpers exist", () => {
    const text = programSystem();
    const os = process.platform === "win32" ? "Windows" : process.platform === "darwin" ? "macOS" : "Linux";
    expect(text).toContain(`The machine runs ${os}.`);
    expect(text).toContain("colorProfile(space)");
    expect(text).toContain("font(family, { weight, italic })");
  });

  it("tells every model the same conditions: it is the one doing the work, and there is nobody to ask", () => {
    for (const text of [programSystem(), criteriaSystem()]) {
      expect(text).toContain(TASK_CONDITIONS);
      expect(text).toContain("that is you");
      expect(text).toContain("No one reads a question or answers one");
      expect(text).toContain("Only the files you deliver are judged.");
    }
  });
});
