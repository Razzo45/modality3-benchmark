// A PDF printed from HTML by the browser, and made ready for a printer by the Ghostscript
// that arrives with npm install: page boxes, CMYK, PDF/X-4. The file is then read back.
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import { assertPlacedFilesExist, assertPlatformBuilds, buildComposition, type BuiltFile } from "@/compose/build";
import { checkComposition } from "@/compose/composition";
import { colourOperators, inspectPdf, pdfPrintFacts } from "@/views/pdfInspect";

const TMP = path.join(process.cwd(), ".test-tmp", "pdf");
const LONG = 600_000;
const files = new Map<string, string>();
let outs = 0;

async function build(deliverables: unknown[]): Promise<BuiltFile[]> {
  const composition = checkComposition({ deliverables });
  assertPlatformBuilds(composition);
  assertPlacedFilesExist(composition, files);
  outs += 1;
  return buildComposition({ composition, outDir: path.join(TMP, `out-${outs}`), filesByName: files });
}

const read = async (file: BuiltFile) => inspectPdf(new Uint8Array(fs.readFileSync(file.absPath)));
const PAGE = `<!doctype html><html><head><title>Stand panel</title><style>html,body{margin:0}body{background:#f4f1ea;font-family:sans-serif}h1{color:#00604d;margin:0;padding:0.4in}img{width:2in;display:block}</style></head><body><h1>Mendwell</h1><img src="{{asset:photo}}"><svg width="100" height="40"><rect width="100" height="40" fill="#cc3300"/></svg></body></html>`;

beforeAll(async () => {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TMP, { recursive: true });
  process.env.BENCH_CACHE_DIR = path.join(TMP, "cache");
  process.env.BENCH_FONT_FETCH = "off";
  const photo = path.join(TMP, "Photo.png");
  await sharp({ create: { width: 600, height: 400, channels: 3, background: "#3366aa" } }).png().toFile(photo);
  files.set("photo.png", photo);
}, LONG);

