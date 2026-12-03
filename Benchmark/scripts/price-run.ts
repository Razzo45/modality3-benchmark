/**
 * Work out the cost of a finished run from its token counts, for a run made before prices were
 * entered with it. No model is called.
 *
 *   npx tsx scripts/price-run.ts <run id> <input $ per million> <output $ per million> [cached input $ per million]
 *
 * Every call that has no cost in calls.jsonl gets one, marked as worked out from prices. A call
 * whose cost the API reported is left as it is. The prices are saved in run.json and the totals
 * in each task's score.json are updated.
 */
import fs from "node:fs";
import path from "node:path";
import { loadEnvLocal } from "../src/config";
import { readRun, taskDir, writeRun, type CallRecord } from "../src/harness/store";
import { costOf } from "../src/results/price";
import { readJson, readLines, writeJson } from "../src/util";

loadEnvLocal();
const [runId, input, output, cached] = process.argv.slice(2);
const prices = { priceInput: Number(input), priceOutput: Number(output), priceCached: cached === undefined ? null : Number(cached) };
if (!runId || !Number.isFinite(prices.priceInput) || !Number.isFinite(prices.priceOutput)) {
  console.error("Usage: npx tsx scripts/price-run.ts <run id> <input $ per million> <output $ per million> [cached input $ per million]");
  process.exit(1);
}
const run = readRun(runId);
if (!run) {
  console.error(`Run ${runId} was not found.`);
  process.exit(1);
}
let total = 0;
for (const taskId of run.taskIds) {
  const dir = taskDir(runId, taskId);
  const file = path.join(dir, "calls.jsonl");
  if (!fs.existsSync(file)) continue;
  const rows = readLines<CallRecord>(file).map((row) => {
    if (row.costUsd !== null && row.costFrom !== "prices") return row;
    const cost = costOf(row, prices);
    return cost === null ? row : { ...row, costUsd: cost, costFrom: "prices" as const };
  });
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
  const costs = rows.map((row) => row.costUsd).filter((value): value is number => typeof value === "number");
  const sum = Math.round(costs.reduce((a, b) => a + b, 0) * 1e6) / 1e6;
  total += sum;
  const scoreFile = path.join(dir, "score.json");
  const score = readJson<{ tested?: { costUsd: number | null } }>(scoreFile);
  if (score?.tested) writeJson(scoreFile, { ...score, tested: { ...score.tested, costUsd: costs.length ? sum : null } });
  console.log(`${taskId}: ${rows.length} calls, $${sum.toFixed(4)}`);
}
writeRun({ ...run, model: { ...run.model, settings: { ...run.model.settings, ...prices } } });
console.log(`Run ${runId}: $${total.toFixed(4)} for the tested model, at $${prices.priceInput} in and $${prices.priceOutput} out per million tokens.`);
