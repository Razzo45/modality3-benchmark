// The task score taken apart by kind of statement.
import { describe, expect, it } from "vitest";
import { kindScores, statementKind } from "@/judge/kinds";

describe("scores by kind of statement", () => {
  it("reads the kind from a statement's tag", () => {
    expect(["Format/File", "Content - Structural", "Craft - Clarity", "craft-balance", ""].map(statementKind)).toEqual(["Format", "Content", "Craft", "Craft", "Other"]);
  });

  it("scores each kind as the task is scored: Yes out of answered per pass, then the middle pass", () => {
    const rows = [
      { tag: "Format/File", answers: [true, true, true] },
      { tag: "Format/File", answers: [true, true, false] },
      { tag: "Craft - Clarity", answers: [false, true, false] },
      { tag: "Craft - Balance", answers: [false, null, false] },
      { tag: "Craft - Composition", answers: [true, true, false] },
      { tag: "Content - Structural", answers: [true, true, true] },
    ];
    const scores = kindScores(rows);
    expect(scores.map((row) => row.kind)).toEqual(["Format", "Content", "Craft"]);
    expect(scores[0]).toMatchObject({ statements: 2, passes: [100, 100, 50], score: 100 });
    expect(scores[1]).toMatchObject({ statements: 1, score: 100 });
    // Pass 2 answered two of the three Craft statements, both Yes.
    expect(scores[2]!.passes.map((value) => Math.round(value!))).toEqual([33, 100, 0]);
    expect(Math.round(scores[2]!.score!)).toBe(33);
  });
});
