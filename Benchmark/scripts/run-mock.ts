/**
 * One whole run from the command line, with the mock model: the model's own
 * checks, turn 1, the later turns, the build, the screenshots, the judge, the score.
 * It uses the real judge when .env.local has OPENROUTER_API_KEY and the mock judge
 * when it does not, and says which.
 *
 *   npm run pilot:mock                     the plain run
 *   npm run pilot:mock -- mock-repair      another mock behaviour (see src/providers/mock.ts)
 */
import path from "node:path";
import { DEFAULT_TURNS, judgeConfig, loadEnvLocal } from "../src/config";
import { describeRun } from "../src/harness/read";
import { startRun, waitFor } from "../src/harness/run";
import { runDir } from "../src/harness/store";
import { DEFAULT_SETTINGS } from "../src/providers";
import { listTasks } from "../src/tasks";

async function main(): Promise<void> {
  loadEnvLocal();
  const modelId = process.argv[2] ?? "mock";
  const judge = judgeConfig();
  const task = listTasks()[0]!;
  console.log(`Task: ${task.title} (${task.statements} statements, ${task.inputs} input files)`);
  console.log(`Tested model: ${modelId} (mock, no key, no network)`);
  console.log(judge.mock ? "Judge: MOCK. No OpenRouter key is set, so the score below is not a real score." : `Judge: ${judge.model} through OpenRouter (${judge.locked ? "the locked judge" : "not the locked judge"}).`);

  const run = startRun({ model: { api: "mock", baseUrl: "", modelId, settings: DEFAULT_SETTINGS }, key: "", turns: DEFAULT_TURNS, taskIds: [task.id] });
  let last = "";
  const timer = setInterval(() => {
    const step = describeRun(run.id)?.tasks[0]?.state?.step ?? "";
    if (step && step !== last) console.log(`  ${(last = step)}`);
  }, 500);
  await waitFor(run.id);
  clearInterval(timer);

  const view = describeRun(run.id)!;
  const result = view.tasks[0]!;
  console.log(`Run folder: ${path.resolve(runDir(run.id))}`);
  if (result.error) {
    console.log(`STOPPED at ${result.error.step}${result.error.turn ? ` (turn ${result.error.turn})` : ""}: ${result.error.message}`);
    process.exitCode = 1;
    return;
  }
  const score = result.score!;
  console.log(`Turns used: ${score.final.turnsUsed} of ${score.final.turnsAllowed}, ended by ${score.final.endedBy}; judged the output of turn ${score.final.turn}.`);
  console.log(`Passes: ${score.passes.map((pass) => `${pass.percent === null ? "none" : pass.percent.toFixed(1)}% (${pass.yes} yes, ${pass.no} no, ${pass.errors} unanswered)`).join(" | ")}`);
  console.log(`Score: ${score.score === null ? "none" : score.score.toFixed(1)}${score.provisional ? " (provisional)" : ""}${score.judge.mock ? "  [MOCK JUDGE: not a real score]" : ""}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
