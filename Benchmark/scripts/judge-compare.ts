/**
 * The judge comparison (build plan, section 11): judge the same finished outputs with
 * several judge models and compare their answers.
 *
 *   tsx scripts/judge-compare.ts judge <model id> [--passes N] [--provider name] <runId>/<taskId> ...
 *   tsx scripts/judge-compare.ts report <reference model id> <runId>/<taskId> ...
 *
 * "judge" runs the platform's own judging (same views, same prompts, same settings) with
 * another model and saves it beside the run, in judge-compare/<model>/. Nothing in the
 * run's own judge folder or score is touched. "report" reads every judge found for the
 * given outputs and writes docs/judge-comparison.md and .json.
 *
 * The pass rule was written here before any comparison data existed.
 */
import fs from "node:fs";
import path from "node:path";
import { rootDir } from "@/config";
import { taskDir } from "@/harness/store";
import type { BuiltRecord, FinalFile, RunFile } from "@/harness/store";
import { judgeTask, type JudgeFile } from "@/judge/judgeTask";
import { loadTask } from "@/tasks";
import { readJson, writeJson } from "@/util";

/** What the candidate must meet, against the reference judge, over all compared statements. */
export const PASS_RULE = {
  /** Share of statement answers that came back at all. */
  minAnswered: 0.98,
  /** Share of statements where the candidate's own passes disagree with each other. */
  maxFlipRate: 0.15,
  /** Share of statements where candidate and reference give the same verdict. */
  minAgreement: 0.8,
  /** Agreement beyond what two judges with these Yes rates would reach by chance. */
  minKappa: 0.5,
  /** Largest allowed gap between the two judges' task scores, in points, on any one output. */
  maxScoreGap: 15,
  /** Largest allowed mean gap across outputs, in points: a judge that is steadily kinder or harsher fails. */
  maxMeanScoreGap: 10,
};

interface Target {
  runId: string;
  taskId: string;
}

const slug = (model: string) => model.replace(/[^a-z0-9.-]+/gi, "_");

function parseTargets(words: string[]): Target[] {
  return words.map((word) => {
    const [runId, taskId] = word.split("/");
    if (!runId || !taskId) throw new Error(`Expected <runId>/<taskId>, got "${word}"`);
    return { runId, taskId };
  });
}

function sourceOf(dir: string, file: BuiltRecord) {
  return {
    id: file.id,
    name: file.filename,
    absPath: path.join(dir, file.path),
    ...(file.folder && file.entry ? { site: { dir: path.join(dir, file.folder), entry: file.entry } } : {}),
  };
}

async function judge(model: string, passes: number, provider: string | null, targets: Target[]): Promise<void> {
  process.env.BENCH_JUDGE_MODEL = model;
  if (provider) process.env.BENCH_JUDGE_PROVIDER = provider;
  for (const target of targets) {
    const dir = taskDir(target.runId, target.taskId);
    const run = readJson<RunFile>(path.join(dir, "..", "run.json"));
    const final = readJson<FinalFile>(path.join(dir, "final.json"));
    if (!run || !final) throw new Error(`${target.runId}/${target.taskId} has no finished output to judge`);
    const task = loadTask(target.taskId, run.packVersion);
    const judgeDir = path.join(dir, "judge-compare", slug(model));
    const started = Date.now();
    const out = await judgeTask({
      judgeDir,
      statements: task.rubric,
      outputs: final.files.map((file) => sourceOf(dir, file)),
      inputs: task.inputFiles.map((file) => ({ id: file.id, name: file.name, absPath: file.absPath })),
      taskContext: task.taskContext,
      passes,
      onProgress: (p) => process.stdout.write(`\r${target.taskId} pass ${p.pass}/${p.passes}: ${p.answered}/${p.total}   `),
    });
    if (out.judge.mock) throw new Error("The judge ran as a stand-in: no OpenRouter key was found");
    console.log(
      `\n${model} on ${target.runId}/${target.taskId}: score ${out.score?.toFixed(1)} passes ${out.passes.map((p) => p.percent?.toFixed(1)).join(", ")} flips ${out.flips} errors ${out.errorCount} calls ${out.usage.calls} tokens in ${out.usage.promptTokens} out ${out.usage.outputTokens} cost $${out.costUsd.toFixed(4)} in ${Math.round((Date.now() - started) / 1000)}s`,
    );
  }
}

interface Loaded {
  model: string;
  file: JudgeFile;
}

