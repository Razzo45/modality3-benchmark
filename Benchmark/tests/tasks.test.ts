import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { composeTaskInstructions } from "@/compose/instructions";
import { briefFollowUp, planSystem } from "@/compose/plan";
import { criteriaSystem, reviseSystem, taskParts } from "@/harness/prompts";
import { AUTORATER_SYSTEM } from "@/judge/autorater";
import { resolveGradeFiles } from "@/judge/fileScope";
import { filesByName, listTasks, loadTask } from "@/tasks";

const ID = "5ac1f874-threejs-website";

describe("the three.js pilot task", () => {
  const task = loadTask(ID);

  it("loads the body, the inputs and the rubric", () => {
    expect(listTasks().map((row) => row.id)).toEqual([ID, "4a2443c0-slides", "ee4947c6-image", "a47b3dc6-vector", "19a973f9-video-combined", "check-generated-media"]);
    // The platform's own check task is marked, so it can never be taken for a benchmark task.
    expect(listTasks().filter((row) => row.check).map((row) => row.id)).toEqual(["check-generated-media"]);
    expect(task.rubric).toHaveLength(50);
    expect(task.rubric.map((row) => row.seat)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    expect(task.rubric.every((row) => row.scope === "output" && row.inputFileIds.length === 0 && row.outputFile === null)).toBe(true);
    expect(task.inputFiles.map((file) => file.name)).toEqual(["reference-pomegranate-02.png", "reference-pomegranate-01.png"]);
    expect(task.inputFiles.map((file) => file.bytes)).toEqual([634355, 1670295]);
    expect([...filesByName(task).keys()]).toEqual(["reference-pomegranate-02.png", "reference-pomegranate-01.png"]);
  });

  it("keeps the task body byte for byte as it is in the GDP case study pack", () => {
    expect(task.bodySha256).toBe("f2e68ea39473fd2a20bd68a6eca9c7e83987f923ed81ba8a8f6295d836d4bcaf");
    expect(Buffer.byteLength(task.body)).toBe(2279);
  });

  it("does not carry acceptance criteria", () => {
    const names = fs.readdirSync(task.dir);
    expect(names.sort()).toEqual(["inputs", "inputs-manifest.json", "meta.json", "rubric.json", "task-body.md"]);
    expect(fs.existsSync(path.join(task.dir, "acceptance-criteria.md"))).toBe(false);
  });

  it("puts no rubric statement, rubric note or input role into anything a tested model is told", () => {
    const told = [
      criteriaSystem(),
      planSystem(),
      briefFollowUp(),
      reviseSystem(),
      composeTaskInstructions([{ deliverable: "html", id: "a", filename: "index.html" }], task.inputFiles.map((file) => file.name)),
      ...taskParts(task.body, []).map((part) => (part.type === "text" ? part.text : "")),
    ].join("\n");
    for (const row of task.rubric) expect(told).not.toContain(row.statement);
    expect(told).not.toMatch(/Style reference|Regular input/);
    expect(told).not.toMatch(/rubric|autorater|\bjudge\b/i);
    // The judge's instructions are a different text, never sent to the tested model.
    expect(told).not.toContain(AUTORATER_SYSTEM.slice(0, 60));
  });
});

describe("the slides, image, vector and video pilot tasks", () => {
  const cases = [
    { id: "4a2443c0-slides", inputs: 12, sha: "834b57137864066b9825cea3b91004070aeca41631a3101b5656286eb60e1edf", bytes: 744 },
    { id: "ee4947c6-image", inputs: 7, sha: "25a2a13e33fc11ad08acc3a3e0262054b06226536669dd79faf755d25001f184", bytes: 3188 },
    { id: "a47b3dc6-vector", inputs: 12, sha: "cd25a9081a5a5d1d2056d477d438ecbf5bc15abb6e7659cdc714dcf45cfe27d2", bytes: 3466 },
    { id: "19a973f9-video-combined", inputs: 19, sha: "2a2b219da985db08c38810cb972953870883e79f98ecfd2759e0fc3bc6a17953", bytes: 1345 },
  ];
  const deliverableOf = (id: string) =>
    id.endsWith("slides")
      ? { deliverable: "pptx" as const, filename: "Deck.pptx" }
      : id.endsWith("vector")
        ? { deliverable: "pdf" as const, filename: "Fascia.pdf" }
        : id.endsWith("combined")
          ? { deliverable: "video" as const, filename: "Promo.mp4" }
          : { deliverable: "image" as const, filename: "Logo.png" };

  it.each(cases)("$id loads with its body unchanged, 50 statements and every attached file", ({ id, inputs, sha, bytes }) => {
    const task = loadTask(id);
    expect(task.bodySha256).toBe(sha);
    expect(Buffer.byteLength(task.body)).toBe(bytes);
    expect(task.rubric).toHaveLength(50);
    expect(task.inputFiles).toHaveLength(inputs);
    for (const file of task.inputFiles) expect(fs.statSync(file.absPath).size, file.name).toBe(file.bytes);
    expect(fs.readdirSync(task.dir).sort()).toEqual(["inputs", "inputs-manifest.json", "meta.json", "rubric.json", "task-body.md"]);
  });

  it("gives a statement that needs input files but names none the files its wording points at", () => {
    const task = loadTask("ee4947c6-image");
    const needing = task.rubric.filter((row) => row.scope === "inputs");
    expect(needing.map((row) => row.id)).toEqual(["s021", "s022"]);
    const documents = task.inputFiles.filter((file) => /\.(docx|pdf)$/i.test(file.name)).map((file) => file.id);
    for (const row of needing) {
      expect(row.inputFileIds).toEqual(documents);
      const resolved = resolveGradeFiles<{ id: string; name: string }>(row, [{ id: "D1", name: "logo.png" }], task.inputFiles);
      expect(resolved.ok).toBe(true);
    }
    for (const row of task.rubric.filter((r) => r.scope === "output")) expect(row.inputFileIds).toEqual([]);
  });

  it.each(cases)("$id: nothing the tested model is told carries a rubric statement", ({ id }) => {
    const task = loadTask(id);
    const told = [
      composeTaskInstructions([{ ...deliverableOf(id), id: "a" }], task.inputFiles.map((file) => file.name)),
      ...taskParts(task.body, []).map((part) => (part.type === "text" ? part.text : "")),
    ].join("\n");
    for (const row of task.rubric) expect(told).not.toContain(row.statement);
    expect(told).not.toMatch(/Style reference|Regular input/);
  });
});
