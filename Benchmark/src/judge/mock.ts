/**
 * A stand-in judge for when there is no OpenRouter key, and for tests.
 * It looks at nothing. Its answers are fixed by the statement text, with a few
 * that change between passes so the spread and flip columns have something to show.
 * A score from it is not a real score, and every page and file says so.
 */
import { sha256 } from "@/util";
import type { ViewPart } from "@/views/prepare";

export const MOCK_EVIDENCE = "Mock judge: no model looked at the files. This answer is a fixed stand-in used to test the platform.";

function bucket(text: string): number {
  return parseInt(sha256(text).slice(0, 8), 16) % 100;
}

export function mockJudgeReply(schemaName: string, parts: ViewPart[], seed: number): unknown {
  if (schemaName === "defect_inventory") return { defects: [] };
  const first = parts.find((part): part is string => typeof part === "string" && part.includes("STATEMENTS TO GRADE")) ?? "";
  const verdicts = [...first.matchAll(/^\[([^\]]+)\]\s*(?:\([^)]*\)\s*)?(.*)$/gm)].map((match) => {
    const statement = match[2] ?? "";
    let yes = bucket(statement) < 70;
    if (bucket(`${statement}#${seed}`) < 6) yes = !yes;
    return { id: match[1]!, answer: yes ? "Yes" : "No", evidence: MOCK_EVIDENCE };
  });
  return { verdicts: verdicts.length ? verdicts : [{ id: "s000", answer: "No", evidence: MOCK_EVIDENCE }] };
}