function loadJudges(target: Target): Loaded[] {
  const dir = taskDir(target.runId, target.taskId);
  const folders = [path.join(dir, "judge")];
  const extra = path.join(dir, "judge-compare");
  if (fs.existsSync(extra)) for (const name of fs.readdirSync(extra)) folders.push(path.join(extra, name));
  const out: Loaded[] = [];
  for (const folder of folders) {
    const file = readJson<JudgeFile>(path.join(folder, "judge.json"));
    if (!file || file.judge.mock) continue;
    // A judging saved by this script for the run's own judge model replaces the run's:
    // it is the run's judging with its unanswered statements asked again.
    const at = out.findIndex((row) => row.model === file.judge.model);
    if (at >= 0) out[at] = { model: file.judge.model, file };
    else out.push({ model: file.judge.model, file });
  }
  return out;
}

/** The verdict most passes gave. Null when no pass answered or the passes are split evenly. */
function verdict(answers: (boolean | null)[]): boolean | null {
  const yes = answers.filter((a) => a === true).length;
  const no = answers.filter((a) => a === false).length;
  return yes === no ? null : yes > no;
}

interface Pairing {
  compared: number;
  agree: number;
  agreement: number | null;
  kappa: number | null;
  bothYes: number;
  bothNo: number;
  onlyFirstYes: number;
  onlySecondYes: number;
}

function pair(first: (boolean | null)[], second: (boolean | null)[]): Pairing {
  let bothYes = 0;
  let bothNo = 0;
  let onlyFirstYes = 0;
  let onlySecondYes = 0;
  first.forEach((a, index) => {
    const b = second[index];
    if (a === null || b === null || b === undefined) return;
    if (a && b) bothYes += 1;
    else if (!a && !b) bothNo += 1;
    else if (a) onlyFirstYes += 1;
    else onlySecondYes += 1;
  });
  const compared = bothYes + bothNo + onlyFirstYes + onlySecondYes;
  const agree = bothYes + bothNo;
  if (!compared) return { compared, agree, agreement: null, kappa: null, bothYes, bothNo, onlyFirstYes, onlySecondYes };
  const observed = agree / compared;
  const firstYes = (bothYes + onlyFirstYes) / compared;
  const secondYes = (bothYes + onlySecondYes) / compared;
  const chance = firstYes * secondYes + (1 - firstYes) * (1 - secondYes);
  return { compared, agree, agreement: observed, kappa: chance === 1 ? null : (observed - chance) / (1 - chance), bothYes, bothNo, onlyFirstYes, onlySecondYes };
}

const pct = (value: number | null, digits = 1) => (value === null ? "n/a" : `${(value * 100).toFixed(digits)}%`);
const num = (value: number | null, digits = 1) => (value === null ? "n/a" : value.toFixed(digits));

