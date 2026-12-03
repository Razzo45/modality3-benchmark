/**
 * Loads a task from the pack: the body, the input files and the rubric.
 *
 * The rubric is handed to the judge only. Nothing here that reaches a tested model
 * contains a rubric statement, a rubric note or an input's role label.
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { currentPackVersion, fileHash, packDir } from "@/config";
import type { GradeStatement } from "@/judge/autorater";
import { ACCEPTANCE, inferFileScope, TASK_BODY } from "@/judge/fileScope";
import { sha256 } from "@/util";

const packSchema = z.object({
  version: z.string(),
  /** An earlier pack that still holds any task folder this version did not rewrite. */
  basedOn: z.string().optional(),
  tasks: z.array(z.object({ id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/), title: z.string().min(1), discipline: z.string().min(1), check: z.boolean().optional() })).min(1),
});

const rubricRowSchema = z.object({
  seat: z.number().int().positive(),
  id: z.string().min(1),
  family: z.string().optional(),
  tag: z.string().default(""),
  statement: z.string().min(1),
  notes: z.string().optional(),
  scope: z.enum(["output", "inputs"]).default("output"),
  /** Set when an import named the files. Absent means the wording rule still decides. */
  inputFileIds: z.array(z.string()).optional(),
});

const inputRowSchema = z.object({ name: z.string().min(1), filename: z.string().min(1), mime: z.string().optional(), role: z.string().optional(), bytes: z.number().optional() });

export interface TaskInput {
  /** A short id the judge uses to refer to the file. */
  id: string;
  name: string;
  absPath: string;
  bytes: number;
  sha256: string;
}

export interface TaskSummary {
  id: string;
  title: string;
  discipline: string;
  statements: number;
  inputs: number;
  /**
   * True for a task that checks the platform itself and is no part of the benchmark:
   * its rubric was written for this platform, a run of it is always a test run, and it
   * never counts towards a model's result.
   */
  check: boolean;
}

export interface Task extends TaskSummary {
  dir: string;
  packVersion: string;
  /** The task message, exactly as it is in the pack. */
  body: string;
  bodySha256: string;
  inputFiles: TaskInput[];
  /** For the judge only. */
  rubric: (GradeStatement & { seat: number })[];
  rubricSha256: string;
  /** One line telling the judge which task this is. */
  taskContext: string;
}

function readPack(version: string) {
  const file = path.join(packDir(version), "pack.json");
  if (!fs.existsSync(file)) throw new Error(`Task pack ${version} was not found at ${file}`);
  return packSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
}

/** The folder that holds a task's body. A later pack version keeps an unchanged task in the earlier pack. */
export function taskContentDir(version: string, taskId: string, depth = 0): string {
  if (depth > 8) throw new Error(`Task pack ${version} refers to itself.`);
  const pack = readPack(version);
  if (!pack.tasks.some((task) => task.id === taskId)) throw new Error(`Task ${taskId} is not in pack ${version}`);
  const own = path.join(packDir(version), taskId);
  if (fs.existsSync(path.join(own, "task-body.md"))) return own;
  if (pack.basedOn) return taskContentDir(pack.basedOn, taskId, depth + 1);
  throw new Error(`Task ${taskId} is missing its folder in pack ${version}`);
}

export function loadTask(taskId: string, version = currentPackVersion()): Task {
  const pack = readPack(version);
  const entry = pack.tasks.find((task) => task.id === taskId);
  if (!entry) throw new Error(`Task ${taskId} is not in pack ${version}`);
  const dir = taskContentDir(version, entry.id);
  const read = (name: string) => {
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) throw new Error(`Task ${taskId} is missing ${name}`);
    return fs.readFileSync(file, "utf8");
  };

  const body = read("task-body.md");
  const rubricText = read("rubric.json");
  const rows = z.array(rubricRowSchema).min(1).parse(JSON.parse(rubricText));
  const seen = new Set<string>();
  const ordered = rows.slice().sort((a, b) => a.seat - b.seat);
  for (const row of ordered) {
    if (seen.has(row.id)) throw new Error(`Task ${taskId}: rubric id ${row.id} appears twice`);
    seen.add(row.id);
  }

  const manifest = z.array(inputRowSchema).parse(JSON.parse(read("inputs-manifest.json")));
  const inputFiles: TaskInput[] = manifest.map((row, index) => {
    const name = path.basename(row.filename);
    const absPath = path.join(dir, "inputs", name);
    if (!fs.existsSync(absPath)) throw new Error(`Task ${taskId}: input file ${name} is missing`);
    return { id: `in${index + 1}`, name, absPath, ...fileHash(absPath) };
  });

  // A pilot rubric row can say it needs the input files without naming any. The judge
  // refuses such a row, so the files are worked out here from the wording, by gdp's own
  // rule. A row whose wording points at no input is judged on the output alone.
  const knownInputs = new Set(inputFiles.map((file) => file.id));
  const rubric = ordered.map((row) => {
    const statement = row.statement.replace(/\s+/g, " ").trim();
    const base = { id: row.id, seat: row.seat, statement, tag: row.tag, outputFile: null };
    if (row.scope !== "inputs") return { ...base, scope: row.scope, inputFileIds: [] as string[] };
    const stored = (row.inputFileIds ?? []).filter((id) => (knownInputs.has(id) || id === TASK_BODY) && id !== ACCEPTANCE);
    const inputFileIds = stored.length > 0 ? stored : inferFileScope(statement, inputFiles, []).inputFileIds;
    return inputFileIds.length ? { ...base, scope: "inputs" as const, inputFileIds } : { ...base, scope: "output" as const, inputFileIds: [] as string[] };
  });

  return {
    id: entry.id,
    title: entry.title,
    discipline: entry.discipline,
    check: entry.check === true,
    statements: rubric.length,
    inputs: inputFiles.length,
    dir,
    packVersion: pack.version,
    body,
    bodySha256: sha256(body),
    inputFiles,
    rubric,
    rubricSha256: sha256(rubricText),
    taskContext: `Task: ${entry.title}`,
  };
}

export function listTasks(version = currentPackVersion()): TaskSummary[] {
  return readPack(version).tasks.map((entry) => {
    const task = loadTask(entry.id, version);
    return { id: task.id, title: task.title, discipline: task.discipline, statements: task.statements, inputs: task.inputs, check: task.check };
  });
}

/** Input files by lower-case name, for the builder: a composition places them by filename. */
export function filesByName(task: Task): Map<string, string> {
  return new Map(task.inputFiles.map((file) => [file.name.toLowerCase(), file.absPath]));
}
