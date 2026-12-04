/**
 * A stand-in model. It needs no key and no network, and walks every stage of a
 * run: criteria, plan, briefs, one HTML file, an edit on turn 2, FINAL on turn 3.
 * Its replies are fixed, so a run with it proves the platform, not a model.
 *
 * The model id picks a behaviour, used by the tests and for trying the error paths:
 *   mock               the plain run
 *   mock-cutoff        the first file reply stops at the output limit and is continued
 *   mock-repair        the first file reply cannot be built; the one repair request succeeds
 *   mock-broken        every file reply is unbuildable, so the run stops on turn 1
 *   mock-bad-edit      turn 2 edits never apply, so the run stops on turn 2
 *   mock-fail-once     the first turn-2 call fails like a dropped connection; a resume succeeds
 *   mock-leak          the first turn-2 call fails with an error text that contains the key
 *   mock-no-final      never says FINAL, so the run ends when the turns run out
 *   mock-all-thinking  the file reply uses the whole output limit and holds no text
 *   mock-media         three files of generated media (a picture, a clip, a spoken line); turn 2 changes the picture's prompt, turn 3 says FINAL
 *   mock-media-missing as mock-media, and the first spoken-line reply names no voice, which the speech generator needs; the repair request names one
 *   mock-media-refused as mock-media, and the first picture reply is one the generator refuses; the repair request is accepted
 *   mock-media-down    as mock-media, and the picture generator fails like an outage, so the run stops as the platform's fault
 *
 * In a Modality 3 run (the model writes a program) the same ids walk the same story with programs:
 * turn 1 plans and writes the page, turn 2 inspects and patches it, turn 3 says FINAL. Three more ids are for that kind of run only:
 *   mock-program-error the first program throws; the model is shown the error and its one corrected program works
 *   mock-program-empty neither the program nor its correction writes a file, so the run stops on turn 1 with nothing delivered
 *   mock-program-png   delivers a PNG drawn with sharp instead of a page, and says FINAL on turn 2
 *   mock-both-errors   the first reply's program fails and its page throws; both are reported at once and one edit block corrects the page
 *   mock-wrong-type    delivers an SVG drawing named .png; the model is told the bytes are not a PNG and its corrected reply makes a real one
 *   mock-page-error    the first page throws in the browser; the model is shown the console error and its corrected page loads cleanly
 */
import { ModelCallError } from "./errors";
import type { ModelClient, ModelReply, ModelRequest, ModelSpec } from "./types";

const FAILED_ONCE: Set<string> = ((globalThis as { __benchMockFailed?: Set<string> }).__benchMockFailed ??= new Set());

const PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pomegranite cross-section</title>
<style>
  html, body { margin: 0; height: 100%; background: #14080a; color: #f4e9e4; font: 14px/1.4 system-ui, sans-serif; overflow: hidden; }
  #panel { position: fixed; left: 16px; top: 16px; padding: 12px 14px; background: rgba(20, 8, 10, .72); border: 1px solid #5b1f2a; border-radius: 10px; }
  #panel label { display: block; margin: 6px 0 2px; }
  #panel input { width: 180px; }
</style>
</head>
<body>
<div id="panel">
  <strong>Pomegranate</strong>
  <label for="seed">Seed</label>
  <input id="seed" type="number" value="7" min="0" step="1">
  <label for="explode">Explode</label>
  <input id="explode" type="range" min="0" max="1" step="0.01" value="0">
  <label for="speed">Turntable speed</label>
  <input id="speed" type="range" min="0" max="2" step="0.01" value="0.4">
</div>
<script src="https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js"></script>
<script>
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(45, innerWidth / innerHeight, 0.1, 100);
  camera.position.set(0, 1.2, 5);
  camera.lookAt(0, 0, 0);
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setSize(innerWidth, innerHeight);
  document.body.appendChild(renderer.domElement);
  scene.add(new THREE.HemisphereLight(0xfff1e0, 0x2a0a10, 1.1));
  const key = new THREE.DirectionalLight(0xffffff, 0.9);
  key.position.set(3, 4, 5);
  scene.add(key);
  const fruit = new THREE.Group();
  scene.add(fruit);
  let arils = [];
  function rng(seed) { let s = seed >>> 0 || 1; return () => ((s = Math.imul(s ^ (s >>> 15), 2246822507) ^ Math.imul(s ^ (s >>> 13), 3266489909)) >>> 0) / 4294967296; }
  function build(seed) {
    for (const child of [...fruit.children]) { fruit.remove(child); child.geometry.dispose(); child.material.dispose(); }
    arils = [];
    const rand = rng(seed);
    const skin = new THREE.Mesh(new THREE.SphereGeometry(1.5, 48, 32, 0, Math.PI), new THREE.MeshStandardMaterial({ color: 0x8e1b2a, roughness: 0.55, side: THREE.DoubleSide }));
    skin.rotation.y = Math.PI;
    fruit.add(skin);
    const count = 90 + Math.floor(rand() * 60);
    for (let i = 0; i < count; i++) {
      const r = 0.25 + rand() * 1.05, a = rand() * Math.PI * 2;
      const home = new THREE.Vector3(Math.cos(a) * r, Math.sin(a) * r, 0.05 + rand() * 0.25);
      const aril = new THREE.Mesh(new THREE.SphereGeometry(0.09 + rand() * 0.04, 12, 10), new THREE.MeshStandardMaterial({ color: 0xc81f3c, roughness: 0.2, transparent: true, opacity: 0.9 }));
      aril.userData.home = home;
      aril.position.copy(home);
      fruit.add(aril);
      arils.push(aril);
    }
    explode();
  }
  function explode() {
    const t = Number(document.getElementById('explode').value);
    for (const aril of arils) aril.position.copy(aril.userData.home).multiplyScalar(1 + t * 1.4);
  }
  document.getElementById('seed').addEventListener('change', (e) => build(Number(e.target.value)));
  document.getElementById('explode').addEventListener('input', explode);
  addEventListener('resize', () => { camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix(); renderer.setSize(innerWidth, innerHeight); });
  build(7);
  let last = performance.now();
  function frame(now) {
    const dt = (now - last) / 1000; last = now;
    fruit.rotation.y += dt * Number(document.getElementById('speed').value);
    renderer.render(scene, camera);
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
</script>
</body>
</html>
`;

const FPS_OLD = `  let last = performance.now();
  function frame(now) {
    const dt = (now - last) / 1000; last = now;`;
const FPS_NEW = `  const fps = document.createElement('div');
  fps.id = 'fps';
  fps.style.cssText = 'position:fixed;right:16px;top:16px;font:12px monospace;color:#f4e9e4';
  document.body.appendChild(fps);
  let last = performance.now(), frames = 0, since = last;
  function frame(now) {
    const dt = (now - last) / 1000; last = now;
    frames += 1;
    if (now - since >= 500) { fps.textContent = Math.round((frames * 1000) / (now - since)) + ' fps'; frames = 0; since = now; }`;

const CRITERIA = [
  "The deliverable is one self-contained HTML file.",
  "three.js r128 is loaded from a CDN and nothing else is loaded from the network.",
  "The page title spells the fruit's name correctly.",
  "A seed input rebuilds the fruit, and the same seed gives the same fruit.",
  "An explode slider moves the arils between packed and exploded positions.",
  "A frames-per-second counter is visible on the page.",
];

function composition(): string {
  return JSON.stringify({
    deliverables: [{ id: "pomegranate", filename: "index.html", kind: "html", entry: "index.html", files: [{ path: "index.html", content: PAGE }] }],
  });
}

const MEDIA_PLAN = [
  { deliverable: "image", id: "apple", filename: "apple.png", note: "The picture of the apple." },
  { deliverable: "video", id: "turn", filename: "apple-turn.mp4", note: "The apple turning." },
  { deliverable: "audio", id: "line", filename: "apple-line.mp3", note: "The spoken line." },
];

/** One file of the generated-media run. The stand-in generators read the words in square brackets. */
function mediaFile(mode: string, file: string | undefined, repairing: boolean): string {
  const name = (file ?? "").toLowerCase();
  if (name.endsWith(".mp4")) {
    const clips = [{ prompt: "One red apple turning slowly on a white table.", duration_sec: 2, aspect: "16:9", resolution: "480p", references: ["apple-reference.png"] }];
    return JSON.stringify({ deliverables: [{ id: "turn", filename: "apple-turn.mp4", kind: "video", clips }] });
  }
  if (name.endsWith(".mp3")) {
    return JSON.stringify({ deliverables: [{ id: "line", filename: "apple-line.mp3", kind: "audio", speech: [{ text: "One apple, picked this morning.", format: "mp3", ...(mode === "mock-media-missing" && !repairing ? {} : { voice: "sarah" }) }] }] });
  }
  const marker = mode === "mock-media-refused" && !repairing ? " [stand-in: refuse]" : mode === "mock-media-down" ? " [stand-in: outage]" : "";
  return JSON.stringify({
    deliverables: [{ id: "apple", filename: "apple.png", kind: "image", width: 1024, height: 1024, source: { kind: "generate", prompt: `One red apple on a plain white table.${marker}`, aspect: "1:1", references: ["apple-reference.png"] } }],
  });
}

function unbuildable(): string {
  // An html entry with no files cannot be built.
  return JSON.stringify({ deliverables: [{ id: "pomegranate", filename: "index.html", kind: "html" }] });
}

function assessment(metUpTo: number, turnsToFinal: number) {
  return {
    criteria: CRITERIA.map((_, i) => ({ id: `c${i + 1}`, met: i !== 2 && i !== 5 ? true : metUpTo >= 6, note: "Mock model: fixed answer." })),
    all_met: metUpTo >= 6,
    turns_to_final: turnsToFinal,
  };
}

/** The program of one turn of a Modality 3 run: the reply is the program's text itself. `last` is what the platform said last. */
function programText(mode: string, turn: number, last: string): string {
  const fixing = /You may send one corrected reply/.test(last);
  const head = `const fs = require("fs");\nconst path = require("path");\nconst file = path.join(DELIVERABLES, "index.html");\n`;
  if (mode === "mock-program-empty") return `console.log("this program writes nothing");`;
  if (mode === "mock-wrong-type") {
    // A file named .png whose bytes are not a picture, then the real picture.
    if (!fixing) return `=== FILE: deliverables/mark.png ===\n<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#00604D"/></svg>\n=== END FILE ===\n`;
    return `=== PROGRAM ===\nconst sharp = require("sharp");\nconst fs = require("fs");\nconst file = DELIVERABLES + "/mark.png";\nconst svg = fs.readFileSync(file);\nawait sharp(svg).png().toFile(file + ".tmp.png");\nfs.renameSync(file + ".tmp.png", file);\n=== END PROGRAM ===\n`;
  }
  if (mode === "mock-program-png") {
    return `const sharp = require("sharp");\nconst path = require("path");\nconst out = path.join(DELIVERABLES, "mark.png");\nconst svg = '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#00604D"/><circle cx="320" cy="180" r="90" fill="#FF9E0B"/></svg>';\nawait sharp(Buffer.from(svg)).png().toFile(out);\nconst meta = await sharp(out).metadata();\nif (meta.width !== 640) throw new Error("wrong width");\nconsole.log("wrote", meta.width, "x", meta.height);`;
  }
  if (turn === 1) {
    if (mode === "mock-program-error" && !fixing) return `${head}fs.writeFileSync(path.join(DELIVERABLES, "missing-folder", "index.html"), "x");`;
    // The page goes as itself, in a file block; the program only checks it.
    // The page of mock-page-error loads nothing from the network, so its check does not depend on this machine's connection.
    const plain = (script: string) => `<!DOCTYPE html>\n<html lang="en">\n<head><meta charset="utf-8"><title>Pomegranate</title></head>\n<body>\n<h1>Pomegranate</h1>\n<p id="out">${"A plain page that stands in for the fruit. ".repeat(30)}</p>\n<script>\n  const label = \`seed \${7}\`;\n  ${script}\n  document.getElementById("out").textContent += label;\n</script>\n</body>\n</html>\n`;
    if (mode === "mock-both-errors") {
      // The page throws in the browser and the program asks for a module it may not have. One report must hold both, and one edit must be enough.
      const check = `${head}if (fs.statSync(file).size < 300) throw new Error("the page is too small");\nconsole.log("checked");`;
      if (!fixing) return `=== FILE: deliverables/index.html ===\n${plain("notDefinedAnywhere();")}=== END FILE ===\n=== PROGRAM ===\nrequire("worker_threads");\n${check}\n=== END PROGRAM ===\n`;
      return `=== EDIT: deliverables/index.html ===\n<<<<<<< FIND\n  notDefinedAnywhere();\n======= REPLACE\n>>>>>>> END\n=== END EDIT ===\n=== PROGRAM ===\n${check}\n=== END PROGRAM ===\n`;
    }
    const page = mode === "mock-page-error" ? plain(fixing ? "" : "notDefinedAnywhere();") : PAGE;
    return `=== FILE: deliverables/index.html ===\n${page}=== END FILE ===\n=== PROGRAM ===\n${head}if (fs.statSync(file).size < 1000) throw new Error("the page is too small");\nconsole.log("checked", fs.statSync(file).size, "bytes");\n=== END PROGRAM ===\n`;
  }
  if (turn > 2) return `console.log("looked again, changed nothing");`;
  // Turn 2 changes the page with an edit block: only the named lines change.
  const change = (find: string, replace: string) => `<<<<<<< FIND\n${find}\n======= REPLACE\n${replace}\n>>>>>>> END\n`;
  return `=== EDIT: deliverables/index.html ===\n${change("<title>Pomegranite cross-section</title>", "<title>Pomegranate cross-section</title>")}${change(FPS_OLD, FPS_NEW)}=== END EDIT ===\n=== PROGRAM ===\n${head}if (!fs.readFileSync(file, "utf8").includes("fps")) throw new Error("the counter is missing");\nconsole.log("patched");\n=== END PROGRAM ===\n`;
}

function lastUserText(request: ModelRequest): string {
  const turn = [...request.turns].reverse().find((item) => item.role === "user");
  return (turn?.parts ?? []).map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

export function createMockClient(spec: ModelSpec, getKey: () => string): ModelClient {
  const mode = spec.modelId.trim().toLowerCase();

  const answer = (request: ModelRequest): { text: string; stop: ModelReply["stop"] } => {
    const { step, turn, runId, taskId } = request.meta;
    const prior = request.turns.find((item) => item.role === "assistant");
    const repairing = /could not be (built|applied)/i.test(lastUserText(request));
    if (step === "criteria") return { text: JSON.stringify({ criteria: CRITERIA.map((check, i) => ({ id: `c${i + 1}`, check })) }), stop: "stop" };
    if (step === "plan") {
      if (mode.startsWith("mock-media")) return { text: JSON.stringify({ deliverables: MEDIA_PLAN }), stop: "stop" };
      return { text: JSON.stringify({ deliverables: [{ deliverable: "html", id: "pomegranate", filename: "index.html", note: "The interactive three.js page." }] }), stop: "stop" };
    }
    if (step === "briefs") {
      if (mode.startsWith("mock-media")) {
        return { text: JSON.stringify({ shared: "The same red apple in every file.", deliverables: MEDIA_PLAN.map((row) => ({ id: row.id, filename: row.filename, brief: row.note })) }), stop: "stop" };
      }
      return {
        text: JSON.stringify({
          shared: "One self-contained page. three.js r128 from cdnjs. Deep red palette on a near-black ground.",
          deliverables: [{ id: "pomegranate", filename: "index.html", brief: "A halved pomegranate with seeded arils, an explode slider, a seed input and a turntable." }],
        }),
        stop: "stop",
      };
    }
    if (step === "file") {
      if (mode.startsWith("mock-media")) return { text: mediaFile(mode, request.meta.file, repairing), stop: "stop" };
      if (mode === "mock-all-thinking") return { text: "", stop: "length" };
      if (mode === "mock-broken") return { text: unbuildable(), stop: "stop" };
      if (mode === "mock-repair" && !repairing) return { text: unbuildable(), stop: "stop" };
      const full = composition();
      if (mode === "mock-cutoff") {
        const cut = Math.floor(full.length / 2);
        return prior ? { text: full.slice(cut), stop: "stop" } : { text: full.slice(0, cut), stop: "length" };
      }
      return { text: full, stop: "stop" };
    }
    if (step === "revise") {
      if (mode === "mock-wrong-type") return { text: JSON.stringify({ assessment: assessment(6, 0), status: "FINAL", edits: [] }), stop: "stop" };
      if (mode === "mock-program-png") return { text: JSON.stringify({ assessment: assessment(6, 0), status: "FINAL", edits: [] }), stop: "stop" };
      if (mode.startsWith("mock-media")) {
        // Turn 2 changes one item, so that one is made again and the other two are reused.
        if (turn === 2) return { text: JSON.stringify({ assessment: assessment(4, 1), status: "REVISE", edits: [{ op: "set", file: "apple", path: "/source/prompt", value: "One red apple with a green leaf on a plain white table." }] }), stop: "stop" };
        return { text: JSON.stringify({ assessment: assessment(6, 0), status: "FINAL", edits: [] }), stop: "stop" };
      }
      const once = `${runId}/${taskId}/${turn}`;
      if (turn === 2 && (mode === "mock-fail-once" || mode === "mock-leak") && !FAILED_ONCE.has(once)) {
        FAILED_ONCE.add(once);
        if (mode === "mock-leak") throw new ModelCallError("auth", `The API rejected the key ${getKey()} (Authorization: Bearer ${getKey()}).`, 401);
        throw new ModelCallError("transport", "The connection dropped before the reply finished (mock failure).");
      }
      if (mode === "mock-bad-edit") {
        return {
          text: JSON.stringify({
            assessment: assessment(4, 1),
            status: "REVISE",
            edits: [{ op: "patch", file: "pomegranate", path: "/files/0/content", find: "this text is not in the file", replace: "x" }],
          }),
          stop: "stop",
        };
      }
      if (turn === 2) {
        return {
          text: JSON.stringify({
            assessment: assessment(4, 1),
            status: "REVISE",
            edits: [
              { op: "patch", file: "pomegranate", path: "/files/0/content", find: "<title>Pomegranite cross-section</title>", replace: "<title>Pomegranate cross-section</title>" },
              { op: "patch", file: "pomegranate", path: "/files/0/content", find: FPS_OLD, replace: FPS_NEW },
            ],
          }),
          stop: "stop",
        };
      }
      if (mode === "mock-no-final") {
        return {
          text: JSON.stringify({
            assessment: assessment(6, 1),
            status: "REVISE",
            edits: [{ op: "set", file: "pomegranate", path: "/entry", value: "index.html" }],
          }),
          stop: "stop",
        };
      }
      return { text: JSON.stringify({ assessment: assessment(6, 0), status: "FINAL", edits: [] }), stop: "stop" };
    }
    if (step === "program") {
      const full = programText(mode, turn, lastUserText(request));
      if (mode === "mock-cutoff" && turn === 1) {
        // The program that carries the whole page stops at the output limit, half-way through, and is continued.
        const cut = Math.floor(full.length / 2);
        return /stopped early/i.test(lastUserText(request)) ? { text: full.slice(cut), stop: "stop" } : { text: full.slice(0, cut), stop: "length" };
      }
      return { text: full, stop: "stop" };
    }
    throw new ModelCallError("bad_request", `The mock model does not know the step "${step}".`);
  };

  return {
    spec,
    describe: (request) => ({
      model: spec.modelId,
      ...(request.phase ? { phase: request.phase } : {}),
      system: request.system,
      turns: request.turns.map((turn) => ({
        role: turn.role,
        parts: turn.parts.map((part) => {
          if (part.type === "text") return part;
          if (part.type === "file") return { type: "file", mime: part.mime, label: part.label, bytes: part.bytes };
          return { type: "image", mime: part.mime, label: part.label, bytes: Math.round((part.data.length * 3) / 4) };
        }),
      })),
    }),
    async call(request) {
      const started = Date.now();
      const { text, stop } = answer(request);
      const inputChars =
        request.system.length +
        request.turns.reduce((sum, turn) => sum + turn.parts.reduce((n, part) => n + (part.type === "text" ? part.text.length : 6000), 0), 0);
      const inputTokens = Math.ceil(inputChars / 4);
      const outputTokens = !text && stop === "length" ? (request.maxOutputTokens ?? spec.settings.maxOutputTokens) : Math.ceil(text.length / 4);
      return {
        text,
        stop,
        rawStop: stop,
        usage: { inputTokens, outputTokens, reasoningTokens: 0, cachedTokens: 0, totalTokens: inputTokens + outputTokens },
        costUsd: 0,
        latencyMs: Date.now() - started,
        attempts: 1,
        model: spec.modelId,
        provider: "mock",
      };
    },
  };
}
