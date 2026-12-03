// Decks, pictures and the views of Office, PDF, video and picture files, made with the
// real programs that arrive with npm install. Nothing is fetched: font fetching is off,
// so a family that is not already kept is reported as missing.
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import JSZip from "jszip";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildComposition, type BuiltFile } from "@/compose/build";
import { checkComposition } from "@/compose/composition";
import { withoutMissingParts } from "@/compose/pptx";
import { ffmpeg } from "@/media/ffmpeg";
import { officeFamilies, requestedFamilies } from "@/media/fonts";
import { stopLibreOffice } from "@/media/libreoffice";
import { fontAxes, renameFont } from "@/media/sfnt";
import { pixelFacts } from "@/views/imageFacts";
import { embeddedMedia, mediaAsPictures, officeManifest, withoutScriptFonts } from "@/views/office";
import { prepareFile, type PreparedFile } from "@/views/prepare";
import { framesFor, sheetLayout } from "@/views/videoSheets";

const require = createRequire(import.meta.url);
const TMP = path.join(process.cwd(), ".test-tmp", "media");
const GREEN = "#00604D";

const text = (view: PreparedFile) => view.parts.filter((part): part is string => typeof part === "string").join("\n");
const pictures = (view: PreparedFile) => view.parts.filter((part) => typeof part !== "string" && part.kind === "inline") as { mime: string; data: string; label: string }[];

let built: BuiltFile[] = [];
let video = "";
let photo = "";

beforeAll(async () => {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TMP, { recursive: true });
  process.env.BENCH_CACHE_DIR = path.join(TMP, "cache");
  process.env.BENCH_FONT_FETCH = "off";
  video = path.join(TMP, "Clip.mp4");
  await ffmpeg(["-f", "lavfi", "-i", "testsrc=duration=3:size=320x180:rate=10", "-pix_fmt", "yuv420p", video]);
  photo = path.join(TMP, "Photo.jpg");
  await sharp({ create: { width: 800, height: 400, channels: 3, background: "#3366aa" } }).jpeg().toFile(photo);

  const mark = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50"><rect x="10" y="10" width="80" height="30" fill="${GREEN}"/></svg>`;
  const composition = checkComposition({
    deliverables: [
      {
        id: "deck",
        filename: "Deck.pptx",
        kind: "pptx",
        width_in: 13.333,
        height_in: 7.5,
        slides: [
          {
            background: "F4F1EA",
            notes: "Say hello.",
            elements: [
              { type: "text", text: "Plan your next step", x: 5, y: 5, w: 60, h: 12, size: 36, bold: true },
              { type: "shape", x: 5, y: 20, w: 20, h: 2, fill: GREEN },
              { type: "image", x: 5, y: 30, w: 30, h: 26.7, source: { kind: "svg", svg: mark } },
              { type: "image", x: 50, y: 30, w: 40, h: 35.6, source: { kind: "place", file: "Photo.jpg", width: 800, height: 400 } },
            ],
          },
          { elements: [{ type: "text", text: "Watch the walkthrough", x: 5, y: 5, w: 90, h: 10 }, { type: "video", x: 20, y: 20, w: 60, h: 60, source: { kind: "place", file: "Clip.mp4" } }] },
        ],
      },
      { id: "logo", filename: "Logo.png", kind: "image", width: 600, height: 300, source: { kind: "svg", svg: mark } },
    ],
  });
  built = await buildComposition({ composition, outDir: path.join(TMP, "out"), filesByName: new Map([["photo.jpg", photo], ["clip.mp4", video]]) });
}, 240_000);

afterAll(async () => {
  await stopLibreOffice();
  delete process.env.BENCH_FONT_FETCH;
});

