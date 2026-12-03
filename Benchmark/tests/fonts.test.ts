// Fonts in a printed PDF: a variable font goes in as real, named fonts (not as drawn shapes),
// a face named by its PostScript name is drawn from the open family and not from the machine,
// and the page has exactly the size asked for.
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildComposition, type BuiltFile } from "@/compose/build";
import { checkComposition } from "@/compose/composition";
import { fontNote, planFonts, requestedWeights } from "@/media/fonts";
import { fontAxes } from "@/media/sfnt";
import { inspectPdf, pdfPrintFacts } from "@/views/pdfInspect";

const TMP = path.join(process.cwd(), ".test-tmp", "fonts");
const SOURCE = path.join(process.cwd(), "tests", "fixtures", "fonts");
const LONG = 600_000;
let server: http.Server;
let outs = 0;

async function build(deliverables: unknown[]): Promise<BuiltFile[]> {
  outs += 1;
  return buildComposition({ composition: checkComposition({ deliverables }), outDir: path.join(TMP, `out-${outs}`), filesByName: new Map() });
}

beforeAll(async () => {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TMP, { recursive: true });
  // The collection, served from the fixture folder: a family that is not there answers 404, as GitHub does.
  server = http.createServer((req, res) => {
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
  delete process.env.BENCH_FONT_FETCH;
}, LONG);

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

describe("fonts the platform draws with", () => {
  it("reads the weights a document asks for", () => {
    expect(requestedWeights("<p>plain</p>")).toEqual([400, 700]);
    expect(requestedWeights(`h1{font-weight:600} p{font-weight: 300;} text{font:italic 500 12px/1.2 "IBM Plex Sans"} <text font-weight="800">`)).toEqual([300, 400, 500, 600, 700, 800]);
    expect(requestedWeights("b{font-weight:bolder}")).toEqual([100, 400, 700, 900]);
    // A size is not a weight.
    expect(requestedWeights("p{font:12px Arial}")).toEqual([400, 700]);
  });

  it(
    "draws a commercial family, and one of its faces named the PostScript way, from the open family",
    async () => {
      const plan = await planFonts(["Arial", "Arial-BoldMT", "Nope Sans"]);
      expect(plan.stoodIn).toEqual([
        { asked: "Arial", used: "Arimo" },
        { asked: "Arial-BoldMT", used: "Arimo" },
      ]);
      expect(plan.missing).toEqual(["Nope Sans"]);
      // The family: the two variable files as they are. The face: one fixed bold file that answers any weight.
      const family = plan.files.filter((file) => file.family === "Arial");
      expect(family.map((file) => [file.italic, file.weightMin, file.weightMax])).toEqual([
        [true, 400, 700],
        [false, 400, 700],
      ]);
      const face = plan.files.filter((file) => file.family === "Arial-BoldMT");
      expect(face).toHaveLength(1);
      expect(face[0]).toMatchObject({ pinned: true, italic: false, weightMin: 1, weightMax: 1000, source: "Arimo" });
      expect(fontAxes(fs.readFileSync(face[0]!.abs))).toEqual([]);
      expect(fontNote(plan, "The browser")).toMatch(/Arial in Arimo, Arial-BoldMT in Arimo.*did not have Nope Sans/);
    },
    LONG,
  );

  it(
    "puts a variable font into a PDF as real fonts under their own names, one for each weight asked for",
    async () => {
      const html = `<!doctype html><html><head><style>html,body{margin:0}body{font-family:Arial,sans-serif}h1{font-weight:700}p{font-weight:400}.semi{font-weight:600}.logo{font-family:Arial-BoldMT}</style></head>
        <body><h1>Headline</h1><p>Body text</p><p class="semi">Semibold text</p><p class="logo">MENDWELL</p></body></html>`;
      const [plain, press] = await build([
        { id: "plain", filename: "Plain.pdf", kind: "pdf", width_in: 43.94, height_in: 95.2, html },
        { id: "press", filename: "Press.pdf", kind: "pdf", width_in: 43.94, height_in: 95.2, html, print: { bleed_in: 0.5, color_space: "cmyk", standard: "PDF/X-4" } },
      ]);
      for (const file of [plain!, press!]) {
        const found = await inspectPdf(new Uint8Array(fs.readFileSync(file.absPath)));
        const names = found.fonts.map((font) => font.name).sort();
        expect(names, file.filename).toEqual(["Arimo-Bold", "Arimo-Regular", "Arimo-SemiBold"]);
        expect(found.fonts.every((font) => font.embedded && font.type !== "Type3"), file.filename).toBe(true);
        expect(file.notes?.join(" ")).toMatch(/drew them in open fonts with the same metrics \(Arial in Arimo, Arial-BoldMT in Arimo\)/);
      }

      // The page is exactly the size asked for, although the browser rounds a page up to its own units.
      const plainFound = await inspectPdf(new Uint8Array(fs.readFileSync(plain!.absPath)));
      expect(plainFound.pages[0]!.media).toMatchObject({ widthPt: 3163.68, heightPt: 6854.4 });
      const pressFound = await inspectPdf(new Uint8Array(fs.readFileSync(press!.absPath)));
      expect(pressFound.pages[0]!.media).toMatchObject({ widthPt: 3235.68, heightPt: 6926.4 });
      expect(pressFound.pages[0]!.trim).toMatchObject({ widthPt: 3163.68, heightPt: 6854.4 });
      expect(pressFound.pages[0]!.bleed).toMatchObject({ widthPt: 3235.68, heightPt: 6926.4 });
      const facts = pdfPrintFacts(pressFound).join("\n");
      expect(facts).toMatch(/TrimBox 3163\.68 x 6854\.4 pt \(43\.94 x 95\.20 in\); trim edge 0\.5 in inside the page edge on every side/);
      expect(facts).toMatch(/bleed of 0\.5 in beyond the trim edge on every side/);
    },
    LONG,
  );
});
