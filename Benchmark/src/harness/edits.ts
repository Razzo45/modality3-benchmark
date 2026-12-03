/**
 * Targeted edits to a composition, made by the tested model on a later turn.
 * An edit names one file by id and one place inside that file's composition entry
 * by JSON Pointer (RFC 6901). Edits apply in order; one that does not apply fails
 * the whole reply, so a half-applied change is never built.
 */
import { z } from "zod";
import type { Composition } from "@/compose/composition";

const pointer = z.string().refine((value) => value === "" || value.startsWith("/"), "a path starts with /");

export const editSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("patch"), file: z.string().min(1), path: pointer, find: z.string().min(1), replace: z.string(), all: z.boolean().optional() }),
  z.object({ op: z.literal("set"), file: z.string().min(1), path: pointer, value: z.unknown() }),
  z.object({ op: z.literal("remove"), file: z.string().min(1), path: pointer }),
  z.object({ op: z.literal("replace"), file: z.string().min(1), entry: z.record(z.string(), z.unknown()) }),
]);
export type Edit = z.infer<typeof editSchema>;

export class EditError extends Error {
  constructor(
    public readonly index: number,
    message: string,
  ) {
    super(`Edit ${index + 1}: ${message}`);
    this.name = "EditError";
  }
}

function tokens(path: string): string[] {
  if (path === "") return [];
  return path
    .slice(1)
    .split("/")
    .map((token) => token.replace(/~1/g, "/").replace(/~0/g, "~"));
}

type Json = unknown;
type Holder = Record<string, Json> | Json[];

function isHolder(value: Json): value is Holder {
  return value !== null && typeof value === "object";
}

function arrayIndex(list: Json[], token: string, allowEnd: boolean): number {
  if (allowEnd && token === "-") return list.length;
  if (!/^(0|[1-9]\d*)$/.test(token)) throw new Error(`"${token}" is not a position in a list`);
  const index = Number(token);
  if (index > list.length || (!allowEnd && index >= list.length)) throw new Error(`position ${index} is past the end of a list of ${list.length}`);
  return index;
}

function parentOf(root: Json, path: string): { holder: Holder; key: string } {
  const parts = tokens(path);
  if (!parts.length) throw new Error("the path is empty; name a field");
  let at: Json = root;
  for (const token of parts.slice(0, -1)) {
    if (Array.isArray(at)) at = at[arrayIndex(at, token, false)];
    else if (isHolder(at) && token in at) at = (at as Record<string, Json>)[token];
    else throw new Error(`${path} does not exist (nothing at "${token}")`);
  }
  if (!isHolder(at)) throw new Error(`${path} does not exist`);
  return { holder: at, key: parts[parts.length - 1]! };
}

function count(text: string, find: string): number {
  let n = 0;
  for (let at = text.indexOf(find); at >= 0; at = text.indexOf(find, at + find.length)) n += 1;
  return n;
}

/** Applies the edits to a copy of the composition. The id and filename of an entry cannot be changed. */
export function applyEdits(composition: Composition, edits: readonly Edit[]): Composition {
  const next = structuredClone(composition) as { deliverables: Record<string, Json>[] };
  edits.forEach((edit, index) => {
    try {
      const at = next.deliverables.findIndex((item) => item.id === edit.file || item.filename === edit.file);
      if (at < 0) throw new Error(`there is no file with id "${edit.file}". The ids are: ${next.deliverables.map((item) => String(item.id)).join(", ")}`);
      const entry = next.deliverables[at]!;
      const fixed = { id: entry.id, filename: entry.filename };
      if (edit.op === "replace") {
        next.deliverables[at] = { ...edit.entry, ...fixed };
        return;
      }
      const { holder, key } = parentOf(entry, edit.path);
      if (edit.op === "patch") {
        const current = Array.isArray(holder) ? holder[arrayIndex(holder, key, false)] : holder[key];
        if (typeof current !== "string") throw new Error(`${edit.path} is not a text field`);
        const found = count(current, edit.find);
        if (found === 0) throw new Error(`the "find" text is not in ${edit.path}. It must match the field exactly, character for character`);
        if (found > 1 && !edit.all) throw new Error(`the "find" text occurs ${found} times in ${edit.path}. Make it longer so it occurs once, or set "all": true`);
        const replaced = edit.all ? current.split(edit.find).join(edit.replace) : current.replace(edit.find, () => edit.replace);
        if (Array.isArray(holder)) holder[Number(key)] = replaced;
        else holder[key] = replaced;
      } else if (edit.op === "set") {
        if (Array.isArray(holder)) {
          const position = arrayIndex(holder, key, true);
          if (key === "-" || position === holder.length) holder.push(edit.value);
          else holder[position] = edit.value;
        } else holder[key] = edit.value;
      } else {
        if (Array.isArray(holder)) holder.splice(arrayIndex(holder, key, false), 1);
        else if (key in holder) delete holder[key];
        else throw new Error(`${edit.path} does not exist`);
      }
      if (entry.id !== fixed.id || entry.filename !== fixed.filename) throw new Error("the id and filename of a file cannot be changed");
    } catch (error) {
      throw new EditError(index, error instanceof Error ? error.message : String(error));
    }
  });
  return next as unknown as Composition;
}
