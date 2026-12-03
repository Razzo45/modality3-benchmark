/**
 * Writes an imported task into a pack.
 *
 * A pack version, once written, is left as it is. A new or changed task is the
 * next version. That version lists every earlier task and stores only the task
 * that changed, so the pilot's large input files are not copied. Unchanged files
 * that do have to be stored are hard-linked.
 */
import fs from "node:fs";
import path from "node:path";
import { fileHash } from "@/config";
import { readJson, sha256, writeJson } from "@/util";
import { compareVersions, parseCsv, statementsFrom, titleFromFolder, type DraftInput, type TaskDraft } from "./draft";

const VERSION_NAME = /^\d+(?:\.\d+)*$/;
const TASK_ID = /^[a-z0-9][a-z0-9-]*$/;
const LARGE_FILE = 16 * 1024 * 1024;

interface PackEntry {
  id: string;
  title: string;
  discipline: string;
  check?: boolean;
}

interface PackFile {
  version: string;
  basedOn?: string;
  tasks: PackEntry[];
}

export function listPackVersions(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root)
    .filter((name) => VERSION_NAME.test(name) && fs.existsSync(path.join(root, name, "pack.json")))
    .sort(compareVersions);
}

function safeFileName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed || /[\\/]/.test(trimmed) || trimmed !== path.basename(trimmed)) throw new Error(`"${name}" is not a file name.`);
  return trimmed;
}

export function readTaskFolder(folder: string): TaskDraft {
  const dir = path.resolve(folder);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error("That folder was not found.");
  const bodyFile = path.join(dir, "task-body.md");
  if (!fs.existsSync(bodyFile)) throw new Error("The folder has no task-body.md.");
  const ignored: string[] = [];
  if (fs.existsSync(path.join(dir, "acceptance-criteria.md"))) ignored.push("acceptance criteria");
  const meta = readJson<{ title?: string }>(path.join(dir, "meta.json"));
  const folderName = path.basename(dir);
  const title = titleFromFolder(meta?.title, folderName);
  const inputs = readInputs(dir);
  let rows: unknown[];
  if (fs.existsSync(path.join(dir, "rubric.json"))) {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, "rubric.json"), "utf8")) as unknown;
    if (!Array.isArray(parsed)) throw new Error("rubric.json is not a list of statements.");
    rows = parsed;
  } else if (fs.existsSync(path.join(dir, "rubric.csv"))) {
    const table = parseCsv(fs.readFileSync(path.join(dir, "rubric.csv"), "utf8"));
    const header = table[0]?.map((cell) => cell.trim().toLowerCase());
    if (!header) throw new Error("The folder's rubric.csv is empty.");
    rows = table.slice(1).map((cells) => {
      const rec: Record<string, string> = {};
      header.forEach((name, index) => {
        rec[name] = cells[index] ?? "";
      });
      return rec;
    });
  } else throw new Error("The folder has no rubric.json or rubric.csv.");
  const statements = statementsFrom(rows, inputs);
  return {
    id: TASK_ID.test(folderName) ? folderName : slug(title),
    title,
    discipline: "",
    body: fs.readFileSync(bodyFile, "utf8"),
    rubricVersion: null,
    statements,
    inputs,
    ignored,
    source: "folder",
    sourceDir: dir,
  };
}

function slug(title: string): string {
  const id = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return TASK_ID.test(id) ? id : "task";
}

function readInputs(dir: string): DraftInput[] {
  const manifestFile = path.join(dir, "inputs-manifest.json");
  let rows: { name?: string; filename?: string; mime?: string; role?: string; bytes?: number }[] = [];
  if (fs.existsSync(manifestFile)) {
    const parsed = JSON.parse(fs.readFileSync(manifestFile, "utf8")) as unknown;
    if (!Array.isArray(parsed)) throw new Error("inputs-manifest.json is not a list.");
    rows = parsed;
  } else if (fs.existsSync(path.join(dir, "inputs"))) {
    rows = fs
      .readdirSync(path.join(dir, "inputs"))
      .filter((name) => fs.statSync(path.join(dir, "inputs", name)).isFile())
      .map((filename) => ({ name: filename, filename }));
  }
  return rows.map((row, index) => {
    const filename = safeFileName(String(row.filename || row.name || ""));
    return {
      id: `in${index + 1}`,
      name: row.name?.trim() || filename,
      filename,
      ...(row.mime ? { mime: row.mime } : {}),
      ...(row.role ? { role: row.role } : {}),
      ...(typeof row.bytes === "number" ? { bytes: row.bytes } : {}),
    };
  });
}

function findTaskDir(root: string, version: string, id: string, depth = 0): string | null {
  if (depth > 8) return null;
  const own = path.join(root, version, id);
  if (fs.existsSync(path.join(own, "task-body.md"))) return own;
  const pack = readJson<PackFile>(path.join(root, version, "pack.json"));
  if (pack?.basedOn) return findTaskDir(root, pack.basedOn, id, depth + 1);
  return null;
}

function rubricDocument(draft: TaskDraft): unknown[] {
  return draft.statements
    .slice()
    .sort((a, b) => a.seat - b.seat)
    .map((row) => ({
      seat: row.seat,
      id: row.id,
      family: row.family,
      tag: row.tag,
      statement: row.statement,
      notes: row.notes,
      scope: row.scope,
      ...(row.inputFileIds.length ? { inputFileIds: row.inputFileIds } : {}),
    }));
}

function sameText(a: string, b: string): boolean {
  return a.replace(/\r\n/g, "\n") === b.replace(/\r\n/g, "\n");
}

function fileSha(abs: string): string {
  return fs.statSync(abs).size > LARGE_FILE ? fileHash(abs).sha256 : sha256(fs.readFileSync(abs));
}