describe("a deck built from a composition", () => {
  it("is a PowerPoint package with the slides, the pictures and the video inside, and no path of this machine", async () => {
    const deck = built.find((file) => file.kind === "pptx")!;
    const zip = await JSZip.loadAsync(fs.readFileSync(deck.absPath));
    const names = Object.keys(zip.files);
    expect(names.filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))).toHaveLength(2);
    expect(names.some((name) => /^ppt\/media\/.+\.mp4$/.test(name))).toBe(true);
    expect(Object.values(zip.files).some((entry) => entry.dir)).toBe(false);
    for (const name of names.filter((row) => /\.(xml|rels)$/.test(row))) {
      const xml = await zip.file(name)!.async("string");
      expect(xml, name).not.toMatch(/[A-Za-z]:\\|\.test-tmp|\.staged/);
    }
    const types = await zip.file("[Content_Types].xml")!.async("string");
    for (const part of types.matchAll(/PartName="\/([^"]+)"/g)) expect(zip.file(part[1]!), part[1]).not.toBeNull();
    const slide1 = await zip.file("ppt/slides/slide1.xml")!.async("string");
    expect([...slide1.matchAll(/descr="([^"]*)"/g)].map((match) => match[1])).toEqual(["Drawing", "Photo.jpg"]);
  });

  it("lists the embedded video with its slide and its place", async () => {
    const deck = built.find((file) => file.kind === "pptx")!;
    const media = await embeddedMedia(new Uint8Array(fs.readFileSync(deck.absPath)));
    expect(media).toHaveLength(1);
    expect(media[0]).toMatchObject({ slide: 2, kind: "video", box: { x: 20, y: 20, w: 60, h: 60 } });
    expect(media[0]!.bytes.byteLength).toBe(fs.statSync(video).size);
    const manifest = await officeManifest(new Uint8Array(fs.readFileSync(deck.absPath)), "pptx");
    expect(manifest).toMatch(/^Slides: 2$/m);
    expect(manifest).toMatch(/videos: 1/);
    expect(manifest).toMatch(/aspect 16:9/);
  });

  it("is shown as slide stills, its text, and the frames of its video", async () => {
    const deck = built.find((file) => file.kind === "pptx")!;
    const view = await prepareFile({ id: "deck", name: deck.filename, absPath: deck.absPath }, "CONSIDERED OUTPUT", "judge");
    expect(view.delivery).toBe("pdf_from_office");
    const said = text(view);
    expect(said).toMatch(/rendered slide stills of that file, drawn by LibreOffice/);
    expect(said).toMatch(/Slide 2: video .+\.mp4, placed 20% from the left and 20% from the top, 60% of the slide wide and 60% tall/);
    expect(said).toMatch(/the still shows the video's poster picture in its place/);
    expect(said).toMatch(/\[Slide 1\]\nPlan your next step/);
    expect(said).toMatch(/\[Speaker notes\] Say hello\./);
    expect(said).toMatch(/Duration: 3\.00 s/);
    expect(said).not.toMatch(/Kind: PowerPoint deck \(\.pptx\)/);
    const shown = pictures(view);
    expect(shown.map((picture) => picture.label.split(" — ").slice(1).join(" — "))).toEqual(["slide 1 of 2", "slide 2 of 2", expect.stringMatching(/^slide 2, embedded video .+ — frames 0:00\.00 to 0:02\.90 \(sheet 1 of 1\)$/)]);
    // The green bar the composition asked for is on the first still.
    const still = await sharp(Buffer.from(shown[0]!.data, "base64")).raw().toBuffer({ resolveWithObject: true });
    const at = (x: number, y: number) => [...still.data.subarray((y * still.info.width + x) * 3, (y * still.info.width + x) * 3 + 3)];
    const bar = at(Math.round(still.info.width * 0.15), Math.round(still.info.height * 0.21));
    expect(Math.abs(bar[0]! - 0x00) + Math.abs(bar[1]! - 0x60) + Math.abs(bar[2]! - 0x4d)).toBeLessThan(24);
  }, 180_000);

  it("turns an embedded video into a plain picture only in the copy that is drawn", () => {
    const pic = '<p:pic><p:nvPicPr><p:cNvPr id="3" name="Media 0"><a:hlinkClick r:id="" action="ppaction://media"/></p:cNvPr><p:cNvPicPr/><p:nvPr><a:videoFile r:link="rId1"/><p:extLst><p:ext uri="{X}"><p14:media r:embed="rId2"/></p:ext></p:extLst></p:nvPr></p:nvPicPr><p:blipFill><a:blip r:embed="rId3"/></p:blipFill></p:pic>';
    const plain = '<p:pic><p:nvPicPr><p:cNvPr id="4" name="Image 0"><a:hlinkClick r:id="rId9"/></p:cNvPr><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId4"/></p:blipFill></p:pic>';
    const out = mediaAsPictures(pic + plain);
    expect(out).not.toMatch(/videoFile|p14:media|ppaction/);
    expect(out).toContain('<a:blip r:embed="rId3"/>');
    expect(out.endsWith(plain)).toBe(true);
  });
});

