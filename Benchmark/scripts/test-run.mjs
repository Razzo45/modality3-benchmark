/**
 * Starts a TEST run of the platform against a real model on OpenRouter, the way the
 * run form does: one POST to the running app, with the key in the request and
 * nowhere else. The run is marked as a test run, so its score is never taken for a
 * benchmark result.
 *
 * The key used is the platform's own OpenRouter key from .env.local. The user
 * approved that for test runs of the platform only (26 November 2026). The key is
 * read here, sent to the app on this machine, and never printed or written.
 *
 *   node scripts/test-run.mjs <model id> [turns] [settings as JSON]
 *   node scripts/test-run.mjs anthropic/claude-haiku-5.5 3 '{"reasoningEffort":"low"}'
 *   node scripts/test-run.mjs --resume <run id>      retry a stopped test run from its failed step
 *
 * The app must be running (npm run dev). Paid: the tested model's calls and the judge.
 * Variables: BENCH_API (openai-compatible, anthropic or openai-responses), BENCH_TASKS
 * (task ids separated by commas), BENCH_APP_URL.
 */
import fs from "node:fs";
import path from "node:path";

const [, , modelId, turns = "3", settingsJson = "{}"] = process.argv;
if (!modelId) {
  console.error("Give a model id, exactly as OpenRouter writes it.");
  process.exit(2);
}
const root = path.resolve(import.meta.dirname, "..");
const app = process.env.BENCH_APP_URL ?? "http://127.0.0.1:3000";
// OpenRouter also answers in the Anthropic Messages and OpenAI Responses formats at the same
// base URL, so those two adapters can be tried against it: BENCH_API=anthropic or openai-responses.
const api = process.env.BENCH_API ?? "openai-compatible";
const env = fs.existsSync(path.join(root, ".env.local")) ? fs.readFileSync(path.join(root, ".env.local"), "utf8") : "";
const key = (env.match(/^\s*OPENROUTER_API_KEY\s*=\s*(.*)\s*$/m)?.[1] ?? "").trim().replace(/^(["'])(.*)\1$/, "$2");
if (!key) {
  console.error("OPENROUTER_API_KEY is not set in .env.local.");
  process.exit(2);
}
const tasks = fs.readdirSync(path.join(root, "packs")).sort().flatMap((version) => fs.readdirSync(path.join(root, "packs", version)).filter((name) => fs.statSync(path.join(root, "packs", version, name)).isDirectory()));
const taskIds = process.env.BENCH_TASKS ? process.env.BENCH_TASKS.split(",") : tasks.slice(0, 1);

const resuming = modelId === "--resume";
const started = resuming
  ? await fetch(`${app}/api/runs/${turns}/resume`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "retry", key }) })
  : await fetch(`${app}/api/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: { api, baseUrl: "https://openrouter.ai/api/v1", modelId, settings: JSON.parse(settingsJson) }, key, turns: Number(turns), test: true, taskIds }),
    });
const body = await started.json();
if (!started.ok) {
  console.error(`The app refused the run: ${body.error}`);
  process.exit(1);
}
if (resuming) body.id = turns;
console.log(`Test run ${body.id} ${resuming ? "retried from its failed step" : "started"}: ${app}/runs/${body.id}`);

let last = "";
for (;;) {
  const data = await (await fetch(`${app}/api/runs/${body.id}`)).json();
  const task = data.tasks[0];
  const step = `${data.run.status}: ${task.state?.step ?? ""}`;
  if (step !== last) console.log(`${new Date().toLocaleTimeString("en-GB")}  ${step}`);
  last = step;
  if (data.run.status !== "running") {
    if (task.error) console.log(`Stopped: ${task.error.message}\n${JSON.stringify(task.error.diagnosis ?? null)}`);
    const calls = task.calls;
    const sum = (name) => calls.reduce((n, call) => n + (call[name] ?? 0), 0);
    console.log(`Model calls: ${calls.length}, failed ${calls.filter((call) => call.error).length}, tokens in ${sum("inputTokens")}, out ${sum("outputTokens")}, cost $${sum("costUsd").toFixed(4)}, providers ${[...new Set(calls.map((call) => call.provider).filter(Boolean))].join(", ")}`);
    if (task.score) {
      const s = task.score;
      console.log(`Score ${s.score} (passes ${s.passes.map((pass) => pass.percent.toFixed(0)).join(", ")}; spread ${s.spread.toFixed(1)}; unanswered ${s.errorCount}); ended by ${s.final.endedBy} at turn ${s.final.turn} of ${s.final.turnsUsed} used`);
      console.log(`Judge: ${s.judge.model}, providers ${JSON.stringify(s.judge.providers)}, calls ${s.usage.calls}, tokens in ${s.usage.promptTokens}, out ${s.usage.outputTokens}, cost $${(s.costUsd ?? 0).toFixed(4)}`);
    }
    break;
  }
  await new Promise((resolve) => setTimeout(resolve, 2000));
}