describe("a PDF printed from HTML", () => {
  it(
    "is the browser's own PDF when nothing is asked for print: the page size named, RGB, no trim box",
    async () => {
      const [plain, long] = await build([
        { id: "plain", filename: "Plain.pdf", kind: "pdf", width_in: 5, height_in: 3, html: PAGE, assets: [{ id: "photo", source: { kind: "place", file: "Photo.png" } }] },
        { id: "long", filename: "Long.pdf", kind: "pdf", html: `<html><head><style>@page{size:4in 6in;margin:0}p{break-after:page;margin:0}</style></head><body><p>One</p><p>Two</p><p>Three</p></body></html>` },
      ]);
      const found = await read(plain!);
      expect(found.pageCount).toBe(1);
      expect(found.pages[0]!.media).toMatchObject({ widthPt: 360, heightPt: 216 });
      expect(found.pages[0]!.trim).toBeNull();
      expect(found.pdfx).toBeNull();
      expect(found.outputIntents).toEqual([]);
      expect(found.operators.cmyk).toBe(0);
      expect(found.operators.rgb).toBeGreaterThan(0);
      // The placed picture is in the file with the pixels it has.
      expect(found.pictures).toHaveLength(1);
      expect(found.pictures[0]).toMatchObject({ width: 600, height: 400 });
      expect(found.fonts.length).toBeGreaterThan(0);
      expect(found.fonts.every((font) => font.embedded)).toBe(true);
      // The page size from the CSS, and as many pages as the content takes.
      const pages = await read(long!);
      expect(pages.pageCount).toBe(3);
      expect(pages.pages[0]!.media).toMatchObject({ widthPt: 288, heightPt: 432 });
    },
    LONG,
  );

  it(
    "is written for a printer when the composition asks: bleed and trim boxes, every colour CMYK, PDF/X-4, pictures without loss",
    async () => {
      const [press, grey, bled] = await build([
        { id: "press", filename: "Press.pdf", kind: "pdf", width_in: 5, height_in: 3, html: PAGE, assets: [{ id: "photo", source: { kind: "place", file: "Photo.png" } }], print: { bleed_in: 0.125, color_space: "cmyk", standard: "PDF/X-4", title: "Stand panel A" } },
        { id: "grey", filename: "Grey.pdf", kind: "pdf", width_in: 5, height_in: 3, html: PAGE, assets: [{ id: "photo", source: { kind: "place", file: "Photo.png" } }], print: { color_space: "gray" } },
        { id: "bled", filename: "Bled.pdf", kind: "pdf", width_in: 5, height_in: 3, html: PAGE, assets: [{ id: "photo", source: { kind: "place", file: "Photo.png" } }], print: { bleed_in: 0.25 } },
      ]);

      const found = await read(press!);
      expect(found.pdfx).toMatch(/PDF\/X-4/);
      expect(found.outputIntents).toHaveLength(1);
      expect(found.outputIntents[0]).toMatchObject({ subtype: "GTS_PDFX", profileComponents: 4 });
      const page = found.pages[0]!;
      // The trim size is exactly the size named; the page is larger by the bleed on every side.
      expect(page.trim).toMatchObject({ widthPt: 360, heightPt: 216 });
      expect(Math.abs(page.media!.widthPt - 378)).toBeLessThan(1);
      expect(Math.abs(page.media!.heightPt - 234)).toBeLessThan(1);
      expect(page.bleed).toMatchObject({ widthPt: 378, heightPt: 234 });
      expect(found.operators.rgb).toBe(0);
      expect(found.operators.cmyk).toBeGreaterThan(0);
      expect(found.pictures).toHaveLength(1);
      expect(found.pictures[0]).toMatchObject({ width: 600, height: 400, colorSpace: "DeviceCMYK", filter: "FlateDecode" });
      expect(found.fonts.every((font) => font.embedded)).toBe(true);
      const facts = pdfPrintFacts(found).join("\n");
      expect(facts).toMatch(/PDF\/X: PDF\/X-4/);
      expect(facts).toMatch(/Output intent: GTS_PDFX.*a CMYK profile/);
      expect(facts).toMatch(/TrimBox 360 x 216 pt \(5\.00 x 3\.00 in\)/);
      expect(facts).toMatch(/bleed of 0\.125 in beyond the trim edge on every side/);
      expect(facts).toMatch(/in DeviceCMYK/);
      expect(facts).not.toMatch(/in DeviceRGB/);
      expect(facts).toMatch(/600 x 400 px, DeviceCMYK, 8 bits a channel, stored without loss \(FlateDecode\)/);
      expect(facts).toMatch(/Text set in a font is live type, not outlines/);

      // Grey with no standard: no PDF/X, no colour left.
      const greyFound = await read(grey!);
      expect(greyFound.pdfx).toBeNull();
      expect(greyFound.operators.rgb + greyFound.operators.cmyk).toBe(0);
      expect(greyFound.pictures[0]).toMatchObject({ colorSpace: "DeviceGray" });
      expect(greyFound.pages[0]!.media).toMatchObject({ widthPt: 360, heightPt: 216 });

      // Bleed alone: the boxes are set and the colours are left as the browser wrote them.
      const bledFound = await read(bled!);
      expect(bledFound.pages[0]!.trim).toMatchObject({ widthPt: 360, heightPt: 216 });
      expect(bledFound.pages[0]!.bleed).toMatchObject({ widthPt: 396, heightPt: 252 });
      expect(bledFound.operators.cmyk).toBe(0);
      expect(bledFound.operators.rgb).toBeGreaterThan(0);
      expect(bledFound.pdfx).toBeNull();
    },
    LONG,
  );

  it("says which field is missing instead of choosing one", () => {
    const base = { id: "p", filename: "P.pdf", kind: "pdf", html: "<p>x</p>" };
    expect(() => checkComposition({ deliverables: [base] })).toThrow(/a PDF needs a page size/);
    expect(() => checkComposition({ deliverables: [{ ...base, html: "<style>@page{size:4in 6in}</style><p>x</p>", print: { bleed_in: 0.125 } }] })).toThrow(/P\.pdf: .*"width_in" and "height_in"/);
    expect(() => checkComposition({ deliverables: [{ ...base, width_in: 4, height_in: 6, print: { standard: "PDF/X-4" } }] })).toThrow(/"standard":"PDF\/X-4" needs "color_space"/);
  });

  it("counts the colour operators of page content, and not letters inside text", () => {
    expect(colourOperators("0 0 0 1 k\n1 0 0 rg (k rg g) Tj\n0.5 g 0.2 G /Cs1 cs 0.1 0.2 0.3 scn\n0 0 0 1 K")).toEqual({ rgb: 1, cmyk: 2, gray: 2, named: 1 });
  });
});
