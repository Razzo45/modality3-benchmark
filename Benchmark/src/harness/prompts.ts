/**
 * The words the platform says to a tested model, outside the composition format.
 * Every model gets the same words. None of them contains a rubric statement.
 */
import type { Composition, CompositionDeliverable } from "@/compose/composition";
import { formatReference } from "@/compose/instructions";
import type { Part } from "@/providers/types";
import { TASK_CONDITIONS } from "./conditions";
import type { PreparedFile, ViewPart } from "@/views/prepare";

/** A text field longer than this is shown on its own, under the entry, so it can be read and quoted exactly. */
const LONG_FIELD_CHARS = 200;

export function viewToParts(parts: ViewPart[]): Part[] {
  const out: Part[] = [];
  for (const part of parts) {
    if (typeof part === "string") out.push({ type: "text", text: part });
    else if (part.kind === "text") out.push({ type: "text", text: `ATTACHED FILE TEXT: ${part.label}\n--- start of file ---\n${part.text}\n--- end of file ---` });
    else if (part.kind === "file") {
      out.push({ type: "text", text: `ATTACHED: ${part.label}` });
      out.push({ type: "file", mime: part.mime, filename: part.filename, label: part.label, bytes: part.bytes, ...(part.data ? { data: part.data } : {}), ...(part.path ? { path: part.path } : {}) });
    } else {
      out.push({ type: "text", text: `ATTACHED: ${part.label}` });
      out.push({ type: "image", mime: part.mime, data: part.data, label: part.label });
    }
  }
  return out;
}

/** The task as every step sees it: the task message, then each attached file. */
export function taskParts(body: string, inputs: PreparedFile[]): Part[] {
  const parts: Part[] = [{ type: "text", text: `TASK MESSAGE:\n${body.trim()}` }, ...inputs.flatMap((file) => viewToParts(file.parts))];
  const last = parts[parts.length - 1];
  // The task text and its files are the same on every step, so this is where a cache ends.
  if (last) last.cache = true;
  return parts;
}

export interface Criterion {
  id: string;
  check: string;
}

export function criteriaSystem(): string {
  return `${TASK_CONDITIONS}

Read the task message and the attached files.
Before you start the work, write the checks you will hold your finished work to. Each check is one concrete thing that can be seen or measured in the files you will deliver.
Reply with JSON only:
{"criteria":[{"id":"c1","check":"<one check>"}]}
Do not do the task in this step.
The checks are fixed once you send them. You will see them again each time you inspect your work, and they cannot be changed then.`;
}

export function reviseSystem(): string {
  return `You are inspecting your own work on a task and deciding whether it is finished.
The message shows the task message, the attached files, the checks you wrote before you started, and every file you produced. Each file is shown twice: as the composition entry the platform built it from, and as the file itself appears when opened.

Reply with one JSON object and nothing else:
{"assessment":{"criteria":[{"id":"<check id>","met":true|false,"note":"<what you saw>"}],"all_met":true|false,"turns_to_final":<whole number of further turns you expect to need>},"status":"FINAL"|"REVISE","edits":[]}

"assessment" has one item per check, judged from the files as they are now.
status "FINAL": the files stay as they are and the task ends. "edits" is [].
status "REVISE": "edits" changes the composition entries. The platform rebuilds the files. If turns remain, you are shown the rebuilt files.

An edit names one file by its id, and one place in that file's composition entry by JSON Pointer: "/files/0/content" is the "content" of the first item of "files".
{"op":"patch","file":"<id>","path":"<pointer to a text field>","find":"<text that is in the field now>","replace":"<new text>"}
  Replaces the text. "find" must match the field exactly and occur once. Add "all":true to replace every occurrence.
{"op":"set","file":"<id>","path":"<pointer>","value":<any JSON value>}
  Sets the value at that place and creates the field when it is absent. A pointer ending in "/-" appends to a list.
{"op":"remove","file":"<id>","path":"<pointer>"}
  Deletes the value at that place.
{"op":"replace","file":"<id>","entry":{<a whole composition entry>}}
  Replaces the whole entry of that file. The id and filename stay.
Edits are applied in the order given. If one edit does not apply, none of them is applied.

The composition format, for reference:
${formatReference()}`;
}

function escapePointer(token: string): string {
  return token.replace(/~/g, "~0").replace(/\//g, "~1");
}

/** The entry with its long text fields lifted out, so the JSON stays readable and the text stays exact. */
export function entryForReading(entry: CompositionDeliverable): { json: string; fields: { pointer: string; text: string }[] } {
  const fields: { pointer: string; text: string }[] = [];
  const walk = (value: unknown, pointer: string): unknown => {
    if (typeof value === "string" && value.length > LONG_FIELD_CHARS) {
      fields.push({ pointer, text: value });
      return `<text field ${pointer}, ${value.length} characters, shown below>`;
    }
    if (Array.isArray(value)) return value.map((item, index) => walk(item, `${pointer}/${index}`));
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item, `${pointer}/${escapePointer(key)}`)]));
    }
    return value;
  };
  return { json: JSON.stringify(walk(entry, ""), null, 2), fields };
}

export function reviseParts(input: {
  body: string;
  inputs: PreparedFile[];
  criteria: Criterion[];
  composition: Composition;
  views: Map<string, PreparedFile>;
  turn: number;
  turns: number;
}): Part[] {
  const parts: Part[] = taskParts(input.body, input.inputs);
  parts.push({ type: "text", text: `YOUR CHECKS (you wrote these before you started; they are fixed):\n${input.criteria.map((row) => `${row.id}. ${row.check}`).join("\n")}` });
  parts.push({ type: "text", text: `YOUR FILES AS THEY ARE NOW (${input.composition.deliverables.length}):` });
  for (const entry of input.composition.deliverables) {
    const { json, fields } = entryForReading(entry);
    parts.push({
      type: "text",
      text: `FILE id "${entry.id}" — ${entry.filename}\nCOMPOSITION ENTRY:\n${json}${fields.map((field) => `\n\nTEXT FIELD ${field.pointer} (${field.text.length} characters):\n--- start ---\n${field.text}\n--- end ---`).join("")}`,
    });
    const view = input.views.get(entry.id);
    if (view) {
      parts.push({ type: "text", text: `THE FILE AS IT APPEARS — id "${entry.id}":` });
      parts.push(...viewToParts(view.parts));
    }
  }
  const last = input.turn >= input.turns;
  parts.push({
    type: "text",
    text: last
      ? `This is turn ${input.turn} of ${input.turns}, the last turn. Edits you send now are built and delivered. You will not be shown the result.`
      : `This is turn ${input.turn} of ${input.turns}.`,
  });
  return parts;
}

export function repairText(message: string, what: "built" | "applied" | "read"): string {
  return `The previous reply could not be ${what} (${message}). Reply with the JSON object only.`;
}
