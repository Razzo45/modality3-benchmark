import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { extractCode, extractJson, replyGenerationConfig } from "../../loop.mjs";
import { checkCall } from "../../sandbox/engines.mjs";

describe("unit", () => {
  it("takes a program out of a javascript fence", () => {
    const code = extractCode("```javascript\nawait html({ entry: \"index.html\" });\n```");
    assert.equal(code, "await html({ entry: \"index.html\" });");
  });

  it("leaves reply tokens for the program by capping thinking at LOW", () => {
    const config = replyGenerationConfig(32768);
    assert.equal(config.maxOutputTokens, 32768);
    assert.deepEqual(config.thinkingConfig, { thinkingLevel: "LOW" });
  });

  it("treats a reply with no program as empty", () => {
    assert.equal(extractCode("I will think about the page."), "");
    assert.equal(extractCode("```json\n{\"deliverables\":[]}\n```"), "");
  });

  it("reads criteria JSON from a bare reply and a fenced reply", () => {
    const bare = extractJson("{\"criteria\":[{\"id\":\"c1\",\"check\":\"a canvas\"}]}");
    assert.equal(bare.criteria[0].id, "c1");
    const fenced = extractJson("```json\n{\"deliverables\":[{\"filename\":\"page.html\"}]}\n```");
    assert.equal(fenced.deliverables[0].filename, "page.html");
  });

  it("offers Craft commands that carry a default, a menu, or a preset name", () => {
    assert.equal(checkCall("photocraft", "edit.fill").ok, true);
    assert.equal(checkCall("gridcraft", "file.new").ok, true);
    assert.equal(checkCall("deckcraft", "file.new").ok, true);
    assert.match(checkCall("photocraft", "not-a-command").error, /not a command/);
  });
});