function sameInputs(dir: string, draft: TaskDraft, files: readonly { filename: string; data: Buffer }[], sourceDir: string | null): boolean {
  const manifest = readJson<{ filename?: string; role?: string }[]>(path.join(dir, "inputs-manifest.json")) ?? [];
  if (manifest.length !== draft.inputs.length) return false;
  for (let i = 0; i < manifest.length; i += 1) {
    const have = manifest[i]!;
    const want = draft.inputs[i]!;
    if (have.filename !== want.filename) return false;
    if ((have.role ?? "") !== (want.role ?? "")) return false;
    const got = path.join(dir, "inputs", safeFileName(String(have.filename)));
    const upload = files.find((file) => file.filename === want.filename);
    const next = upload ? sha256(upload.data) : sourceDir ? fileSha(inputPath(sourceDir, want.filename)) : null;
    if (next === null || !fs.existsSync(got) || fileSha(got) !== next) return false;
  }
  return true;
}

function inputPath(sourceDir: string, filename: string): string {
  const dir = path.resolve(sourceDir, "inputs");
  const abs = path.resolve(dir, safeFileName(filename));
  const rel = path.relative(dir, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`"${filename}" is not in the folder's inputs.`);
  if (!fs.existsSync(abs)) throw new Error(`Input file ${filename} is missing from the folder.`);
  return abs;
}

function putFile(dest: string, from: string | Buffer): void {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (typeof from !== "string") {
    fs.writeFileSync(dest, from);
    return;
  }
  try {
    fs.linkSync(from, dest);
  } catch {
    if (fs.statSync(from).size > LARGE_FILE) throw new Error(`${path.basename(from)} is large and could not be linked, so it was not copied.`);
    fs.copyFileSync(from, dest);
  }
}

export function placeTask(opts: {
  packsRoot: string;
  version: string;
  draft: TaskDraft;
  files?: { filename: string; data: Buffer }[];
}): { status: "created" | "unchanged"; version: string; dir: string; basedOn: string | null } {
  const version = opts.version.trim();
  if (!VERSION_NAME.test(version)) throw new Error("A pack version is numbers, like 0.2.");
  const draft = opts.draft;
  const id = draft.id.trim();
  if (!TASK_ID.test(id)) throw new Error("A task id is lowercase letters, numbers and dashes, and starts with a letter or number.");
  const title = draft.title.trim();
  if (!title || !/[a-z0-9]/i.test(title)) throw new Error("The task needs a title. A line of dashes is not a title.");
  const discipline = draft.discipline.trim();
  if (!discipline) throw new Error("The task needs a discipline.");
  if (!draft.body.trim()) throw new Error("The task needs its text. A rubric-evidence file has none, so add it on the import screen.");
  const files = (opts.files ?? []).map((file) => ({ filename: safeFileName(file.filename), data: file.data }));
  const root = opts.packsRoot;
  const packFile = path.join(root, version, "pack.json");
  const existing = readJson<PackFile>(packFile);
  const contentDir = existing ? findTaskDir(root, version, id) : null;
  if (existing?.tasks.some((task) => task.id === id) && contentDir) {
    const entry = existing.tasks.find((task) => task.id === id)!;
    const body = fs.readFileSync(path.join(contentDir, "task-body.md"), "utf8");
    const rubric = readJson<unknown[]>(path.join(contentDir, "rubric.json")) ?? [];
    const same =
      entry.title === title &&
      entry.discipline === discipline &&
      sameText(body, draft.body) &&
      JSON.stringify(rubric) === JSON.stringify(rubricDocument(draft)) &&
      sameInputs(contentDir, draft, files, draft.sourceDir);
    if (same) return { status: "unchanged", version, dir: contentDir, basedOn: existing.basedOn ?? null };
    throw new Error(`Pack ${version} already has this task with a different body, inputs or rubric. A change needs a new pack version.`);
  }
  if (existing) throw new Error(`Pack ${version} is already saved. A new task needs a new pack version.`);

  const earlier = listPackVersions(root).filter((name) => compareVersions(name, version) < 0);
  const basedOn = earlier.at(-1) ?? null;
  const base = basedOn ? readJson<PackFile>(path.join(root, basedOn, "pack.json")) : null;
  const previous = base?.tasks.find((task) => task.id === id);
  const entry: PackEntry = { id, title, discipline, ...(previous?.check ? { check: true } : {}) };
  const tasks = (base?.tasks ?? []).map((task) => (task.id === id ? entry : task));
  if (!tasks.some((task) => task.id === id)) tasks.push(entry);
  const dir = path.join(root, version, id);
  fs.mkdirSync(path.join(dir, "inputs"), { recursive: true });
  fs.writeFileSync(path.join(dir, "task-body.md"), draft.body.replace(/\r\n/g, "\n"));
  writeJson(path.join(dir, "rubric.json"), rubricDocument(draft));
  const manifest = draft.inputs.map((file) => {
    const filename = safeFileName(file.filename);
    const upload = files.find((item) => item.filename === filename);
    const from = upload ? upload.data : inputPath(draft.sourceDir ?? "", filename);
    const dest = path.join(dir, "inputs", filename);
    putFile(dest, from);
    const bytes = fs.statSync(dest).size;
    return {
      name: file.name,
      filename,
      ...(file.mime ? { mime: file.mime } : {}),
      ...(file.role ? { role: file.role } : {}),
      bytes,
    };
  });
  writeJson(path.join(dir, "inputs-manifest.json"), manifest);
  writeJson(path.join(root, version, "pack.json"), { version, ...(basedOn ? { basedOn } : {}), tasks } satisfies PackFile);
  return { status: "created", version, dir, basedOn };
}