function report(reference: string, targets: Target[]): void {
  const perTarget = targets.map((target) => ({ target, title: loadTask(target.taskId).title, judges: loadJudges(target) }));
  const models = [...new Set(perTarget.flatMap((row) => row.judges.map((j) => j.model)))];
  if (!models.includes(reference)) throw new Error(`No judging by the reference ${reference} was found`);
  const order = [reference, ...models.filter((m) => m !== reference)];

  const summary = order.map((model) => {
    const rows = perTarget.map((row) => ({ ...row, mine: row.judges.find((j) => j.model === model) ?? null, ref: row.judges.find((j) => j.model === reference) ?? null }));
    const mine: (boolean | null)[] = [];
    const firstPass: (boolean | null)[] = [];
    const ref: (boolean | null)[] = [];
    const refFirst: (boolean | null)[] = [];
    let slots = 0;
    let answered = 0;
    let flips = 0;
    let multi = 0;
    let statements = 0;
    let cost = 0;
    let calls = 0;
    let tokensIn = 0;
    let tokensOut = 0;
    const gaps: number[] = [];
    const providers: Record<string, number> = {};
    const tasks = rows.map((row) => {
      if (!row.mine) return { run: row.target.runId, task: row.target.taskId, title: row.title, judged: false as const };
      const file = row.mine.file;
      for (const statement of file.statements) {
        statements += 1;
        slots += statement.answers.length;
        answered += statement.answers.filter((a) => a !== null).length;
        if (statement.answers.filter((a) => a !== null).length > 1) multi += 1;
        if (statement.flipped) flips += 1;
        mine.push(verdict(statement.answers));
        firstPass.push(statement.answers[0] ?? null);
        const other = row.ref?.file.statements.find((s) => s.id === statement.id);
        ref.push(other ? verdict(other.answers) : null);
        refFirst.push(other ? (other.answers[0] ?? null) : null);
      }
      cost += file.costUsd;
      calls += file.usage.calls;
      tokensIn += file.usage.promptTokens;
      tokensOut += file.usage.outputTokens;
      for (const [name, count] of Object.entries(file.judge.providers)) providers[name] = (providers[name] ?? 0) + count;
      const gap = file.score !== null && row.ref && row.ref.file.score !== null ? file.score - row.ref.file.score : null;
      if (gap !== null) gaps.push(gap);
      return {
        run: row.target.runId,
        task: row.target.taskId,
        title: row.title,
        judged: true as const,
        passes: file.judge.passes,
        score: file.score,
        passScores: file.passes.map((p) => p.percent),
        spread: file.spread,
        flips: file.flips,
        errors: file.errorCount,
        inventoryUnavailable: file.inventoryUnavailable,
        costUsd: file.costUsd,
        calls: file.usage.calls,
        promptTokens: file.usage.promptTokens,
        outputTokens: file.usage.outputTokens,
        gapToReference: gap,
      };
    });
    const meanGap = gaps.length ? gaps.reduce((a, b) => a + b, 0) / gaps.length : null;
    return {
      model,
      tasks,
      statements,
      answeredShare: slots ? answered / slots : null,
      flipRate: multi ? flips / multi : null,
      statementsWithSeveralPasses: multi,
      yesRate: mine.filter((v) => v !== null).length ? mine.filter((v) => v === true).length / mine.filter((v) => v !== null).length : null,
      againstReference: model === reference ? null : pair(mine, ref),
      firstPassAgainstReferenceFirstPass: model === reference ? null : pair(firstPass, refFirst),
      largestScoreGap: gaps.length ? Math.max(...gaps.map(Math.abs)) : null,
      meanScoreGap: meanGap,
      costUsd: cost,
      calls,
      promptTokens: tokensIn,
      outputTokens: tokensOut,
      providers,
    };
  });

  const checks = summary
    .filter((row) => row.model !== reference)
    .map((row) => {
      const a = row.againstReference!;
      const tests = [
        { name: "answers came back", value: pct(row.answeredShare), need: `at least ${pct(PASS_RULE.minAnswered, 0)}`, ok: row.answeredShare !== null && row.answeredShare >= PASS_RULE.minAnswered },
        { name: "its own passes disagree", value: pct(row.flipRate), need: `at most ${pct(PASS_RULE.maxFlipRate, 0)}`, ok: row.flipRate !== null && row.flipRate <= PASS_RULE.maxFlipRate },
        { name: "same verdict as the reference", value: pct(a.agreement), need: `at least ${pct(PASS_RULE.minAgreement, 0)}`, ok: a.agreement !== null && a.agreement >= PASS_RULE.minAgreement },
        { name: "agreement beyond chance (kappa)", value: num(a.kappa, 2), need: `at least ${PASS_RULE.minKappa}`, ok: a.kappa !== null && a.kappa >= PASS_RULE.minKappa },
        { name: "largest task score gap", value: num(row.largestScoreGap), need: `at most ${PASS_RULE.maxScoreGap} points`, ok: row.largestScoreGap !== null && row.largestScoreGap <= PASS_RULE.maxScoreGap },
        { name: "mean task score gap", value: num(row.meanScoreGap), need: `within ${PASS_RULE.maxMeanScoreGap} points either way`, ok: row.meanScoreGap !== null && Math.abs(row.meanScoreGap) <= PASS_RULE.maxMeanScoreGap },
      ];
      return { model: row.model, passed: tests.every((t) => t.ok), tests };
    });

  // Statements where a judge's verdict differs from the reference, with both sides' evidence, for reading by hand.
  const disagreements = perTarget.flatMap((row) => {
    const ref = row.judges.find((j) => j.model === reference);
    if (!ref) return [];
    return ref.file.statements.flatMap((statement) => {
      const refVerdict = verdict(statement.answers);
      const others = row.judges
        .filter((j) => j.model !== reference)
        .map((j) => {
          const s = j.file.statements.find((x) => x.id === statement.id);
          return { model: j.model, answers: s?.answers ?? [], verdict: s ? verdict(s.answers) : null, evidence: s?.evidence.find((e) => e) ?? null };
        });
      if (refVerdict === null || !others.some((o) => o.verdict !== null && o.verdict !== refVerdict)) return [];
      return [{ run: row.target.runId, task: row.target.taskId, id: statement.id, seat: statement.seat, tag: statement.tag, statement: statement.statement, reference: { answers: statement.answers, verdict: refVerdict, evidence: statement.evidence.find((e) => e) ?? null }, others }];
    });
  });

  const docs = path.join(rootDir(), "docs");
  fs.mkdirSync(docs, { recursive: true });
  writeJson(path.join(docs, "judge-comparison.json"), { madeAt: new Date().toISOString(), reference, passRule: PASS_RULE, outputs: perTarget.map((row) => ({ ...row.target, title: row.title })), judges: summary, checks, disagreements });

  const lines: string[] = [];
  lines.push("# Judge comparison", "");
  lines.push(`Made ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC by \`scripts/judge-compare.ts\`. Reference judge: \`${reference}\` (the judge gdp uses today).`, "");
  lines.push("Every judge saw the same final files through the same views, with the same prompts and settings: one statement per call, temperature 0.2, low reasoning effort. OpenRouter chose the provider for each call; the last table shows which ones answered.", "");
  lines.push("## Outputs judged", "");
  for (const row of perTarget) lines.push(`- ${row.title}: run \`${row.target.runId}\`, task \`${row.target.taskId}\`, ${row.judges[0]?.file.statements.length ?? 0} statements`);
  lines.push("", "## Per judge, all outputs together", "");
  lines.push("| Judge | Statements | Passes | Answers back | Own passes disagree | Yes rate | Same verdict as reference | Kappa | Largest score gap | Mean score gap | Cost |");
  lines.push("|---|---|---|---|---|---|---|---|---|---|---|");
  for (const row of summary) {
    const passes = [...new Set(row.tasks.filter((t) => t.judged).map((t) => (t.judged ? t.passes : 0)))].join("/");
    const a = row.againstReference;
    lines.push(
      `| \`${row.model}\` | ${row.statements} | ${passes} | ${pct(row.answeredShare)} | ${row.statementsWithSeveralPasses ? pct(row.flipRate) : "one pass only"} | ${pct(row.yesRate)} | ${a ? `${pct(a.agreement)} (${a.agree} of ${a.compared})` : "reference"} | ${a ? num(a.kappa, 2) : "reference"} | ${a ? num(row.largestScoreGap) : "reference"} | ${a ? num(row.meanScoreGap) : "reference"} | $${row.costUsd.toFixed(3)} |`,
    );
  }
  lines.push("", "A judge with several passes is compared by the verdict most of its passes gave. Score gaps are the judge's task score minus the reference's, in points. Kappa is agreement beyond chance: 0 is chance, 1 is complete. Cost is what OpenRouter charged for the judging shown.", "");
  lines.push("## Task scores", "");
  lines.push(`| Output | ${order.map((m) => `\`${m}\``).join(" | ")} |`);
  lines.push(`|---|${order.map(() => "---").join("|")}|`);
  for (const row of perTarget) {
    const cells = order.map((model) => {
      const task = summary.find((s) => s.model === model)!.tasks.find((t) => t.run === row.target.runId && t.task === row.target.taskId);
      if (!task || !task.judged) return "not judged";
      return `${num(task.score)} (passes ${task.passScores.map((p) => num(p)).join(", ")}; ${task.errors} unanswered)`;
    });
    lines.push(`| ${row.title} | ${cells.join(" | ")} |`);
  }
  lines.push("", "## The pass rule, set before the comparison was run", "");
  for (const check of checks) {
    lines.push(`**\`${check.model}\`: ${check.passed ? "passes" : "does not pass"}**`, "");
    lines.push("| Check | Measured | Needed | Result |", "|---|---|---|---|");
    for (const t of check.tests) lines.push(`| ${t.name} | ${t.value} | ${t.need} | ${t.ok ? "met" : "not met"} |`);
    lines.push("");
  }
  lines.push("## Providers that answered", "");
  lines.push("| Judge | Calls | Providers |", "|---|---|---|");
  for (const row of summary) {
    const served = Object.entries(row.providers).sort((a, b) => b[1] - a[1]).map(([name, count]) => `${name} ${count}`).join(", ");
    lines.push(`| \`${row.model}\` | ${row.calls} | ${served} |`);
  }
  lines.push("", `Statements where some judge's verdict differs from the reference: ${disagreements.length}. Each is listed with both sides' evidence in \`judge-comparison.json\`.`, "");
  const notes = path.join(docs, "judge-comparison-handcheck.md");
  if (fs.existsSync(notes)) lines.push(fs.readFileSync(notes, "utf8").trim(), "");
  fs.writeFileSync(path.join(docs, "judge-comparison.md"), lines.join("\n"), "utf8");
  console.log(lines.join("\n"));
}

const [mode, model, ...rest] = process.argv.slice(2);
if (!mode || !model) throw new Error("usage: judge-compare judge <model> [--passes N] [--provider name] <runId>/<taskId> ... | judge-compare report <reference model> <runId>/<taskId> ...");
if (mode === "judge") {
  let passes = 3;
  let provider: string | null = null;
  const words: string[] = [];
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === "--passes") passes = Math.max(1, Math.floor(Number(rest[(i += 1)])));
    else if (rest[i] === "--provider") provider = rest[(i += 1)] ?? null;
    else words.push(rest[i]!);
  }
  await judge(model, passes, provider, parseTargets(words));
} else if (mode === "report") {
  report(model, parseTargets(rest));
} else {
  throw new Error(`Unknown mode "${mode}"`);
}