describe("a picture built from an SVG", () => {
  it("has the size asked for, the exact colour and a transparent background", async () => {
    const logo = built.find((file) => file.kind === "image")!;
    const meta = await sharp(logo.absPath).metadata();
    expect([meta.width, meta.height, meta.hasAlpha]).toEqual([600, 300, true]);
    const facts = await pixelFacts(new Uint8Array(fs.readFileSync(logo.absPath)));
    expect(facts.transparent).toBe(true);
    expect(facts.lines.join("\n")).toMatch(/Transparency: 52\.0% of pixels fully transparent, 0\.00% partly transparent; all four corners are transparent/);
    expect(facts.lines.join("\n")).toMatch(/Most common colours of the visible pixels: #00604D 100\.0%/);
  });

  it("is shown over a checkerboard, and the view says the checkerboard is not in the file", async () => {
    const logo = built.find((file) => file.kind === "image")!;
    const view = await prepareFile({ id: "logo", name: logo.filename, absPath: logo.absPath }, "CONSIDERED OUTPUT", "judge");
    expect(view.delivery).toBe("native");
    expect(text(view)).toMatch(/Dimensions: 600 x 300/);
    expect(text(view)).toMatch(/Transparent areas are shown here as a grey checkerboard\. The checkerboard is not in the file/);
    const shown = await sharp(Buffer.from(pictures(view)[0]!.data, "base64")).raw().toBuffer({ resolveWithObject: true });
    expect(shown.info.channels).toBe(3);
    expect([...shown.data.subarray(0, 3)]).toEqual([0x74, 0x74, 0x74]);
    const middle = (150 * shown.info.width + 300) * 3;
    expect([...shown.data.subarray(middle, middle + 3)]).toEqual([0x00, 0x60, 0x4d]);
  });

  it("reports an opaque photograph as such and lists no colours for it", async () => {
    const noisy = path.join(TMP, "Noise.png");
    const raw = Buffer.alloc(300 * 300 * 3);
    for (let i = 0; i < raw.length; i += 1) raw[i] = (i * 2654435761) >>> 24;
    await sharp(raw, { raw: { width: 300, height: 300, channels: 3 } }).png().toFile(noisy);
    const facts = await pixelFacts(new Uint8Array(fs.readFileSync(noisy)));
    expect(facts.transparent).toBe(false);
    expect(facts.lines.join("\n")).toMatch(/Transparency: none \(the file has no alpha channel\)/);
    expect(facts.lines.join("\n")).not.toMatch(/Most common colours/);
  });
});

describe("views of the files a task attaches", () => {
  it("shows a video as frames marked with their time and number, from the first to the last", async () => {
    const view = await prepareFile({ id: "v", name: "Clip.mp4", absPath: video }, "ATTACHED FILE", "model");
    expect(view.delivery).toBe("frame_sheets");
    expect(text(view)).toMatch(/Video: 320x180, 10 fps/);
    expect(text(view)).toMatch(/Duration: 3\.00 s/);
    // Three seconds at a frame every quarter second: 13 frames, on two sheets of twelve.
    expect(text(view)).toMatch(/shown as 13 frame\(s\), one every 0\.24 seconds from the first frame to the last, on 2 sheet\(s\)/);
    expect(text(view)).toMatch(/f0 is the first frame; the video has 30 frames, so the last is f29/);
    // The test pattern moves smoothly: no cut is measured, and an attached file gets no separate first and last frame.
    expect(text(view)).toMatch(/Cuts, measured: none/);
    expect(pictures(view).map((picture) => picture.label.split(" — ")[1])).toEqual(["frames 0:00.00 to 0:02.70 (sheet 1 of 2)", "frames 0:02.90 to 0:02.90 (sheet 2 of 2)"]);
    const sheet = await sharp(Buffer.from(pictures(view)[0]!.data, "base64")).metadata();
    expect(sheet.width).toBe(1536);
    // A wide frame goes three to a row and four rows to a sheet; an upright one five to a row, two rows.
    expect(sheetLayout(1920, 1080)).toMatchObject({ columns: 3, rows: 4 });
    expect(sheetLayout(1080, 1920)).toMatchObject({ columns: 5, rows: 2 });
    expect(sheetLayout(1080, 1350)).toMatchObject({ columns: 4, rows: 3 });
    expect(framesFor(2, 4, 12)).toBe(9);
    expect(framesFor(12.5, 4, 10)).toBe(40);
    expect(framesFor(12.5, 4, 12)).toBe(48);
    expect(framesFor(600, 1, 12)).toBe(12);
  }, 120_000);

  it("measures the cuts of a delivered video and shows each shot's first and last frame, and the video's own at full size", async () => {
    // Two seconds of red, one of blue, two of green, at 10 frames a second: cuts on frames 20 and 30.
    const cut = path.join(TMP, "Cut.mp4");
    await ffmpeg(["-f", "lavfi", "-i", "color=c=red:s=320x180:r=10:d=2", "-f", "lavfi", "-i", "color=c=blue:s=320x180:r=10:d=1", "-f", "lavfi", "-i", "color=c=green:s=320x180:r=10:d=2", "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0", "-pix_fmt", "yuv420p", cut]);
    const view = await prepareFile({ id: "c", name: "Cut.mp4", absPath: cut }, "CONSIDERED OUTPUT", "judge", { delivered: true });
    const said = text(view);
    expect(said).toMatch(/Cuts, measured: the picture changes abruptly from one frame to the next at 2 place\(s\), which makes 3 shots/);
    expect(said).toMatch(/Shot 1: frames 0 to 19 \(0:00\.00 to 0:02\.00, 2\.00 s\)/);
    expect(said).toMatch(/Shot 2: frames 20 to 29 \(0:02\.00 to 0:03\.00, 1\.00 s\)/);
    expect(said).toMatch(/Shot 3: frames 30 to 49 \(0:03\.00 to 0:05\.00, 2\.00 s\)/);
    expect(said).toMatch(/The first frame and the last frame are also shown on their own, at the video's own size/);
    const shown = pictures(view);
    expect(shown.map((picture) => picture.label.split(" — ")[1])).toEqual([
      "the first frame (f0, 0:00.00)",
      "the last frame (f49, 0:04.90)",
      "frames 0:00.00 to 0:02.70 (sheet 1 of 2)",
      "frames 0:02.90 to 0:04.90 (sheet 2 of 2)",
      "first and last frame of shots 1 to 3 (shot sheet 1 of 1)",
    ]);
    // The first frame is red and the last is green, at the video's own size.
    const first = await sharp(Buffer.from(shown[0]!.data, "base64")).raw().toBuffer({ resolveWithObject: true });
    expect([first.info.width, first.info.height]).toEqual([320, 180]);
    expect(first.data[0]).toBeGreaterThan(200);
    const last = await sharp(Buffer.from(shown[1]!.data, "base64")).raw().toBuffer();
    expect(last[1]).toBeGreaterThan(100);
    expect(last[0]).toBeLessThan(60);
  }, 120_000);

  it("shows a PDF as page pictures with each page's size and text", async () => {
    const pdf = path.join(TMP, "Sheet.pdf");
    fs.writeFileSync(
      pdf,
      [
        "%PDF-1.4",
        "1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj",
        "2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj",
        "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj",
        "4 0 obj<</Length 44>>stream",
        "BT /F1 24 Tf 72 700 Td (Brand colours) Tj ET",
        "endstream endobj",
        "5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj",
        "trailer<</Root 1 0 R>>",
        "%%EOF",
      ].join("\n"),
    );
    const view = await prepareFile({ id: "p", name: "Sheet.pdf", absPath: pdf }, "ATTACHED FILE", "model");
    expect(view.delivery).toBe("page_images");
    expect(text(view)).toMatch(/Page 1: 612 x 792 pt \(8\.50 x 11\.00 in\)/);
    expect(text(view)).toMatch(/\[Page 1\]\nBrand colours/);
    // What the file says about print is read from the file and stated beside the pictures.
    expect(text(view)).toMatch(/PRINT FACTS, read from the file itself/);
    expect(text(view)).toMatch(/PDF\/X: the file does not declare a PDF\/X version/);
    expect(text(view)).toMatch(/Page 1: MediaBox 612 x 792 pt \(8\.50 x 11\.00 in\); no TrimBox; no BleedBox/);
    expect(text(view)).toMatch(/Fonts \(1\): Helvetica \(Type1, not embedded\)/);
    const page = await sharp(Buffer.from(pictures(view)[0]!.data, "base64")).metadata();
    expect([page.width, page.height]).toEqual([1212, 1568]);
    // The text is drawn: the page is not blank.
    const stats = await sharp(Buffer.from(pictures(view)[0]!.data, "base64")).stats();
    expect(stats.channels[0]!.min).toBeLessThan(80);
  });

  it("says so when a PDF cannot be opened, and when a sound is described by facts only", async () => {
    const broken = path.join(TMP, "Broken.pdf");
    fs.writeFileSync(broken, "this is not a pdf");
    const view = await prepareFile({ id: "b", name: "Broken.pdf", absPath: broken }, "ATTACHED FILE", "model");
    expect(view.delivery).toBe("unsupported");
    expect(text(view)).toMatch(/NOT ATTACHED: the PDF could not be opened/);

    const sound = path.join(TMP, "Tone.wav");
    await ffmpeg(["-f", "lavfi", "-i", "sine=frequency=440:duration=1", sound]);
    const heard = await prepareFile({ id: "a", name: "Tone.wav", absPath: sound }, "ATTACHED FILE", "model");
    expect(heard.delivery).toBe("facts_only");
    expect(text(heard)).toMatch(/Duration: 1\.00 s/);
    expect(text(heard)).toMatch(/shows an audio file through its measured facts only/);
  }, 60_000);
});

describe("fonts for the Office renderer", () => {
  it("reads the families a file names and not the languages or the per-script fallbacks", () => {
    const word = '<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Times New Roman"/><w:lang w:val="en-US" w:eastAsia="en-US" w:bidi="ar-SA"/>';
    expect(officeFamilies([word])).toEqual(["Calibri", "Times New Roman"]);
    const theme = '<a:latin typeface="Montserrat"/><a:font script="Jpan" typeface="游ゴシック Light"/><a:font script="Thai" typeface="Angsana New"/>';
    expect(officeFamilies([withoutScriptFonts(theme)])).toEqual(["Montserrat"]);
  });

  it("stops a style's family list at the quote that closes the attribute, whichever quote that is", () => {
    expect(requestedFamilies("<g style='font-family:Ultra,serif' fill='#FFFFFF'><text>a</text></g>")).toEqual(["Ultra"]);
    expect(requestedFamilies(`<g style="font-family:'Open Sans', Lato" fill="#fff"/>`)).toEqual(["Open Sans", "Lato"]);
    expect(requestedFamilies(`<g style='font-family:"Open Sans", Lato' fill='#fff'/>`)).toEqual(["Open Sans", "Lato"]);
    expect(requestedFamilies("text { font-family: 'Playfair Display', Georgia, serif; fill: red }")).toEqual(["Playfair Display", "Georgia"]);
  });

  it("renames a font as one member of a plain four-style family", () => {
    const source = fs.readFileSync(path.join(path.dirname(require.resolve("pdfjs-dist/package.json")), "standard_fonts", "LiberationSans-Regular.ttf"));
    expect(fontAxes(source)).toEqual([]);
    const renamed = renameFont(source, { family: "Stand In", bold: true, italic: false });
    const count = renamed.readUInt16BE(4);
    const tables = new Map<string, { offset: number; length: number }>();
    for (let i = 0; i < count; i += 1) tables.set(renamed.toString("latin1", 12 + i * 16, 16 + i * 16), { offset: renamed.readUInt32BE(20 + i * 16), length: renamed.readUInt32BE(24 + i * 16) });
    expect(tables.size).toBe(source.readUInt16BE(4));
    const name = tables.get("name")!;
    const names = new Map<number, string>();
    const strings = name.offset + renamed.readUInt16BE(name.offset + 4);
    for (let i = 0; i < renamed.readUInt16BE(name.offset + 2); i += 1) {
      const at = name.offset + 6 + i * 12;
      const raw = Buffer.from(renamed.subarray(strings + renamed.readUInt16BE(at + 10), strings + renamed.readUInt16BE(at + 10) + renamed.readUInt16BE(at + 8)));
      names.set(renamed.readUInt16BE(at + 6), raw.swap16().toString("utf16le"));
    }
    expect(names.get(1)).toBe("Stand In");
    expect(names.get(2)).toBe("Bold");
    expect(names.get(4)).toBe("Stand In Bold");
    expect(names.get(6)).toBe("StandIn-Bold");
    const os2 = tables.get("OS/2")!;
    expect(renamed.readUInt16BE(os2.offset + 4)).toBe(700);
    expect(renamed.readUInt16BE(os2.offset + 62) & 0b1100001).toBe(0b100000);
    // The whole file still sums to the value the format requires.
    let sum = 0;
    for (let i = 0; i + 4 <= renamed.length; i += 4) sum = (sum + renamed.readUInt32BE(i)) >>> 0;
    expect(sum).toBe(0xb1b0afba);
  });

  it("drops content-type entries for parts a package does not hold", () => {
    const types = '<Types><Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="a"/><Override PartName="/ppt/slideMasters/slideMaster2.xml" ContentType="a"/><Override PartName="/ppt/slides/slide2.xml" ContentType="b"/></Types>';
    const kept = withoutMissingParts(types, (part) => part !== "ppt/slideMasters/slideMaster2.xml");
    expect(kept).toBe('<Types><Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="a"/><Override PartName="/ppt/slides/slide2.xml" ContentType="b"/></Types>');
  });
});
