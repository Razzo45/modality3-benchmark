/**
 * The task score taken apart by kind of statement. This file imports nothing that needs Node,
 * so the run page, which is drawn in the browser, can use it.
 */
function middle(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** The kind of a statement, from its tag: "Format/File" is Format, "Craft - Clarity" is Craft, "Content - Structural" is Content. */
export function statementKind(tag: string): string {
  const head = tag.split(/\s*[-/]\s*/)[0]?.trim() ?? "";
  return head ? head[0]!.toUpperCase() + head.slice(1).toLowerCase() : "Other";
}

export interface KindScore {
  kind: string;
  statements: number;
  /** Yes answers out of answered statements of this kind, per pass, times 100. Null for a pass that answered none. */
  passes: (number | null)[];
  /** The middle pass. */
  score: number | null;
}

/**
 * The task score taken apart by kind of statement, so a result that does the plumbing and
 * looks wrong shows as that: a high Format figure beside a low Craft one. Worked out from the
 * same answers as the task score, in the same way, and it changes nothing about that score.
 */
export function kindScores(statements: readonly { tag: string; answers: (boolean | null)[] }[]): KindScore[] {
  const order = ["Format", "Content", "Craft"];
  const kinds = [...new Set(statements.map((row) => statementKind(row.tag)))].sort((a, b) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99) || a.localeCompare(b));
  const passCount = Math.max(0, ...statements.map((row) => row.answers.length));
  return kinds.map((kind) => {
    const rows = statements.filter((row) => statementKind(row.tag) === kind);
    const passes = Array.from({ length: passCount }, (_, pass) => {
      const given = rows.map((row) => row.answers[pass]).filter((value): value is boolean => value === true || value === false);
      return given.length ? (given.filter(Boolean).length / given.length) * 100 : null;
    });
    return { kind, statements: rows.length, passes, score: middle(passes.filter((value): value is number => value !== null)) };
  });
}
