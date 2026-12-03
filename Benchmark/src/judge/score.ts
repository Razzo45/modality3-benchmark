/**
 * The score of one task.
 *
 * scoreBreakdown is copied from gdp, src/domain/gates.ts at commit 7722d45
 * (committed code): Yes answers out of answered statements, times 100. A statement
 * with no answer is left out of that pass, not counted as No.
 * The task score is the middle value of the passes.
 */
import { median } from "@/util";

export type Verdict = boolean | null | undefined;

export interface ScoreBreakdown {
  yes: number;
  no: number;
  unanswered: number;
  total: number;
  percent: number | null;
}

export function scoreBreakdown(answers: Record<string, Verdict>, statementIds: readonly string[]): ScoreBreakdown {
  let yes = 0;
  let no = 0;
  for (const id of statementIds) {
    const v = answers[id];
    if (v === true) yes += 1;
    else if (v === false) no += 1;
  }
  const graded = yes + no;
  return {
    yes,
    no,
    unanswered: statementIds.length - graded,
    total: statementIds.length,
    percent: graded === 0 ? null : (yes / graded) * 100,
  };
}

export interface PassRecord {
  pass: number;
  answers: Record<string, boolean>;
  evidence: Record<string, string>;
  errors: Record<string, string>;
}

export interface StatementRow {
  id: string;
  seat: number;
  tag: string;
  statement: string;
  /** One answer per pass: true is Yes, false is No, null is no answer. */
  answers: (boolean | null)[];
  evidence: (string | null)[];
  errors: (string | null)[];
  /** True when the passes that answered did not all agree. */
  flipped: boolean;
}

export interface TaskScore {
  /** The middle pass score, 0 to 100. Null when no pass could be scored. */
  score: number | null;
  passes: (ScoreBreakdown & { pass: number; errors: number })[];
  /** Highest pass score minus the lowest. */
  spread: number | null;
  /** Statements whose answer changed between passes. */
  flips: number;
  /** Statement answers missing across all passes. */
  errorCount: number;
  /** True while any statement in any pass has no answer. The score can move when those are re-judged. */
  provisional: boolean;
  statements: StatementRow[];
}

export function scoreTask(statements: readonly { id: string; seat: number; tag: string; statement: string }[], passes: readonly PassRecord[]): TaskScore {
  const ids = statements.map((s) => s.id);
  const perPass = passes.map((pass) => ({ pass: pass.pass, ...scoreBreakdown(pass.answers, ids), errors: ids.filter((id) => pass.answers[id] === undefined).length }));
  const percents = perPass.map((row) => row.percent).filter((value): value is number => value !== null);
  const rows: StatementRow[] = statements.map((s) => {
    const answers = passes.map((pass) => pass.answers[s.id] ?? null);
    const given = answers.filter((value): value is boolean => value !== null);
    return {
      id: s.id,
      seat: s.seat,
      tag: s.tag,
      statement: s.statement,
      answers,
      evidence: passes.map((pass) => pass.evidence[s.id] ?? null),
      errors: passes.map((pass) => (pass.answers[s.id] === undefined ? (pass.errors[s.id] ?? "No answer was recorded.") : null)),
      flipped: given.length > 1 && given.some((value) => value !== given[0]),
    };
  });
  const errorCount = perPass.reduce((sum, row) => sum + row.errors, 0);
  return {
    score: median(percents),
    passes: perPass,
    spread: percents.length ? Math.max(...percents) - Math.min(...percents) : null,
    flips: rows.filter((row) => row.flipped).length,
    errorCount,
    provisional: errorCount > 0 || passes.length === 0,
    statements: rows,
  };
}
