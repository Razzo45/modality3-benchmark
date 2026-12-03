import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { extractJson } from "../../loop.mjs";
import { JSZip, fence, proofDir, readCap, runStandIn, slideSize } from "../helpers.mjs";

describe("end to end, not a model run", () => {
  it("follows a stand-in criteria reply, a stand-in name reply, and a stand-in program into a real page", async () => {
    const criteria = extractJson("{\"criteria\":[{\"id\":\"c1\",\"check\":\"the page has a canvas\"}]}");
    const names = extractJson("{\"deliverables\":[{\"filename\":\"page.html\",\"note\":\"one page\"}]}");
    assert.equal(criteria.criteria[0].check, "the page has a canvas");
    assert.equal(names.deliverables[0].filename, "page.html");
    const maxTurns = readCap();
    const deliverable = path.join(proofDir("page"), "page.html");
    const reply = fence("await html({ entry: \"index.html\", files: [{ path: \"index.html\", content: \"<!doctype html><canvas id=\\\"view\\\"></canvas>\" }] });");
    const built = await runStandIn(reply, deliverable, 1, maxTurns);
    assert.equal(built.written.length, 1);
    const text = fs.readFileSync(deliverable, "utf8");
    assert.match(text, /<canvas/);
    assert.equal(text.startsWith("PK"), false);
  });

  it("packs a stand-in multi-file site with the real Autocook zip", async () => {
    const maxTurns = readCap();
    const deliverable = path.join(proofDir("site"), "site.zip");
    const reply = fence([
      "await html({",
      "  entry: \"index.html\",",
      "  files: [",
      "    { path: \"index.html\", content: \"<!doctype html><script src=\\\"app.js\\\"></script>\" },",
      "    { path: \"app.js\", content: \"console.log(1)\" }",
      "  ]",
      "});",
    ].join("\n"));
    const built = await runStandIn(reply, deliverable, 1, maxTurns);
    assert.equal(built.written.length, 1);
    const zip = await JSZip.loadAsync(fs.readFileSync(deliverable));
    assert.deepEqual(Object.keys(zip.files).sort(), ["app.js", "index.html"]);
  });

  it("leaves an omitted slide size unset before the last turn, and uses Autocook's size on the last turn", async () => {
    const maxTurns = readCap();
    const dir = proofDir("slides");
    const reply = fence("await pptx({ slides: [{ index: 0, elements: [{ type: \"shape\", fill: \"00604D\" }] }] });");
    const early = path.join(dir, "early.pptx");
    const earlyBuilt = await runStandIn(reply, early, 1, maxTurns);
    if (maxTurns === 1) {
      assert.equal(earlyBuilt.written.length, 1);
      assert.equal(await slideSize(early), "sldSz cx=\"12191695\" cy=\"6858000\"/>");
    } else {
      assert.equal(fs.existsSync(early), false);
      assert.match(earlyBuilt.gaps.join("\n"), /slide width and slide height were left unset/);
      const last = path.join(dir, "last.pptx");
      const lastBuilt = await runStandIn(reply, last, maxTurns, maxTurns);
      assert.equal(lastBuilt.gaps.length, 0);
      assert.equal(await slideSize(last), "sldSz cx=\"12191695\" cy=\"6858000\"/>");
    }
  });

  it("keeps a slide size the stand-in program set", async () => {
    const maxTurns = readCap();
    const deliverable = path.join(proofDir("slides"), "set.pptx");
    const reply = fence("await pptx({ width_in: 10, height_in: 5, slides: [{ index: 0, elements: [{ type: \"shape\", fill: \"00604D\" }] }] });");
    const built = await runStandIn(reply, deliverable, 1, maxTurns);
    assert.equal(built.gaps.length, 0);
    assert.equal(await slideSize(deliverable), "sldSz cx=\"9144000\" cy=\"4572000\"/>");
  });
});
