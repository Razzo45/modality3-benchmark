/**
 * Turns a rubric file into a task draft the import screen can correct.
 * Notes are kept on the draft. Nothing here sends them to a model.
 */
import { ACCEPTANCE, inferFileScope } from "@/judge/fileScope";

export type ImportSource = "folder" | "csv" | "json" | "rubric-evidence";

export interface DraftStatement {
  seat: number;
  id: string;
  family: string;
  tag: string;
  statement: string;
  notes: string;
  scope: "output" | "inputs";
  /** Input ids (`in1`, …) this statement is graded against. */
  inputFileIds: string[];
  /** True when the file list was filled from the wording, for the screen to correct. */
  inferred: boolean;
}

export interface DraftInput {
  id: string;
  name: string;
  filename: string;
  mime?: string;
  role?: string;
  bytes?: number;
}

export interface TaskDraft {
  id: string;
  title: string;
  discipline: string;
  body: string;
  /** Set for a rubric-evidence file. Other sources have none. */
  rubricVersion: string | null;
  statements: DraftStatement[];
  inputs: DraftInput[];
  /** Parts of the source that were left out, in the words the screen shows. */
  ignored: string[];
  source: ImportSource;
  /** Set when the draft was read from a task folder. Inputs are copied from there. */
  sourceDir: string | null;
}

/** A title with no letters or digits (the pilot's line of dashes) is not a title. */
export function titleFromFolder(metaTitle: string | undefined, folderName: string): string {
  const title = (metaTitle ?? "").replace(/\s+/g, " ").trim();
  if (!title || !/[a-z0-9]/i.test(title)) return folderName;
  return title;
}

export function compareVersions(a: string, b: string): number {
  const as = a.split(".").map(Number);
  const bs = b.split(".").map(Number);
  const n = Math.max(as.length, bs.length);
  for (let i = 0; i < n; i += 1) {
    const diff = (as[i] ?? 0) - (bs[i] ?? 0);
    if (diff) return diff;
  }
  return 0;
}

/** The next pack version after the ones already saved. */
export function nextPackVersion(versions: readonly string[]): string {
  const named = versions.filter((version) => /^\d+(?:\.\d+)*$/.test(version));
  if (!named.length) return "0.1";
  const top = named.slice().sort(compareVersions).at(-1)!;
  const parts = top.split(".").map(Number);
  parts[parts.length - 1] = (parts[parts.length - 1] ?? 0) + 1;
  return parts.join(".");
}

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const source = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i]!;
    if (quoted) {
      if (char === '"') {
        if (source[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else quoted = false;
      } else cell += char;
    } else if (char === '"') quoted = true;
    else if (char === ",") {
      row.push(cell);
      cell = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && source[i + 1] === "\n") i += 1;
      row.push(cell);
      cell = "";
      if (row.some((value) => value.trim())) rows.push(row);
      row = [];
    } else cell += char;
  }
  if (cell || row.length) {
    row.push(cell);
    if (row.some((value) => value.trim())) rows.push(row);
  }
  return rows;
}

function blank(part: Pick<TaskDraft, "source" | "statements"> & Partial<TaskDraft>): TaskDraft {
  return {
    id: "",
    title: "",
    discipline: "",
    body: "",
    rubricVersion: null,
    inputs: [],
    ignored: [],
    sourceDir: null,
    ...part,
  };
}

function mapIds(ids: string[], inputs: readonly DraftInput[]): string[] {
  return ids.map((id) => inputs.find((file) => file.id === id || file.filename === id || file.name === id)?.id ?? id);
}

