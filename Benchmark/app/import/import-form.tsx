"use client";

import { useState } from "react";
import { reinfer, type DraftInput, type TaskDraft } from "@/tasks/draft";

type Kind = "folder" | "csv" | "json" | "rubric-evidence";

export function ImportForm() {
  const [kind, setKind] = useState<Kind>("folder");
  const [folder, setFolder] = useState("");
  const [text, setText] = useState("");
  const [draft, setDraft] = useState<TaskDraft | null>(null);
  const [version, setVersion] = useState("0.2");
  const [useForNewRuns, setUseForNewRuns] = useState(true);
  const [uploads, setUploads] = useState<File[]>([]);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  async function readSource() {
    setError("");
    setMessage("");
    setBusy(true);
    try {
      const res = await fetch("/api/import/preview", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind, folder, text }),
      });
      const body = (await res.json()) as { error?: string; draft?: TaskDraft; suggestedVersion?: string };
      if (!res.ok || !body.draft) {
        setError(body.error ?? "The file could not be read.");
        return;
      }
      setDraft(body.draft);
      if (body.suggestedVersion) setVersion(body.suggestedVersion);
      setUploads([]);
    } catch {
      setError("The file could not be read.");
    } finally {
      setBusy(false);
    }
  }

  function changeScope(index: number, scope: "output" | "inputs") {
    setDraft((current) => {
      if (!current) return current;
      const statements = current.statements.map((row, at) => {
        if (at !== index) return row;
        return scope === "output" ? { ...row, scope, inputFileIds: [], inferred: false } : { ...row, scope, inputFileIds: [], inferred: true };
      });
      return { ...current, statements: reinfer(statements, current.inputs) };
    });
  }

  function toggleFile(index: number, fileId: string, on: boolean) {
    setDraft((current) => {
      if (!current) return current;
      const statements = current.statements.map((row, at) => {
        if (at !== index) return row;
        const ids = new Set(row.inputFileIds);
        if (on) ids.add(fileId);
        else ids.delete(fileId);
        return { ...row, scope: ids.size > 0 ? ("inputs" as const) : row.scope, inputFileIds: [...ids], inferred: false };
      });
      return { ...current, statements };
    });
  }

  function setRole(filename: string, role: string) {
    setDraft((current) => {
      if (!current) return current;
      return { ...current, inputs: current.inputs.map((file) => (file.filename === filename ? { ...file, role } : file)) };
    });
  }

  function addFiles(list: FileList | null) {
    if (!list || !draft) return;
    const inputs: DraftInput[] = [...list].map((file, index) => ({
      id: `in${index + 1}`,
      name: file.name,
      filename: file.name,
      bytes: file.size,
      role: draft.inputs.find((item) => item.filename === file.name)?.role ?? "",
    }));
    setUploads([...list]);
    setDraft({ ...draft, inputs, statements: reinfer(draft.statements, inputs) });
  }

  async function save() {
    if (!draft) return;
    setError("");
    setMessage("");
    setBusy(true);
    try {
      const payload = { version, useForNewRuns, draft };
      const res = uploads.length
        ? await fetch("/api/import", { method: "POST", body: formOf(payload, uploads) })
        : await fetch("/api/import", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
      const body = (await res.json()) as { error?: string; status?: string; version?: string; basedOn?: string | null };
      if (!res.ok) {
        setError(body.error ?? "The task was not saved.");
        return;
      }
      const kept = body.basedOn ? ` Tasks already in pack ${body.basedOn} stay there, and their files were not copied.` : "";
      setMessage(body.status === "unchanged" ? `Pack ${body.version} already had this task, with the same body, inputs and rubric.${kept}` : `Saved pack ${body.version}.${kept}`);
    } catch {
      setError("The task was not saved.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="panel">
      <div className="grid">
        <label className="field">
          <span>Source</span>
          <select value={kind} onChange={(event) => setKind(event.target.value as Kind)}>
            <option value="folder">Task folder</option>
            <option value="csv">CSV rubric</option>
            <option value="json">JSON rubric</option>
            <option value="rubric-evidence">Rubric-evidence JSON</option>
          </select>
        </label>
        {kind === "folder" ? (
          <label className="field">
            <span>Folder</span>
            <input type="text" value={folder} onChange={(event) => setFolder(event.target.value)} placeholder="C:\path\to\task" spellCheck={false} />
          </label>
        ) : (
          <label className="field wide">
            <span>{kind === "csv" ? "CSV" : "JSON"}</span>
            <textarea value={text} onChange={(event) => setText(event.target.value)} spellCheck={false} />
          </label>
        )}
      </div>
      <p>
        <button type="button" onClick={() => void readSource()} disabled={busy}>
          Read
        </button>
      </p>
      {error ? <p className="notice bad">{error}</p> : null}
      {message ? <p className="notice ok">{message}</p> : null}
      {draft ? (
        <>
          {draft.ignored.length ? <p className="notice warn">Left out: {draft.ignored.join(", ")}. Only the statements{draft.rubricVersion ? ` and rubric version ${draft.rubricVersion}` : ""} were read.</p> : null}
          <div className="grid">
            <label className="field">
              <span>Task id</span>
              <input type="text" value={draft.id} onChange={(event) => setDraft({ ...draft, id: event.target.value })} spellCheck={false} />
            </label>
            <label className="field">
              <span>Title</span>
              <input type="text" value={draft.title} onChange={(event) => setDraft({ ...draft, title: event.target.value })} />
            </label>
            <label className="field">
              <span>Discipline</span>
              <input type="text" value={draft.discipline} onChange={(event) => setDraft({ ...draft, discipline: event.target.value })} placeholder="web" />
            </label>
            <label className="field">
              <span>Pack version</span>
              <input type="text" value={version} onChange={(event) => setVersion(event.target.value)} spellCheck={false} />
              <small>A change to the body, the inputs or the rubric is saved as this version. Pack 0.1 is left as it is.</small>
            </label>
            <label className="field wide">
              <span>Task text</span>
              <textarea value={draft.body} onChange={(event) => setDraft({ ...draft, body: event.target.value })} spellCheck={false} />
              {draft.source === "rubric-evidence" ? <small>This file has no task text. Paste it here.</small> : null}
            </label>
          </div>
          {draft.source !== "folder" ? (
            <label className="field">
              <span>Input files</span>
              <input type="file" multiple onChange={(event) => addFiles(event.target.files)} />
            </label>
          ) : null}
          {draft.inputs.length ? (
            <table>
              <thead>
                <tr>
                  <th>File</th>
                  <th>Id</th>
                  <th>Role</th>
                </tr>
              </thead>
              <tbody>
                {draft.inputs.map((file) => (
                  <tr key={file.id}>
                    <td className="mono">{file.filename}</td>
                    <td className="mono">{file.id}</td>
                    <td>
                      <input type="text" value={file.role ?? ""} onChange={(event) => setRole(file.filename, event.target.value)} placeholder="kept, never shown to a model" />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="muted small">No input files yet.</p>
          )}
          <h3>Statements</h3>
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>Seat</th>
                  <th>Statement</th>
                  <th>Scope</th>
                  <th>Inputs</th>
                </tr>
              </thead>
              <tbody>
                {draft.statements.map((row, index) => (
                  <tr key={row.id}>
                    <td className="num">{row.seat}</td>
                    <td>
                      {row.statement}
                      {row.notes ? <p className="small muted">Note (kept, never sent): {row.notes}</p> : null}
                    </td>
                    <td>
                      <select value={row.scope} onChange={(event) => changeScope(index, event.target.value as "output" | "inputs")}>
                        <option value="output">output</option>
                        <option value="inputs">inputs</option>
                      </select>
                    </td>
                    <td>
                      {row.inferred ? <span className="pill warn">inferred</span> : null}
                      {draft.inputs.map((file) => (
                        <label className="check" key={file.id}>
                          <input type="checkbox" checked={row.inputFileIds.includes(file.id)} onChange={(event) => toggleFile(index, file.id, event.target.checked)} />
                          {file.filename}
                        </label>
                      ))}
                      {row.inputFileIds.filter((id) => !draft.inputs.some((file) => file.id === id)).map((id) => (
                        <span key={id} className="small muted">
                          {id}{" "}
                          <button type="button" onClick={() => toggleFile(index, id, false)}>
                            drop
                          </button>
                        </span>
                      ))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <label className="check">
            <input type="checkbox" checked={useForNewRuns} onChange={(event) => setUseForNewRuns(event.target.checked)} />
            Use this pack version for new runs
          </label>
          <p>
            <button type="button" onClick={() => void save()} disabled={busy}>
              Save task
            </button>
          </p>
        </>
      ) : null}
    </div>
  );
}

function formOf(payload: unknown, files: File[]): FormData {
  const form = new FormData();
  form.set("payload", JSON.stringify(payload));
  for (const file of files) form.append("files", file);
  return form;
}
