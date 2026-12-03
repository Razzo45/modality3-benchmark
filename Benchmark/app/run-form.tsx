"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import type { ApiKind, HarnessSettings } from "@/providers/types";

interface Props {
  apis: { id: ApiKind; label: string; baseUrl: string }[];
  tasks: { id: string; title: string; discipline: string; statements: number; inputs: number; check: boolean }[];
  defaults: { turns: number; maxTurns: number; settings: HarnessSettings; modality3Turns: string };
}

export function RunForm({ apis, tasks, defaults }: Props) {
  const router = useRouter();
  const first = apis[0]!;
  const [api, setApi] = useState<ApiKind>(first.id);
  const [baseUrl, setBaseUrl] = useState(first.baseUrl);
  const [modelId, setModelId] = useState("");
  const [key, setKey] = useState("");
  const [turns, setTurns] = useState(String(defaults.turns));
  const [modalityTurns, setModalityTurns] = useState(defaults.modality3Turns);
  const [modalityNote, setModalityNote] = useState("");
  const [picked, setPicked] = useState<string[]>(tasks.filter((task) => !task.check).map((task) => task.id));
  const [maxOutputTokens, setMaxOutputTokens] = useState("");
  const [limitFrom, setLimitFrom] = useState<string | null>(null);
  const [limitNote, setLimitNote] = useState("");
  const [looking, setLooking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const mock = api === "mock";

  async function lookUpLimit() {
    setLooking(true);
    setLimitNote("");
    try {
      const response = await fetch("/api/model-limit", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ api, baseUrl, modelId: modelId.trim(), key, anthropicVersion: defaults.settings.anthropicVersion }),
      });
      const body = (await response.json()) as { limit?: number | null; field?: string | null; message?: string; error?: string };
      if (!response.ok) throw new Error(body.error ?? "The provider could not be asked.");
      if (body.limit) {
        setMaxOutputTokens(String(body.limit));
        setLimitFrom(body.field ?? null);
      }
      setLimitNote(body.message ?? "");
    } catch (problem) {
      setLimitNote(problem instanceof Error ? problem.message : String(problem));
    } finally {
      setLooking(false);
    }
  }

  function chooseApi(next: ApiKind) {
    setApi(next);
    setMaxOutputTokens("");
    setLimitFrom(null);
    setLimitNote("");
    setBaseUrl(apis.find((item) => item.id === next)?.baseUrl ?? "");
  }

  async function saveModalityTurns(value: string) {
    setModalityNote("");
    const trimmed = value.trim();
    try {
      const response = await fetch("/api/modality3-turns", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ maxTurns: trimmed ? Number(trimmed) : null }),
      });
      const body = (await response.json()) as { maxTurns?: number | null; error?: string };
      if (!response.ok) throw new Error(body.error ?? "The Modality 3 turn cap was not saved.");
      setModalityNote(`Saved. A Modality 3 run stops after ${body.maxTurns} turn${body.maxTurns === 1 ? "" : "s"} on each file.`);
    } catch (problem) {
      setModalityNote(problem instanceof Error ? problem.message : String(problem));
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: {
            api,
            baseUrl,
            modelId: modelId.trim() || (mock ? "mock" : ""),
            settings: { ...defaults.settings, maxOutputTokens, maxOutputTokensFrom: limitFrom },
          },
          key: mock ? "" : key,
          turns: modalityTurns.trim() || "3",
          tasksAtOnce: 1,
          taskIds: picked,
        }),
      });
      const body = (await response.json()) as { id?: string; error?: string };
      if (!response.ok || !body.id) throw new Error(body.error ?? "The run could not be started.");
      setKey("");
      router.push(`/runs/${body.id}`);
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : String(problem));
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} autoComplete="off">
      <div className="grid">
        <label className="field">
          <span>API</span>
          <select value={api} onChange={(event) => chooseApi(event.target.value as ApiKind)}>
            {apis.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Model</span>
          <input type="text" value={modelId} onChange={(event) => setModelId(event.target.value)} required={!mock} spellCheck={false} />
        </label>
        {mock ? null : (
          <>
            <label className="field">
              <span>Key</span>
              <input type="password" value={key} onChange={(event) => setKey(event.target.value)} autoComplete="new-password" spellCheck={false} required />
            </label>
            <div className="field">
              <span>
                <label htmlFor="max-output">Maximum output tokens</label>
              </span>
              <div style={{ display: "flex", gap: 8 }}>
                <input
                  id="max-output"
                  type="number"
                  min={1}
                  step={1}
                  value={maxOutputTokens}
                  onChange={(event) => {
                    setMaxOutputTokens(event.target.value);
                    setLimitFrom(null);
                  }}
                  required
                  style={{ flex: 1 }}
                />
                <button type="button" className="secondary" onClick={lookUpLimit} disabled={looking || !modelId.trim()}>
                  {looking ? "Asking…" : "Ask the provider"}
                </button>
              </div>
              {limitNote ? (
                <small role="status" style={{ display: "block", marginTop: 4 }}>
                  {limitNote}
                </small>
              ) : null}
            </div>
          </>
        )}
        <label className="field">
          <span>Turns</span>
          <input type="number" min={1} max={defaults.maxTurns} step={1} value={turns} onChange={(event) => setTurns(event.target.value)} required />
        </label>
        <label className="field">
          <span>Modality 3 turns</span>
          <input
            type="number"
            min={1}
            step={1}
            value={modalityTurns}
            onChange={(event) => setModalityTurns(event.target.value)}
            onBlur={(event) => void saveModalityTurns(event.target.value)}
          />
          <small style={{ display: "block", marginTop: 4 }}>
            Start runs the Modality 3 Node sandbox. This number is the turn cap. It starts at 3.
          </small>
          {modalityNote ? (
            <small role="status" style={{ display: "block", marginTop: 4 }}>
              {modalityNote}
            </small>
          ) : null}
        </label>
        <fieldset className="field tasks">
          <legend>Tasks</legend>
          {tasks.map((task) => (
            <label className="check" key={task.id}>
              <input
                type="checkbox"
                checked={picked.includes(task.id)}
                onChange={(event) => setPicked(event.target.checked ? [...picked, task.id] : picked.filter((id) => id !== task.id))}
              />
              <span>{task.title}</span>
            </label>
          ))}
        </fieldset>
      </div>
      {error ? (
        <div className="notice bad" style={{ marginTop: 16, marginBottom: 0 }} role="alert">
          {error}
        </div>
      ) : null}
      <div className="actions">
        <button type="submit" disabled={busy || picked.length === 0}>
          {busy ? "Starting…" : "Start"}
        </button>
      </div>
    </form>
  );
}
