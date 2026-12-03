import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { assertPlacedFilesExist, assertPlatformBuilds, buildComposition } from "@/compose/build";
import { parseComposition, type Composition } from "@/compose/composition";
import { BUILDABLE_KINDS, composeTaskInstructions, formatReference, sliceTurnText } from "@/compose/instructions";
import { applyTaskBriefs, briefFollowUp, keepPlannedDeliverables, parseTaskPlan, planSystem } from "@/compose/plan";
import { extractJsonObject } from "@/util";

function scratch(): { dir: string; files: Map<string, string> } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-compose-"));
  const photo = path.join(dir, "Photo.png");
  fs.writeFileSync(photo, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  return { dir, files: new Map([["photo.png", photo]]) };
}

describe("reading a reply", () => {
  it("reads bare JSON, fenced JSON and JSON with text around it", () => {
    expect(extractJsonObject('{"a":1}')).toEqual({ a: 1 });
    expect(extractJsonObject('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJsonObject('Here it is:\n```json\n{"a":1}\n```\nDone.')).toEqual({ a: 1 });
    expect(extractJsonObject('Sure. {"a":1} Hope that helps.')).toEqual({ a: 1 });
  });

  it("does not cut a reply at a code fence inside its own text", () => {
    const page = "<pre>```js\nconsole.log(1)\n```</pre><p>and ```again```</p>";
    const reply = JSON.stringify({ deliverables: [{ id: "doc", filename: "index.html", kind: "html", files: [{ path: "index.html", content: page }] }] });
    expect(parseComposition(reply).deliverables[0]!.files![0]!.content).toBe(page);
    expect(parseComposition("```json\n" + reply + "\n```").deliverables[0]!.files![0]!.content).toBe(page);
  });

  it("says why a reply cannot be built", () => {
    expect(() => parseComposition("not json")).toThrow(/did not parse/);
    expect(() => parseComposition(JSON.stringify({ deliverables: [{ id: "a", filename: "a.html", kind: "html" }] }))).toThrow(/HTML needs files/);
    expect(() => parseComposition(JSON.stringify({ deliverables: [] }))).toThrow(/did not match the file shape/);
  });
});

describe("building files", () => {
  it("writes a one-file page as the file itself, and keeps the site folder", async () => {
    const { dir, files } = scratch();
    const composition = parseComposition(JSON.stringify({ deliverables: [{ id: "site", filename: "index.html", kind: "html", files: [{ path: "index.html", content: "<h1>Hi</h1>" }] }] }));
    const built = await buildComposition({ composition, outDir: path.join(dir, "out"), filesByName: files });
    expect(built).toHaveLength(1);
    expect(built[0]!.filename).toBe("index.html");
    expect(fs.readFileSync(built[0]!.absPath, "utf8")).toBe("<h1>Hi</h1>");
    expect(fs.readFileSync(built[0]!.entryPath!, "utf8")).toBe("<h1>Hi</h1>");
    expect(path.basename(built[0]!.folder!)).toBe("site-html");
  });

  it("packages a site with several files and a placed attachment as a zip, with paths filled in", async () => {
    const { dir, files } = scratch();
    const composition = parseComposition(
      JSON.stringify({
        deliverables: [
          {
            id: "site",
            filename: "site.html",
            kind: "html",
            entry: "index.html",
            files: [
              { path: "index.html", content: '<link rel="stylesheet" href="css/site.css"><img src="{{asset:hero}}">' },
              { path: "css/site.css", content: "body{background:url({{asset:hero}})}" },
            ],
            assets: [{ id: "hero", filename: "img/hero.png", source: { kind: "place", file: "Photo.png" } }],
          },
        ],
      }),
      { filesByName: files },
    );
    assertPlatformBuilds(composition);
    assertPlacedFilesExist(composition, files);
    const built = await buildComposition({ composition, outDir: path.join(dir, "out"), filesByName: files });
    expect(built[0]!.filename).toBe("site.zip");
    expect(fs.readFileSync(path.join(built[0]!.folder!, "index.html"), "utf8")).toContain('<img src="img/hero.png">');
    expect(fs.readFileSync(path.join(built[0]!.folder!, "css", "site.css"), "utf8")).toBe("body{background:url(../img/hero.png)}");
    const zip = await JSZip.loadAsync(fs.readFileSync(built[0]!.absPath));
    expect(Object.keys(zip.files).sort()).toEqual(["css/site.css", "img/hero.png", "index.html"]);
  });

  it("writes an SVG and pastes an attached file where it is named", async () => {
    const { dir, files } = scratch();
    const composition = parseComposition(JSON.stringify({ deliverables: [{ id: "mark", filename: "mark.svg", kind: "svg", svg: '<svg xmlns="http://www.w3.org/2000/svg"><image href="{{inline:Photo.png}}"/></svg>' }] }), { filesByName: files });
    const built = await buildComposition({ composition, outDir: path.join(dir, "out"), filesByName: files });
    expect(fs.readFileSync(built[0]!.absPath, "utf8")).toMatch(/href="data:image\/png;base64,/);
  });

  it("refuses what this version cannot build, before building anything", () => {
    const paper = { deliverables: [{ id: "d", filename: "d.docx", kind: "docx", html: "<p>x</p>" }] } as unknown as Composition;
    expect(() => assertPlatformBuilds(paper)).toThrow(/cannot build kind "docx".*pptx, html, svg, image, video, audio, pdf/);
    const drawn = { deliverables: [{ id: "d", filename: "d.pptx", kind: "pptx", slides: [{ elements: [{ type: "image", source: { kind: "generate", prompt: " ", references: [] } }] }] }] } as unknown as Composition;
    expect(() => assertPlatformBuilds(drawn)).toThrow(/d\.pptx: slide 1 image is generated and has no prompt/);
    const film = { deliverables: [{ id: "d", filename: "d.pptx", kind: "pptx", slides: [{ elements: [{ type: "video", source: { kind: "svg", svg: "<svg/>" } }] }] }] } as unknown as Composition;
    expect(() => assertPlatformBuilds(film)).toThrow(/slide 1 video cannot be svg markup/);
    const { files } = scratch();
    const missing = parseComposition(JSON.stringify({ deliverables: [{ id: "s", filename: "s.html", kind: "html", files: [{ path: "index.html", content: "x" }], assets: [{ id: "a", source: { kind: "place", file: "Nope.png" } }] }] }));
    expect(() => assertPlacedFilesExist(missing, files)).toThrow(/places "Nope.png", which does not match an attached filename/);
  });

  it("does not write outside the output folder", async () => {
    const { dir, files } = scratch();
    const composition = parseComposition(JSON.stringify({ deliverables: [{ id: "s", filename: "s.html", kind: "html", files: [{ path: "../../escape.html", content: "x" }] }] }));
    await expect(buildComposition({ composition, outDir: path.join(dir, "out"), filesByName: files })).rejects.toThrow(/Unsafe path/);
    expect(fs.existsSync(path.join(dir, "escape.html"))).toBe(false);
  });
});

describe("the instructions a model is given", () => {
  it("describes only the kinds this version builds, and names no model", () => {
    const text = composeTaskInstructions([{ deliverable: "html", id: "site", filename: "index.html", brief: "secret brief" }], ["Photo.png"], "Shared decision.");
    expect(BUILDABLE_KINDS).toEqual(["pptx", "html", "svg", "image", "video", "audio", "pdf"]);
    expect(text).toContain('"kind":"pptx"|"html"|"svg"|"image"|"video"|"audio"|"pdf"');
    expect(text).not.toMatch(/docx/);
    expect(text).toMatch(/kind "pdf" — "html" is a complete HTML document/);
    expect(text).toMatch(/kind "video" — "clips" in play order/);
    expect(text).toMatch(/kind "audio" — attached files play first/);
    expect(text).toContain('"source":{"kind":"generate","prompt":"<prompt>","aspect":"1:1"|');
    expect(text).not.toMatch(/Argon|Gemini|Claude|GPT|write_svg/i);
    expect(text).toContain("Shared decision.");
    expect(text).toContain("Photo.png");
    // The brief travels in the file's own turn, so the shared instruction is the same for every file.
    expect(text).not.toContain("secret brief");
    expect(sliceTurnText([{ deliverable: "html", id: "site", filename: "index.html", brief: "secret brief" }], ["other.svg"])).toMatch(/secret brief[\s\S]*other\.svg/);
    expect(formatReference()).toMatch(/\{\{inline:exact-name\.svg\}\}/);
    expect(planSystem()).not.toMatch(/Argon|operator/i);
    expect(briefFollowUp()).toMatch(/"shared"/);
  });

  it("reads a plan and attaches the briefs by id, then by filename", () => {
    const plan = parseTaskPlan('{"deliverables":[{"deliverable":"html","id":"site","filename":"index.html","note":"the page"},{"kind":"svg","id":"mark","filename":"mark.svg"}]}');
    expect(plan.deliverables.map((item) => item.deliverable)).toEqual(["html", "svg"]);
    const withBriefs = applyTaskBriefs(plan, '{"shared":"Deep red.","deliverables":[{"id":"MARK","brief":"A seed."},{"filename":"Index.html","brief":"The page."}]}');
    expect(withBriefs.shared).toBe("Deep red.");
    expect(withBriefs.deliverables.map((item) => item.brief)).toEqual(["The page.", "A seed."]);
    expect(() => applyTaskBriefs(plan, '{"deliverables":[]}')).toThrow(/no shared decisions and no briefs/);
  });

  it("keeps only the planned file when a reply also rewrites others", () => {
    const written = [
      { id: "mark", filename: "mark.svg" },
      { id: "site", filename: "index.html" },
    ];
    const { kept, dropped } = keepPlannedDeliverables([{ deliverable: "html", id: "site", filename: "index.html" }], written);
    expect(kept).toEqual([written[1]]);
    expect(dropped).toEqual([written[0]]);
  });
});
