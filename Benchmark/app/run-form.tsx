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
  const [generator, setGenerator] = useState<"modality3" | "composition">("modality3");
  const [planThinking, setPlanThinking] = useState("medium");
  const [buildThinking, setBuildThinking] = useState("low");
  const [priceInput, setPriceInput] = useState("");
  const [priceOutput, setPriceOutput] = useState("");
  const [priceCached, setPriceCached] = useState("");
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
            settings: { ...defaults.settings, maxOutputTokens, maxOutputTokensFrom: limitFrom, planThinking: planThinking.trim() || null, buildThinking: buildThinking.trim() || null, priceInput, priceOutput, priceCached },
          },
          key: mock ? "" : key,
          turns,
          generator,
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
        {mock ? null : (
          <div className="field">
            <span>Thinking</span>
            <div style={{ display: "flex", gap: 8 }}>
              <label style={{ flex: 1 }}>
                <small style={{ display: "block" }}>While planning and inspecting</small>
                <input type="text" value={planThinking} onChange={(event) => setPlanThinking(event.target.value)} spellCheck={false} />
              </label>
              <label style={{ flex: 1 }}>
                <small style={{ display: "block" }}>While writing a file or a program</small>
                <input type="text" value={buildThinking} onChange={(event) => setBuildThinking(event.target.value)} spellCheck={false} />
              </label>
            </div>
            <small style={{ display: "block", marginTop: 4 }}>
              One word each, such as low, medium or high. Sent as the thinking level to Gemini and as the effort to the other APIs. Leave a box empty to send nothing and let the model use its own default. A model that does not take the setting will refuse the request, and the run page will say so.
            </small>
          </div>
        )}
        {mock ? null : (
          <div className="field">
            <span>Prices, in dollars per million tokens</span>
            <div style={{ display: "flex", gap: 8 }}>
              <label style={{ flex: 1 }}>
                <small style={{ display: "block" }}>Input</small>
                <input type="number" min={0} step="any" value={priceInput} onChange={(event) => setPriceInput(event.target.value)} />
              </label>
              <label style={{ flex: 1 }}>
                <small style={{ display: "block" }}>Output (thinking included)</small>
                <input type="number" min={0} step="any" value={priceOutput} onChange={(event) => setPriceOutput(event.target.value)} />
              </label>
              <label style={{ flex: 1 }}>
                <small style={{ display: "block" }}>Cached input (optional)</small>
                <input type="number" min={0} step="any" value={priceCached} onChange={(event) => setPriceCached(event.target.value)} />
              </label>
            </div>
            <small style={{ display: "block", marginTop: 4 }}>
              From the provider&apos;s price list. Used only when the API reports tokens and no cost (Gemini, Anthropic and OpenAI directly); OpenRouter reports the cost itself. Nothing here is sent to the API. Left empty, the run shows no cost.
            </small>
          </div>
        )}
        <label className="field">
          <span>Turns</span>
          <input type="number" min={1} max={defaults.maxTurns} step={1} value={turns} onChange={(event) => setTurns(event.target.value)} required />
        </label>
        <label className="field">
          <span>How the model makes its files</span>
          <select value={generator} onChange={(event) => setGenerator(event.target.value === "composition" ? "composition" : "modality3")}>
            <option value="modality3">Modality 3: it writes programs the platform runs</option>
            <option value="composition">Composition: it writes a description the platform builds</option>
          </select>
          <small style={{ display: "block", marginTop: 4 }}>
            Both use the same checks, the same turns and the same judge. In Modality 3 a turn is up to 12 programs, each answered with what it printed and the files it wrote.
          </small>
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