export function statementsFrom(rows: unknown[], inputs: readonly DraftInput[]): DraftStatement[] {
  if (!Array.isArray(rows) || rows.length === 0) throw new Error("The rubric has no statements.");
  const seen = new Set<string>();
  return rows.map((row, index) => {
    if (!row || typeof row !== "object") throw new Error(`Statement ${index + 1} is not an object.`);
    const rec = row as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    if (!id) throw new Error(`Statement ${index + 1} has no id.`);
    if (seen.has(id)) throw new Error(`Rubric id ${id} appears twice.`);
    seen.add(id);
    const seatRaw = rec.seat ?? rec.n ?? index + 1;
    const seat = typeof seatRaw === "number" ? seatRaw : Number(seatRaw);
    if (!Number.isInteger(seat) || seat < 1) throw new Error(`Statement ${id} has no seat.`);
    const statement = typeof rec.statement === "string" ? rec.statement.replace(/\s+/g, " ").trim() : "";
    if (!statement) throw new Error(`Statement ${id} has no text.`);
    const scope = rec.scope === "inputs" ? "inputs" : "output";
    let ids = Array.isArray(rec.inputFileIds) ? rec.inputFileIds.filter((item): item is string => typeof item === "string") : [];
    const droppedAcceptance = ids.some((item) => item === ACCEPTANCE || item === "acceptance");
    ids = mapIds(ids.filter((item) => item !== ACCEPTANCE && item !== "acceptance"), inputs);
    let inferred = false;
    if (scope === "inputs" && ids.length === 0) {
      ids = inferFileScope(statement, inputs.map((file) => ({ id: file.id, name: file.name })), []).inputFileIds.filter((item) => item !== ACCEPTANCE);
      inferred = true;
    }
    if (droppedAcceptance) inferred = true;
    return {
      seat,
      id,
      family: typeof rec.family === "string" ? rec.family : "",
      tag: typeof rec.tag === "string" ? rec.tag : "",
      statement,
      notes: typeof rec.notes === "string" ? rec.notes : "",
      scope,
      inputFileIds: scope === "inputs" ? ids : [],
      inferred: scope === "inputs" && inferred,
    };
  });
}

function rowsOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    if (Array.isArray(rec.statements)) return rec.statements;
    if (Array.isArray(rec.rubric)) return rec.rubric;
  }
  throw new Error("A JSON rubric is a list of statements, or an object with a statements list.");
}

export function parseCsvRubric(text: string): TaskDraft {
  const table = parseCsv(text);
  const header = table[0]?.map((cell) => cell.trim().toLowerCase());
  if (!header || !header.includes("statement") || !header.includes("id")) throw new Error("The CSV needs a header row with id and statement columns.");
  const rows = table.slice(1).map((cells) => {
    const rec: Record<string, string> = {};
    header.forEach((name, index) => {
      rec[name] = cells[index] ?? "";
    });
    return rec;
  });
  return blank({ source: "csv", statements: statementsFrom(rows, []) });
}

export function parseRubricJson(value: unknown): TaskDraft {
  return blank({ source: "json", statements: statementsFrom(rowsOf(value), []) });
}

const EVIDENCE_KEYS = ["lint", "golden", "stability", "gates", "humanAiEval", "origin", "reviewDecisions", "submission", "exportedAt"] as const;

/** Rubric-evidence JSON: the statements and the rubric version only. */
export function parseRubricEvidence(value: unknown): TaskDraft {
  if (!value || typeof value !== "object") throw new Error("The rubric-evidence file is not an object.");
  const obj = value as Record<string, unknown>;
  const rubric = obj.rubric;
  if (!rubric || typeof rubric !== "object" || !("version" in rubric)) throw new Error("The rubric-evidence file has no rubric version.");
  const version = (rubric as { version: unknown }).version;
  if (version === undefined || version === null || String(version).trim() === "") throw new Error("The rubric-evidence file has no rubric version.");
  if (!Array.isArray(obj.statements)) throw new Error("The rubric-evidence file has no statements.");
  const ignored = new Set<string>();
  for (const key of EVIDENCE_KEYS) if (key in obj) ignored.add(key);
  for (const row of obj.statements) {
    if (row && typeof row === "object") {
      for (const key of EVIDENCE_KEYS) if (key in row) ignored.add(key);
    }
  }
  return blank({
    source: "rubric-evidence",
    rubricVersion: String(version),
    statements: statementsFrom(obj.statements, []),
    ignored: [...ignored],
  });
}

