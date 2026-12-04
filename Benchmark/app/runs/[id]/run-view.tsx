"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import type { RunView as RunData, TaskView, TurnView } from "@/harness/read";
import { kindScores } from "@/judge/kinds";
import { settingsSent } from "@/providers/describe";
import { londonTime } from "../../time";

type Loaded = RunData & { folder: string; judgeNow: { mock: boolean; model: string; locked: boolean } };

const pct = (value: number | null | undefined) => (value === null || value === undefined ? "—" : value.toFixed(1));
const count = (value: number) => value.toLocaleString("en-GB");

export function RunView({ id }: { id: string }) {
  const [data, setData] = useState<Loaded | null>(null);
  const [problem, setProblem] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(async () => {
    try {
      const response = await fetch(`/api/runs/${id}`, { cache: "no-store" });
      const body = (await response.json()) as Loaded & { error?: string };
      if (!response.ok) throw new Error(body.error ?? "The run could not be read.");
      setData(body);
      setProblem("");
      return body.run.status === "running";
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
      return true;
    }
  }, [id]);

  const poll = useCallback(async () => {
    if (timer.current) clearTimeout(timer.current);
    const again = await load();
    if (again) timer.current = setTimeout(poll, 1500);
  }, [load]);

  useEffect(() => {
    void poll();
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [poll]);

  if (!data) return <p className="muted">{problem || "Loading…"}</p>;
  const { run } = data;
  const sent = settingsSent(run.model);
  return (
    <>
      <p className="small">
        <Link href="/">← All runs</Link>
      </p>
      <div className="headline">
        <h1>{run.model.modelId}</h1>
        <span className={`pill ${run.status}`}>{run.status}</span>
        {run.test || run.model.api === "mock" ? <span className="pill warn">test run</span> : null}
      </div>
      {run.test || run.model.api === "mock" ? <p className="small muted">This run was made to check the app. Its score is not a benchmark result.</p> : null}
      <p className="muted">
        Started {londonTime(run.createdAt)} · {run.model.api}
        {run.model.baseUrl ? ` at ${run.model.baseUrl}` : ""} · up to {run.turns} {run.turns === 1 ? "turn" : "turns"} · task pack {run.packVersion} · app revision {run.codeRevision}
      </p>
      {problem ? (
        <div className="notice bad" role="alert">
          {problem}
        </div>
      ) : null}
      {data.tasks.map((task) => (
        <Task key={task.taskId} data={data} task={task} refresh={poll} />
      ))}
      <section className="panel">
        <h2>Settings saved with this run</h2>
        <p className="small muted">The API key is not part of this and is not stored anywhere.</p>
        {sent.length ? (
          <table>
            <thead>
              <tr>
                <th>Setting</th>
                <th>Entered</th>
                <th>What each request carries</th>
              </tr>
            </thead>
            <tbody>
              {sent.map((row) => (
                <tr key={row.setting}>
                  <td>{row.setting}</td>
                  <td className="mono">{row.value}</td>
                  <td className="mono">{row.sent}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
        <details>
          <summary className="small">As saved in run.json</summary>
          <pre>{JSON.stringify({ model: run.model, turns: run.turns, test: run.test === true, judge: run.judge, generators: run.generators, scoringFingerprint: run.scoringFingerprint }, null, 2)}</pre>
        </details>
        <p className="small">
          Run folder: <span className="mono">{data.folder}</span>
        </p>
      </section>
    </>
  );
}

function fileUrl(runId: string, taskId: string, path: string): string {
  return `/api/runs/${runId}/file?task=${encodeURIComponent(taskId)}&path=${encodeURIComponent(path)}`;
}

function Task({ data, task, refresh }: { data: Loaded; task: TaskView; refresh: () => Promise<void> }) {
  const { run } = data;
  const url = (path: string) => fileUrl(run.id, task.taskId, path);
  return (
    <>
      {task.error ? <Stopped runId={run.id} task={task} refresh={refresh} /> : null}
      {run.status === "running" && task.state ? <Progress task={task} /> : null}
      {task.score ? <Score data={data} task={task} refresh={refresh} /> : null}

      {task.inputs.length ? (
        <section className="panel">
          <h2>Attached files, as the model is shown them</h2>
          <p className="small muted">
            Every model is shown the task&apos;s files in this one way: the measured facts and the text of each file, and the pictures below. The judge is shown the same views.
          </p>
          {task.inputs.map((input) => (
            <details key={input.name}>
              <summary>
                {input.name} <span className="muted">· {input.pictures.length} {input.pictures.length === 1 ? "picture" : "pictures"}</span>
              </summary>
              {input.text.length ? <pre>{input.text.join("\n\n")}</pre> : null}
              <div className="shots">
                {input.pictures.map((picture) => (
                  <figure key={picture.path}>
                    <a href={url(picture.path)} target="_blank" rel="noreferrer">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={url(picture.path)} alt={picture.label} loading="lazy" />
                    </a>
                    <figcaption>{picture.label.split(" — ").slice(1).join(" — ") || picture.label}</figcaption>
                  </figure>
                ))}
              </div>
            </details>
          ))}
        </section>
      ) : null}

      {task.criteria ? (
        <section className="panel">
          <h2>The model&apos;s own checks</h2>
          <p className="small muted">
            Written by the model before it started, then locked ({londonTime(task.criteria.lockedAt)}). They are shown back to it unchanged on every later turn. They are not the rubric and do not affect the score.
          </p>
          <ol className="checks">
            {task.criteria.criteria.map((row) => (
              <li key={row.id}>{row.check}</li>
            ))}
          </ol>
        </section>
      ) : null}

      {task.turns.length ? (
        <section className="panel">
          <h2>Turns</h2>
          {task.turns.map((turn) => (
            <Turn key={turn.turn} turn={turn} url={url} judged={task.final?.turn === turn.turn} checks={task.criteria?.criteria ?? []} />
          ))}
        </section>
      ) : null}

      {task.media ? <Media data={data} task={task} url={url} /> : null}

      {task.score ? <Statements task={task} /> : null}

      {task.calls.length ? (
        <section className="panel">
          <h2>Calls to the tested model</h2>
          <table>
            <thead>
              <tr>
                <th>Call</th>
                <th>Stop</th>
                <th className="num">Tokens in</th>
                <th className="num">Tokens out</th>
                <th className="num">Seconds</th>
                <th className="num">Attempts</th>
                <th className="num">Cost</th>
              </tr>
            </thead>
            <tbody>
              {task.calls.map((call, index) => (
                <tr key={index}>
                  <td>
                    {call.label}
                    {call.error ? (
                      <div className="evidence">
                        Failed{call.status ? ` with status ${call.status}` : ""}
                        {call.errorType ? ` (${call.errorType})` : ""}: {call.error}
                        {call.requestId ? ` Request id ${call.requestId}.` : ""}
                      </div>
                    ) : null}
                  </td>
                  <td>{call.error ? <span className="pill no">failed</span> : call.stop === "length" ? <span className="pill warn">cut off</span> : call.stop}</td>
                  <td className="num">{count(call.inputTokens)}</td>
                  <td className="num">{count(call.outputTokens)}</td>
                  <td className="num">{(call.latencyMs / 1000).toFixed(1)}</td>
                  <td className="num">{call.attempts}</td>
                  <td className="num">{call.costUsd === null ? "—" : `$${call.costUsd.toFixed(4)}${call.costFrom === "prices" ? " *" : ""}`}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ) : null}
    </>
  );
}

function Progress({ task }: { task: TaskView }) {
  const judge = task.state?.judgeProgress;
  const done = judge ? ((judge.pass - 1) * judge.total + judge.answered) / (judge.passes * judge.total) : 0;
  return (
    <section className="panel" aria-live="polite">
      <h2>In progress</h2>
      <p>{task.state?.step}</p>
      {judge ? (
        <>
          <p className="small muted">
            {judge.answered} of {judge.total} statements answered in pass {judge.pass} of {judge.passes}
          </p>
          <div className="bar">
            <i style={{ width: `${Math.round(done * 100)}%` }} />
          </div>
        </>
      ) : null}
    </section>
  );
}

function Stopped({ runId, task, refresh }: { runId: string; task: TaskView; refresh: () => Promise<void> }) {
  const error = task.error!;
  const seen = error.diagnosis ?? null;
  const requestFile = error.requestFile ?? null;
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const where = error.step === "criteria" ? "while the model was writing its checks" : error.step === "judge" ? "during judging" : `on turn ${error.turn}`;
  const source = { model: "The call to the model failed", output: "The model's reply could not be used", judge: "The judge could not go on", platform: "The app itself failed" }[error.source];

  async function send(action: "retry" | "judge_last_good") {
    setBusy(true);
    setProblem("");
    try {
      const response = await fetch(`/api/runs/${runId}/resume`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, key: action === "retry" ? key : "" }) });
      const body = (await response.json()) as { error?: string };
      if (!response.ok) throw new Error(body.error ?? "The run could not be continued.");
      setKey("");
      await refresh();
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="notice bad" role="alert">
      <strong>
        The run stopped {where}. {source}.
      </strong>
      <p>{error.message}</p>
      <p className="small">{error.help}</p>
      {seen ? (
        <table className="diagnosis">
          <tbody>
            <tr>
              <th>API</th>
              <td>
                {seen.api} at <span className="mono">{seen.host}</span>
              </td>
            </tr>
            <tr>
              <th>Model id sent</th>
              <td className="mono">{seen.model}</td>
            </tr>
            <tr>
              <th>Status</th>
              <td>{seen.status === null ? "No HTTP error status: either no answer arrived, or the reply began and then failed." : `HTTP ${seen.status}`}</td>
            </tr>
            {seen.errorType || seen.errorCode ? (
              <tr>
                <th>Error name</th>
                <td className="mono">{[seen.errorType, seen.errorCode].filter(Boolean).join(" · ")}</td>
              </tr>
            ) : null}
            <tr>
              <th>What the API said</th>
              <td style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{seen.text || "Nothing."}</td>
            </tr>
            {seen.requestId ? (
              <tr>
                <th>Request id</th>
                <td className="mono">{seen.requestId}</td>
              </tr>
            ) : null}
            <tr>
              <th>Attempts</th>
              <td>{seen.attempts}</td>
            </tr>
            {requestFile ? (
              <tr>
                <th>Request</th>
                <td>
                  <a href={fileUrl(runId, task.taskId, requestFile)} target="_blank" rel="noreferrer">
                    The request body as it was sent
                  </a>{" "}
                  (no key, pictures as short references)
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      ) : null}
      {seen ? <p className="small">Any key has been removed from the text above. A retry sends the same request with the same settings; to change the model id, the address or a setting, start a new run.</p> : null}
      <p className="small">Nothing was skipped and no score was made up. Finished steps are kept on disk.</p>
      {error.retryNeedsKey ? (
        <label className="field" style={{ maxWidth: 420, marginTop: 10 }}>
          <span>API key, to retry</span>
          <input type="password" value={key} onChange={(event) => setKey(event.target.value)} autoComplete="new-password" spellCheck={false} />
          <small>The key was held in memory only and was let go when the run stopped.</small>
        </label>
      ) : null}
      {problem ? <p>{problem}</p> : null}
      <div className="actions">
        <button type="button" disabled={busy || (error.retryNeedsKey && !key.trim())} onClick={() => send("retry")}>
          Retry this step
        </button>
        {error.canJudgeLastGood && error.lastGoodTurn !== null ? (
          <button type="button" className="secondary" disabled={busy} onClick={() => send("judge_last_good")}>
            Judge the last good output (turn {error.lastGoodTurn})
          </button>
        ) : null}
      </div>
    </section>
  );
}

function Score({ data, task, refresh }: { data: Loaded; task: TaskView; refresh: () => Promise<void> }) {
  const score = task.score!;
  const { run } = data;
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const ended = { FINAL: "The model said FINAL", turn_cap: "The turns ran out", last_good_after_error: "A later turn failed; the last good output was judged", no_delivery: "The model delivered no file" }[score.final.endedBy] ?? score.final.endedBy;

  async function rejudge(mode: "missing" | "replace_mock") {
    setBusy(true);
    setProblem("");
    try {
      const response = await fetch(`/api/runs/${run.id}/rejudge`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode }) });
      const body = (await response.json()) as { error?: string };
      if (!response.ok) throw new Error(body.error ?? "The run could not be judged again.");
      await refresh();
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel">
      <h2>Score · {score.taskTitle}</h2>
      {score.judge.mock ? (
        <div className="notice warn">
          <strong>This is not a real score.</strong>
          The judge was a mock: no model looked at the files, and every answer below is a fixed stand-in. It shows that the app works end to end, nothing more.
        </div>
      ) : null}
      {score.final.endedBy === "no_delivery" ? (
        <div className="notice warn">
          <strong>Nothing was delivered, so the score is 0.</strong>
          The model's reply and its one corrected reply left no file. No judge was asked: every statement below is answered No for that reason. Both replies and what happened to them are in the turn folder.
        </div>
      ) : null}
      <div className="score">
        <div>
          <div className="big">
            {pct(score.score)}
            <small> / 100</small>
          </div>
          <div className="tags">
            {score.judge.mock ? <span className="pill warn">mock judge</span> : <span className="pill">{score.judge.model}</span>}
            {!score.judge.mock && !score.judge.locked ? <span className="pill warn">judge not locked yet</span> : null}
            {score.provisional ? <span className="pill warn">provisional</span> : null}
            {score.final.endedBy === "last_good_after_error" ? <span className="pill warn">earlier output judged</span> : null}
            {score.final.endedBy === "no_delivery" ? <span className="pill warn">nothing delivered</span> : null}
          </div>
        </div>
        <div className="facts">
          <div>
            <span>Middle of 3 passes</span>
            <b>{pct(score.score)}</b>
          </div>
          <div>
            <span>Spread between passes</span>
            <b>{pct(score.spread)} points</b>
          </div>
          <div>
            <span>Statements that flipped</span>
            <b>
              {score.flips} of {score.statements.length}
            </b>
          </div>
          <div>
            <span>Unanswered</span>
            <b>{score.errorCount}</b>
          </div>
          <div>
            <span>Turns used</span>
            <b>
              {score.final.turnsUsed} of {score.final.turnsAllowed}
            </b>
          </div>
          <div>
            <span>Output judged</span>
            <b>turn {score.final.turn}</b>
          </div>
          <div>
            <span>Why the turns ended</span>
            <b>{ended}</b>
          </div>
          <div>
            <span>Tested model</span>
            <b>
              {score.tested.calls} calls · {count(score.tested.inputTokens)} in · {count(score.tested.outputTokens)} out · {score.tested.modelSeconds}s{score.tested.costUsd === null ? "" : ` · $${score.tested.costUsd.toFixed(4)}`}
            </b>
          </div>
          {score.media && score.media.made > 0 ? (
            <div>
              <span>Generated media</span>
              <b>
                {score.media.made} made{score.media.standIn ? " (stand-ins)" : score.media.costUsd === null ? "" : ` · $${score.media.costUsd.toFixed(4)}`}
                {score.media.unpriced && !score.media.standIn ? ` · ${score.media.unpriced} with no price reported` : ""}
              </b>
            </div>
          ) : null}
          <div>
            <span>Judge</span>
            <b>
              {score.usage.calls} calls{score.judge.mock ? "" : ` · $${score.costUsd.toFixed(4)}`}
            </b>
          </div>
        </div>
      </div>

      <h3>Passes</h3>
      <table>
        <thead>
          <tr>
            <th>Pass</th>
            <th className="num">Score</th>
            <th className="num">Yes</th>
            <th className="num">No</th>
            <th className="num">Unanswered</th>
          </tr>
        </thead>
        <tbody>
          {score.passes.map((pass) => (
            <tr key={pass.pass}>
              <td>{pass.pass}</td>
              <td className="num">{pct(pass.percent)}</td>
              <td className="num">{pass.yes}</td>
              <td className="num">{pass.no}</td>
              <td className="num">{pass.errors}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <h3>By kind of statement</h3>
      <table className="grid">
        <thead>
          <tr>
            <th>Kind</th>
            <th className="num">Statements</th>
            <th className="num">Middle pass</th>
            {score.passes.map((pass) => (
              <th className="num" key={pass.pass}>
                Pass {pass.pass}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {kindScores(score.statements).map((row) => (
            <tr key={row.kind}>
              <td>{row.kind}</td>
              <td className="num">{row.statements}</td>
              <td className="num">
                <b>{pct(row.score)}</b>
              </td>
              {row.passes.map((value, index) => (
                <td className="num" key={index}>
                  {pct(value)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="small muted" style={{ marginTop: 6 }}>
        The same answers as the score above, taken apart: Format is what the file is, Content is what it holds and does, Craft is how it looks. The task score is not changed by this table.
      </p>
      <p className="small muted" style={{ marginTop: 10 }}>
        Each pass asks every rubric statement in its own call. A pass score is Yes answers out of answered statements. The task score is the middle pass.
        {score.provisional ? " Some statements have no answer, so they were left out of their pass and the score is provisional until they are judged again." : ""}
        {score.inventoryUnavailable ? " The judge's defect list could not be made; the passes ran without it." : ""}
      </p>
      {problem ? (
        <div className="notice bad" role="alert">
          {problem}
        </div>
      ) : null}
      {run.status === "done" && (score.provisional || (score.judge.mock && !data.judgeNow.mock)) ? (
        <div className="actions">
          {score.provisional ? (
            <button type="button" disabled={busy} onClick={() => rejudge("missing")}>
              Ask again for the unanswered statements
            </button>
          ) : null}
          {score.judge.mock && !data.judgeNow.mock ? (
            <button type="button" disabled={busy} onClick={() => rejudge("replace_mock")}>
              Judge again with {data.judgeNow.model}
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

const MEDIA_WORD = { image: "Picture", video: "Video clip", speech: "Speech" } as const;

function Media({ data, task, url }: { data: Loaded; task: TaskView; url: (path: string) => string }) {
  const { items, totals } = task.media!;
  const turns = task.media!.turns ?? [];
  const asked = (request: Record<string, unknown>) => String(request.prompt ?? request.text ?? "");
  // What the model chose for each field, and "left to the generator" where it named nothing.
  const detail = (item: (typeof items)[number]) => {
    const r = item.request as { aspect?: string | null; background?: string | null; duration_sec?: number | null; resolution?: string | null; voice?: string; format?: string | null; references?: { name: string }[] };
    const parts: string[] = [];
    if (item.kind === "video") {
      parts.push(r.duration_sec ? `${r.duration_sec} seconds` : "length left to the generator", r.aspect ?? "shape left to the generator", r.resolution ?? item.settings.resolution ?? "resolution left to the generator");
      if (item.result) parts.push(`came back ${item.result.width} x ${item.result.height}, ${item.result.durationSec.toFixed(2)} seconds`);
    }
    if (item.kind === "image") parts.push(r.aspect ?? "shape left to the generator", ...(r.background ? [`${r.background} background`] : []));
    if (item.kind === "speech") parts.push(`voice ${r.voice}`, r.format ? `format ${r.format}` : "format left to the generator", `${count(item.units)} characters`);
    if (r.references?.length) parts.push(`references: ${r.references.map((one) => one.name).join(", ")}`);
    return parts.filter(Boolean).join(" · ");
  };
  const money = (value: number | null, unpriced: number) => (totals.standIn ? "nothing (stand-ins)" : value === null ? "not reported" : `${value.toFixed(4)}${unpriced ? ` · ${unpriced} with no price reported` : ""}`);
  return (
    <section className="panel">
      <h2>Generated media</h2>
      {totals.standIn ? (
        <div className="notice warn">
          <strong>These are stand-ins, not generated media.</strong> No generator was called: the platform had no OpenRouter key, or the stand-ins were asked for. Each file is a placeholder of the right kind, shape and length.
        </div>
      ) : null}
      <p className="small muted">
        Made by the platform&apos;s own generators from the tested model&apos;s prompts, and paid for by the platform, not by the tested model&apos;s key. The platform sets no limit on what a task may ask for: the number of turns is the only bound. An item whose prompt and fields stay the same is made once and used again in later turns.
      </p>
      <div className="score">
        <div className="facts">
          <div>
            <span>Pictures</span>
            <b>
{totals.pictures}</b>
          </div>
          <div>
            <span>Seconds of video</span>
            <b>
{totals.videoSeconds}</b>
          </div>
          <div>
            <span>Characters of speech</span>
            <b>
{count(totals.speechChars)}</b>
          </div>
          <div>
            <span>Cost of this task to the platform</span>
            <b>{money(totals.costUsd, totals.unpriced)}</b>
          </div>
        </div>
      </div>
      {turns.length ? (
        <table>
          <thead>
            <tr>
              <th>Turn</th>
              <th className="num">Items made</th>
              <th className="num">Used again from an earlier turn</th>
              <th className="num">Cost of the turn</th>
            </tr>
          </thead>
          <tbody>
            {turns.map((turn) => (
              <tr key={turn.turn}>
                <td>Turn {turn.turn}</td>
                <td className="num">{turn.made}</td>
                <td className="num">{turn.reused}</td>
                <td className="num">{turn.made ? money(turn.costUsd, turn.unpriced) : "nothing made"}</td>
              </tr>
            ))}
            <tr>
              <td>
                <b>Whole task</b>
              </td>
              <td className="num">
                <b>{totals.made}</b>
              </td>
              <td className="num">
                <b>{totals.reused}</b>
              </td>
              <td className="num">
                <b>{money(totals.costUsd, totals.unpriced)}</b>
              </td>
            </tr>
          </tbody>
        </table>
      ) : null}
      <table>
        <thead>
          <tr>
            <th>Item</th>
            <th>What was asked for</th>
            <th>Used</th>
            <th className="num">Made in</th>
            <th className="num">Seconds to make</th>
            <th className="num">Cost</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item) => (
            <tr key={item.key}>
              <td>
                <a href={url(`media/${item.file}`)} target="_blank" rel="noreferrer">
                  {MEDIA_WORD[item.kind]}
                </a>
                <div className="small muted">
                  {item.generator} · {count(item.bytes)} bytes
                </div>
              </td>
              <td>
                {asked(item.request)}
                <div className="evidence">{detail(item)}</div>
              </td>
              <td className="small">
                {item.uses.map((use, index) => (
                  <div key={index}>
                    Turn {use.turn}
                    {use.reused ? " (used again, not made again)" : " (made)"}: {use.where}
                  </div>
                ))}
              </td>
              <td className="num">Turn {item.madeTurn}</td>
              <td className="num">{(item.latencyMs / 1000).toFixed(1)}</td>
              <td className="num">{item.standIn ? "—" : item.costUsd === null ? "not reported" : `$${item.costUsd.toFixed(4)}${item.costSource === "computed" ? " (worked out from the price list)" : ""}`}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function Turn({ turn, url, judged, checks }: { turn: TurnView; url: (path: string) => string; judged: boolean; checks: { id: string; check: string }[] }) {
  const title = turn.turn === 1 ? "Turn 1 · does the task" : `Turn ${turn.turn} · inspects and edits`;
  return (
    <div className="turn">
      <div className="headline">
        <strong>{title}</strong>
        {turn.outcome ? <span className={`pill ${turn.outcome.final ? "done" : ""}`}>{turn.outcome.final ? "FINAL" : `${turn.calls.some((call) => call.name.startsWith("program")) ? (turn.turn === 1 ? "BUILT" : "REVISE") : "REVISE"} · ${turn.outcome.edits} ${turn.calls.some((call) => call.name.startsWith("program")) ? (turn.outcome.edits === 1 ? "program" : "programs") : turn.outcome.edits === 1 ? "edit" : "edits"}`}</span> : null}
        {judged ? <span className="pill running">this output was judged</span> : null}
      </div>
      {turn.outcome?.note ? <p className="small">{turn.outcome.note}</p> : null}

      {turn.assessment?.criteria?.length ? (
        <>
          <h3>The model&apos;s assessment of its own checks</h3>
          <table>
            <tbody>
              {turn.assessment.criteria.map((row) => (
                <tr key={row.id}>
                  <td style={{ width: 60 }}>
                    <span className={`pill ${row.met ? "yes" : "no"}`}>{row.met ? "met" : "not met"}</span>
                  </td>
                  <td>
                    {checks.find((item) => item.id === row.id)?.check ?? row.id}
                    {row.note ? <div className="evidence">{row.note}</div> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {typeof turn.assessment.turns_to_final === "number" ? <p className="small muted">It expected to need {turn.assessment.turns_to_final} more {turn.assessment.turns_to_final === 1 ? "turn" : "turns"}.</p> : null}
        </>
      ) : null}

      {turn.edits?.length ? (
        <details>
          <summary>
            {turn.edits.length} {turn.edits.length === 1 ? "edit" : "edits"} to the composition
          </summary>
          <pre>{JSON.stringify(turn.edits, null, 2)}</pre>
        </details>
      ) : null}

      {turn.built ? (
        <>
          <h3>Files built</h3>
          <div className="links">
            {turn.built.map((file) => (
              <span key={file.id}>
                <a href={url(file.folder && file.entry ? `${file.folder}/${file.entry}` : file.path)} target="_blank" rel="noreferrer">
                  Open {file.filename}
                </a>{" "}
                <span className="muted">
                  ({count(file.bytes)} bytes, sha256 {file.sha256.slice(0, 12)})
                </span>
              </span>
            ))}
            <a href={url(`turn-${turn.turn}/composition.json`)} target="_blank" rel="noreferrer">
              composition.json
            </a>
          </div>
          {turn.built.some((file) => file.notes?.length) ? (
            <div className="small">
              <strong>Build notes</strong> (what the platform did that the composition did not spell out; the model is shown them too):
              <ul>
                {turn.built.flatMap((file) => (file.notes ?? []).map((note, index) => <li key={`${file.id}-${index}`}>{file.filename}: {note}</li>))}
              </ul>
            </div>
          ) : null}
          {turn.views.map((view) => (
            <div key={view.id}>
              {view.failure ? <p className="small">The page could not be photographed: {view.failure}</p> : null}
              <div className="shots">
                {view.pictures.map((picture) => (
                  <figure key={picture.path}>
                    <a href={url(picture.path)} target="_blank" rel="noreferrer">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={url(picture.path)} alt={picture.label} loading="lazy" />
                    </a>
                    <figcaption>{picture.label.split(" — ").slice(1).join(" — ") || picture.label}</figcaption>
                  </figure>
                ))}
              </div>
              {view.html ? (
                <p className="small">
                  Console errors: {view.consoleErrors.length ? <span className="pill no">{view.consoleErrors.length}</span> : "none"} · Network requests: {view.requests.length}
                </p>
              ) : null}
              {view.text.length ? (
                <details>
                  <summary>What the model is told about {view.name} (facts and text)</summary>
                  <pre>{view.text.join("\n\n")}</pre>
                </details>
              ) : null}
              {view.consoleErrors.length || view.requests.length ? (
                <details>
                  <summary>Console and network</summary>
                  <pre>
                    {[...view.consoleErrors.map((row) => `console: ${row}`), ...view.requests.map((row) => `request: ${row.url} → ${row.outcome === "blocked" ? "blocked" : (row.status ?? "no answer")}`)].join("\n")}
                  </pre>
                </details>
              ) : null}
            </div>
          ))}
        </>
      ) : null}

      {turn.calls.length ? (
        <>
          <h3>Requests and replies</h3>
          <div className="links">
            {turn.calls.map((call) => (
              <span key={call.name}>
                {call.name}:{" "}
                {call.request ? (
                  <a href={url(call.request)} target="_blank" rel="noreferrer">
                    request
                  </a>
                ) : null}
                {call.reply ? (
                  <>
                    {" · "}
                    <a href={url(call.reply)} target="_blank" rel="noreferrer">
                      reply
                    </a>
                  </>
                ) : null}
                {call.problem ? <span className="pill warn" title={call.problem} style={{ marginLeft: 6 }}>could not be used</span> : null}
              </span>
            ))}
          </div>
          {turn.calls
            .filter((call) => call.problem)
            .map((call) => (
              <p className="small" key={call.name}>
                {call.name}: {call.problem}
              </p>
            ))}
        </>
      ) : null}
    </div>
  );
}

function Statements({ task }: { task: TaskView }) {
  const score = task.score!;
  const [show, setShow] = useState<"all" | "no" | "flipped" | "unanswered">("all");
  const rows = score.statements.filter((row) => {
    if (show === "no") return row.answers.some((answer) => answer === false);
    if (show === "flipped") return row.flipped;
    if (show === "unanswered") return row.answers.some((answer) => answer === null);
    return true;
  });
  return (
    <section className="panel">
      <h2>Rubric statements</h2>
      <p className="small muted">The rubric is read by the judge only. The tested model never sees it.</p>
      <div className="filter" role="radiogroup" aria-label="Which statements to show">
        {(
          [
            ["all", `All (${score.statements.length})`],
            ["no", "Any No"],
            ["flipped", `Flipped (${score.flips})`],
            ["unanswered", `Unanswered (${score.errorCount})`],
          ] as const
        ).map(([value, label]) => (
          <label key={value} className="check">
            <input type="radio" name={`show-${task.taskId}`} checked={show === value} onChange={() => setShow(value)} />
            <span>{label}</span>
          </label>
        ))}
      </div>
      <table>
        <thead>
          <tr>
            <th>#</th>
            <th>Statement</th>
            <th>Passes 1 · 2 · 3</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id}>
              <td className="num">{row.seat}</td>
              <td>
                {row.statement} <span className="muted small">{row.tag}</span>
                <details>
                  <summary className="small">Evidence</summary>
                  {row.answers.map((answer, index) => (
                    <p className="evidence" key={index}>
                      <b>Pass {index + 1}:</b> {answer === null ? `No answer. ${row.errors[index] ?? ""}` : `${answer ? "Yes" : "No"}. ${row.evidence[index] ?? ""}`}
                    </p>
                  ))}
                </details>
              </td>
              <td className="answers">
                {row.answers.map((answer, index) => (
                  <span key={index} className={`pill ${answer === null ? "warn" : answer ? "yes" : "no"}`}>
                    {answer === null ? "—" : answer ? "Yes" : "No"}
                  </span>
                ))}
                {row.flipped ? <div className="small muted">flipped</div> : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
