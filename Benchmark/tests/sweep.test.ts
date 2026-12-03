import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { captureHtml, MAX_SWEEP_SHOTS } from "@/views/htmlShots";
import { prepareFile } from "@/views/prepare";

const dir = path.join(process.cwd(), ".test-tmp", `sweep-${process.pid}`);

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Controls</title></head>
<body>
  <p id="state">state</p>
  <label>Explode <input id="explode" type="range" min="0" max="10" step="1" value="3"></label>
  <label for="seed">Seed</label> <input id="seed" type="number" value="7">
  <div class="row"><span>Quality</span><select id="quality"><option value="low">Low</option><option value="mid" selected>Medium</option><option value="high">High</option></select></div>
  <label><input id="shadows" type="checkbox" checked> Shadows</label>
  <input id="title" type="text" aria-label="Title" value="A fruit">
  <input id="hidden" type="range" style="display:none">
  <button id="regen">Regenerate</button>
  <script>
    let presses = 0;
    const show = () => {
      document.getElementById("state").textContent = [
        "explode=" + document.getElementById("explode").value,
        "seed=" + document.getElementById("seed").value,
        "quality=" + document.getElementById("quality").value,
        "shadows=" + document.getElementById("shadows").checked,
        "presses=" + presses,
      ].join(" ");
      document.body.style.background = "hsl(" + (Number(document.getElementById("explode").value) * 30) + ", 60%, 80%)";
    };
    for (const id of ["explode", "seed", "quality", "shadows"]) document.getElementById(id).addEventListener("input", show);
    document.getElementById("regen").addEventListener("click", () => { presses += 1; show(); });
    show();
  </script>
</body></html>`;

describe("the control sweep of an HTML page", () => {
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("uses each control in turn, photographs it, puts it back, and presses each button once", async () => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "index.html"), PAGE);
    const capture = await captureHtml({ dir, entry: "index.html" });
    expect(capture.failure).toBeNull();
    expect(capture.consoleErrors).toEqual([]);
    const sweep = capture.sweep!;
    expect(sweep.controls).toEqual([
      { name: "Explode", kind: "slider", was: "3", range: "0 to 10" },
      { name: "Seed", kind: "number", was: "7", range: null },
      { name: "Quality", kind: "select", was: "mid", range: null },
      { name: "Shadows", kind: "checkbox", was: "on", range: null },
      { name: "Title", kind: "text", was: "A fruit", range: null },
      { name: "Regenerate", kind: "button", was: "", range: null },
    ]);
    expect(sweep.shots.map((shot) => `${sweep.controls[shot.control]!.name}: ${shot.did}`)).toEqual([
      "Explode: set to 0, its minimum",
      "Explode: set to 10, its maximum",
      "Seed: changed to 8, with Enter pressed",
      'Quality: set to "Low"',
      'Quality: set to "High"',
      "Shadows: switched off",
      "Regenerate: pressed once",
    ]);
    expect(sweep.shots.length).toBeLessThanOrEqual(MAX_SWEEP_SHOTS);
    expect(sweep.notes).toEqual([]);
    // Each photograph is a real picture, and the two ends of the slider look different.
    for (const shot of sweep.shots) expect(shot.bytes.byteLength).toBeGreaterThan(2_000);
    expect(Buffer.from(sweep.shots[0]!.bytes).equals(Buffer.from(sweep.shots[1]!.bytes))).toBe(false);
  }, 120_000);

  it("puts the sweep into the view both the model and the judge get, in words and pictures", async () => {
    const view = await prepareFile({ id: "o1", name: "index.html", absPath: path.join(dir, "index.html"), site: { dir, entry: "index.html" } }, "CONSIDERED OUTPUT", "judge", { delivered: true });
    const text = view.parts.filter((part): part is string => typeof part === "string").join("\n");
    expect(text).toContain("CONTROL SWEEP (desktop view, after the two screenshots): the platform found 6 control(s)");
    expect(text).toContain('1. "Explode" (slider, 0 to 10, was 3): photographed set to 0, its minimum; and set to 10, its maximum');
    expect(text).toContain('5. "Title" (text box, was A fruit): not changed (it does not hold a number)');
    expect(text).toContain('6. "Regenerate" (button): photographed pressed once');
    expect(text).toContain("its controls were used only in the control sweep described below");
    const labels = view.parts.flatMap((part) => (typeof part !== "string" && part.kind === "inline" ? [part.label] : []));
    expect(labels.filter((label) => label.includes("control sweep"))).toHaveLength(7);
    expect(labels).toContain('CONSIDERED OUTPUT: index.html (id o1) — control sweep, desktop first screen: slider "Explode" set to 10, its maximum (it was 3)');

    const own = await prepareFile({ id: "o1", name: "index.html", absPath: path.join(dir, "index.html"), site: { dir, entry: "index.html" } }, "YOUR FILE", "model", { includeSource: false, delivered: true });
    const ownText = own.parts.filter((part): part is string => typeof part === "string").join("\n");
    expect(ownText).toContain("Its controls were then used one at a time and photographed (the control sweep below).");
    expect(own.parts.filter((part) => typeof part !== "string" && part.kind === "inline")).toHaveLength(4 + 7);
  }, 120_000);

  it("says so when a page has no control", async () => {
    const bare = path.join(dir, "bare");
    fs.mkdirSync(bare, { recursive: true });
    fs.writeFileSync(path.join(bare, "index.html"), "<!doctype html><html><body><h1>Nothing to press</h1></body></html>");
    const capture = await captureHtml({ dir: bare, entry: "index.html" });
    expect(capture.sweep).toEqual({ controls: [], shots: [], notes: [] });
    const view = await prepareFile({ id: "o2", name: "index.html", absPath: path.join(bare, "index.html"), site: { dir: bare, entry: "index.html" } }, "CONSIDERED OUTPUT", "judge", { delivered: true });
    const text = view.parts.filter((part): part is string => typeof part === "string").join("\n");
    expect(text).toContain("CONTROL SWEEP: the page has no slider, number box, text box, drop-down, tick box or button that the platform could find.");
    expect(text).toContain("nothing on it was clicked or typed");
  }, 120_000);
});
