import { describe, expect, it } from "vitest";
import { scoreBreakdown, scoreTask, type PassRecord } from "@/judge/score";

const statements = [1, 2, 3, 4].map((seat) => ({ id: `s00${seat}`, seat, tag: "Format/File", statement: `Statement ${seat}.` }));
const pass = (n: number, answers: Record<string, boolean>, errors: Record<string, string> = {}): PassRecord => ({
  pass: n,
  answers,
  evidence: Object.fromEntries(Object.keys(answers).map((id) => [id, "seen"])),
  errors,
});

describe("score", () => {
  it("is Yes answers out of answered statements", () => {
    expect(scoreBreakdown({ a: true, b: false, c: true }, ["a", "b", "c", "d"])).toEqual({ yes: 2, no: 1, unanswered: 1, total: 4, percent: (2 / 3) * 100 });
    expect(scoreBreakdown({}, ["a"]).percent).toBeNull();
  });

  it("takes the middle of three passes, and reports the spread and the flips", () => {
    const score = scoreTask(statements, [
      pass(1, { s001: true, s002: true, s003: true, s004: true }),
      pass(2, { s001: true, s002: false, s003: false, s004: false }),
      pass(3, { s001: true, s002: true, s003: false, s004: false }),
    ]);
    expect(score.passes.map((row) => row.percent)).toEqual([100, 25, 50]);
    expect(score.score).toBe(50);
    expect(score.spread).toBe(75);
    expect(score.flips).toBe(3);
    expect(score.errorCount).toBe(0);
    expect(score.provisional).toBe(false);
    expect(score.statements[0]!.flipped).toBe(false);
    expect(score.statements[1]!.answers).toEqual([true, false, true]);
  });

  it("leaves an unanswered statement out of its pass and marks the score provisional", () => {
    const score = scoreTask(statements, [
      pass(1, { s001: true, s002: true, s003: false, s004: false }),
      pass(2, { s001: true, s002: true, s003: false }, { s004: "The judge returned HTTP 503 (6 tries)" }),
      pass(3, { s001: true, s002: true, s003: false, s004: false }),
    ]);
    // Pass 2 is 2 of 3 answered, not 2 of 4.
    expect(score.passes[1]).toMatchObject({ yes: 2, no: 1, unanswered: 1, errors: 1 });
    expect(score.passes[1]!.percent).toBeCloseTo(66.667, 2);
    expect(score.score).toBe(50);
    expect(score.errorCount).toBe(1);
    expect(score.provisional).toBe(true);
    expect(score.statements[3]!.answers).toEqual([false, null, false]);
    expect(score.statements[3]!.errors[1]).toMatch(/503/);
    // A missing answer is not a flip.
    expect(score.statements[3]!.flipped).toBe(false);
  });

  it("has no score when nothing was answered", () => {
    const score = scoreTask(statements, [pass(1, {}), pass(2, {}), pass(3, {})]);
    expect(score.score).toBeNull();
    expect(score.spread).toBeNull();
    expect(score.provisional).toBe(true);
    expect(score.errorCount).toBe(12);
  });
});
