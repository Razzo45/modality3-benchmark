import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { catalog } from "../../sandbox/catalog.mjs";
import { runCode } from "../../sandbox/run.mjs";
import { capFile, keyFile, proofDir } from "../helpers.mjs";

describe("integration", () => {
  it("loads the Craft catalog, including GridCraft and preset commands", () => {
    const commands = catalog();
    const engines = new Set(commands.map((command) => command.engine));
    for (const engine of ["photocraft", "vectorcraft", "filmcraft", "anicraft", "deckcraft", "wordcraft", "gridcraft", "pdfcraft"]) {
      assert.equal(engines.has(engine), true, engine);
    }
    const ids = new Set(commands.map((command) => `${command.engine} ${command.id}`));
    assert.equal(ids.has("gridcraft file.new"), true);
    assert.equal(ids.has("photocraft edit.fill"), true);
    assert.equal(commands.some((command) => /preset|template|theme|sample/i.test(command.id)), true);
  });

  it("reads a turn cap of at least 1 from the benchmark file", () => {
    assert.equal(fs.existsSync(capFile), true);
    const body = JSON.parse(fs.readFileSync(capFile, "utf8"));
    const maxTurns = Number(body.maxTurns);
    assert.equal(Number.isInteger(maxTurns) && maxTurns >= 1, true);
  });

  it("sees the Carbon key file without opening it", () => {
    assert.equal(fs.existsSync(keyFile), true);
    assert.equal(fs.statSync(keyFile).isFile(), true);
  });

  it("points the prompt at Autocook builders and image generation", () => {
    const text = fs.readFileSync("C:\\Modality3\\tools.txt", "utf8");
    assert.match(text, /html\(plan\)/);
    assert.match(text, /pptx\(plan\)/);
    assert.match(text, /generate_image/);
    assert.match(text, /generate_video/);
    assert.match(text, /gridcraft/);
    assert.equal(fs.existsSync("C:\\Modality3\\autocook-main\\src\\autocook\\generateHtml.ts"), true);
    assert.equal(fs.existsSync("C:\\Modality3\\autocook-main\\src\\autocook\\generatePptx.ts"), true);
  });

  it("stops a program that requires a network module", async () => {
    const deliverable = path.join(proofDir("guard"), "net.txt");
    const result = await runCode("require(\"node:https\");", { deliverable, inputsDir: "", turn: 1, maxTurns: 3 });
    assert.equal(fs.existsSync(deliverable), false);
    assert.match(result.gaps.join("\n"), /node:https/);
  });

  it("resolves an installed font without asking for a download", async () => {
    const deliverable = path.join(proofDir("font"), "font.txt");
    const result = await runCode(
      "const face = await font({ family: \"Arial\", style: \"Regular\" }); await writeFile(face.source + \" \" + face.family);",
      { deliverable, inputsDir: "", turn: 1, maxTurns: 3 },
    );
    assert.equal(result.written.length, 1);
    assert.match(fs.readFileSync(deliverable, "utf8"), /^installed Arial$/);
  });
});
