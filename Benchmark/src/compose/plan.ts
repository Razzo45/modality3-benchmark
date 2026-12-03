/**
 * The plan step of turn 1: the model lists its files, then writes what they share
 * and a brief for each, because each file is later written in its own call.
 *
 * Copied from Autocook, src/pipeline/taskPipeline.ts at commit 9d46a1b: planSystem,
 * briefFollowUp, parseTaskPlan, applyTaskBriefs and keepPlannedDeliverables.
 * Changed: no model is named, the kinds offered are the ones this version builds,
 * and the Gemini generator facts are replaced by this platform's.
 */
import { extractJsonObject } from "@/util";
import { BUILDABLE_KINDS, platformFacts } from "./instructions";

export type PlannedDeliverable = {
  deliverable: string;
  id?: string;
  filename?: string;
  note?: string;
  brief?: string;
};

export type TaskPlan = {
  deliverables: PlannedDeliverable[];
  /** Decisions every file of the task follows, from the model's second plan turn. */
  shared?: string;
};

export function planSystem(): string {
  const kinds = BUILDABLE_KINDS.map((kind) => `"${kind}"`).join("|");
  return `Read the task message and the attached files.
Reply with JSON only:
{"deliverables":[{"deliverable":${kinds},"id":"string","filename":"string","note":"what this file is"}]}
One object per file you will produce. Do not generate the files in this step. Do not rewrite the task message.`;
}

/**
 * The second plan turn. The model has listed its files; now, still seeing the whole
 * task, it writes what every file shares and a brief for each one. Everything in them
 * is the model's; the platform only says how the calls are made.
 */
export function briefFollowUp(): string {
  return `Each planned file will now be written in its own turn. That turn sees the task message, the attached files, your plan, the shared decisions below, and that file's brief. It does not see the other files.
Reply with JSON only:
{"shared":"<the decisions every file follows>","deliverables":[{"id":"<id from your plan>","filename":"<filename from your plan>","brief":"<what this file contains and how it is made>"}]}
One object per planned file, with the same id and filename. This reply uses this format, not the plan format.
For an html deliverable, this brief does not list the files inside it or the code in them. Those are written in the deliverable JSON.

${platformFacts()}`;
}

export function parseTaskPlan(text: string): TaskPlan {
  const parsed = extractJsonObject(text) as { deliverables?: Array<Record<string, unknown>> };
  const deliverables = Array.isArray(parsed.deliverables) ? parsed.deliverables : [];
  return {
    deliverables: deliverables
      .map((item) => ({
        deliverable: String(item?.deliverable ?? item?.type ?? item?.kind ?? "").trim(),
        id: String(item?.id ?? "").trim() || undefined,
        filename: String(item?.filename ?? "").trim() || undefined,
        note: String(item?.note ?? "").trim() || undefined,
      }))
      .filter((item) => item.deliverable),
  };
}

export function applyTaskBriefs(plan: TaskPlan, text: string): TaskPlan {
  const parsed = extractJsonObject(text) as {
    shared?: unknown;
    deliverables?: Array<{ id?: unknown; filename?: unknown; brief?: unknown }>;
  };
  const rows = Array.isArray(parsed.deliverables) ? parsed.deliverables : [];
  const key = (v: unknown) => String(v ?? "").trim().toLowerCase();
  const deliverables = plan.deliverables.map((item, index) => {
    const match =
      rows.find((row) => item.id && key(row.id) === key(item.id)) ??
      rows.find((row) => item.filename && key(row.filename) === key(item.filename)) ??
      (rows.length === plan.deliverables.length ? rows[index] : undefined);
    const brief = typeof match?.brief === "string" ? match.brief.trim() : "";
    return brief ? { ...item, brief } : item;
  });
  const shared = typeof parsed.shared === "string" ? parsed.shared.trim() : "";
  if (!shared && deliverables.every((item) => !item.brief)) {
    throw new Error("The brief turn returned no shared decisions and no briefs");
  }
  return { deliverables, ...(shared ? { shared } : {}) };
}

function sameName(a: string | undefined, b: string | undefined): boolean {
  const x = String(a ?? "").trim().toLowerCase();
  const y = String(b ?? "").trim().toLowerCase();
  return Boolean(x) && x === y;
}

/**
 * One call writes the files it was asked for. A reply that also rewrites other
 * planned files is cut back to its own slice, so a task does not ship duplicates.
 * A single-file call whose reply renamed the file keeps the first deliverable.
 */
export function keepPlannedDeliverables<T extends { id: string; filename: string }>(slice: PlannedDeliverable[], written: T[]): { kept: T[]; dropped: T[] } {
  if (!slice.length || written.length <= slice.length) return { kept: written, dropped: [] };
  const kept: T[] = [];
  const used = new Set<T>();
  for (const want of slice) {
    const hit =
      written.find((item) => !used.has(item) && sameName(item.filename, want.filename)) ??
      written.find((item) => !used.has(item) && sameName(item.id, want.id));
    if (hit) {
      used.add(hit);
      kept.push(hit);
    }
  }
  if (!kept.length) {
    const first = written.slice(0, slice.length);
    return { kept: first, dropped: written.slice(slice.length) };
  }
  return { kept, dropped: written.filter((item) => !used.has(item)) };
}