/** Fill file lists again after the screen's input files change. A list the user edited is left as they left it. */
export function reinfer(statements: readonly DraftStatement[], inputs: readonly DraftInput[]): DraftStatement[] {
  return statements.map((statement) => {
    if (statement.scope !== "inputs" || !statement.inferred) return statement;
    const inputFileIds = inferFileScope(statement.statement, inputs.map((file) => ({ id: file.id, name: file.name })), []).inputFileIds.filter((id) => id !== ACCEPTANCE);
    return { ...statement, inputFileIds };
  });
}

function str(value: unknown, label: string): string {
  if (typeof value !== "string") throw new Error(`${label} is missing.`);
  return value;
}

/** The draft a save request is allowed to write. Extra fields on the wire are dropped. */
export function asDraft(value: unknown): TaskDraft {
  if (!value || typeof value !== "object") throw new Error("The import is missing the task.");
  const rec = value as Record<string, unknown>;
  const source = rec.source;
  if (source !== "folder" && source !== "csv" && source !== "json" && source !== "rubric-evidence") throw new Error("Unknown import source.");
  if (!Array.isArray(rec.statements) || rec.statements.length === 0) throw new Error("The rubric has no statements.");
  const inputs: DraftInput[] = [];
  if (Array.isArray(rec.inputs)) {
    for (const item of rec.inputs) {
      if (!item || typeof item !== "object") throw new Error("An input file is missing its name.");
      const file = item as Record<string, unknown>;
      const filename = str(file.filename, "An input file").trim();
      inputs.push({
        id: typeof file.id === "string" && file.id ? file.id : `in${inputs.length + 1}`,
        name: typeof file.name === "string" && file.name.trim() ? file.name.trim() : filename,
        filename,
        ...(typeof file.mime === "string" && file.mime ? { mime: file.mime } : {}),
        ...(typeof file.role === "string" ? { role: file.role } : {}),
        ...(typeof file.bytes === "number" ? { bytes: file.bytes } : {}),
      });
    }
  }
  const known = new Set(inputs.map((file) => file.id));
  const statements: DraftStatement[] = rec.statements.map((item, index) => {
    if (!item || typeof item !== "object") throw new Error(`Statement ${index + 1} is not an object.`);
    const row = item as Record<string, unknown>;
    const seat = Number(row.seat);
    if (!Number.isInteger(seat) || seat < 1) throw new Error(`Statement ${index + 1} has no seat.`);
    const scope = row.scope === "inputs" ? "inputs" : row.scope === "output" ? "output" : null;
    if (!scope) throw new Error(`Statement ${index + 1} has a scope other than output or inputs.`);
    const ids = Array.isArray(row.inputFileIds) ? row.inputFileIds.filter((id): id is string => typeof id === "string" && id !== ACCEPTANCE) : [];
    if (scope === "inputs" && ids.length === 0) throw new Error(`Statement ${typeof row.id === "string" ? row.id : index + 1} needs an input file, or its scope set back to output.`);
    if (ids.some((id) => !known.has(id) && id !== "task")) throw new Error(`Statement ${typeof row.id === "string" ? row.id : index + 1} names an input that is not in the file list.`);
    return {
      seat,
      id: str(row.id, `Statement ${index + 1}`).trim(),
      family: typeof row.family === "string" ? row.family : "",
      tag: typeof row.tag === "string" ? row.tag : "",
      statement: str(row.statement, `Statement ${index + 1}`).replace(/\s+/g, " ").trim(),
      notes: typeof row.notes === "string" ? row.notes : "",
      scope,
      inputFileIds: scope === "inputs" ? ids : [],
      inferred: row.inferred === true,
    };
  });
  return {
    id: str(rec.id, "The task id").trim(),
    title: str(rec.title, "The title").trim(),
    discipline: str(rec.discipline, "The discipline").trim(),
    body: str(rec.body, "The task text"),
    rubricVersion: typeof rec.rubricVersion === "string" ? rec.rubricVersion : null,
    statements,
    inputs,
    ignored: Array.isArray(rec.ignored) ? rec.ignored.filter((item): item is string => typeof item === "string") : [],
    source,
    sourceDir: typeof rec.sourceDir === "string" ? rec.sourceDir : null,
  };
}
