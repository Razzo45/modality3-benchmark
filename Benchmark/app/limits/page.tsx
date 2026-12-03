import { callsAtOnce, judgeConfig } from "@/config";
import { rateSheet, type MeasuredModel } from "@/results/limits";
import { londonTime } from "../time";

export const dynamic = "force-dynamic";

export default function LimitsPage() {
  const sheet = rateSheet();
  const judge = judgeConfig();
  return (
    <>
      <h1>Rate limits</h1>
      <p className="muted">
        Counted from the calls already saved on this machine, including test runs. Nothing is sent to a model to build this page. A provider that answers &quot;too many requests&quot; makes the next call to that host wait, and the wait grows if it happens again.
      </p>
      <section className="panel">
        <h2>Ceilings</h2>
        <table>
          <tbody>
            <tr>
              <td>Tasks at once</td>
              <td>Set on the run form, from 1 to 32. 1 runs the tasks in order.</td>
            </tr>
            <tr>
              <td>Calls at once</td>
              <td>
                {callsAtOnce()} to one host. Set BENCH_CALLS_AT_ONCE to change it, from 1 to 64.
              </td>
            </tr>
            <tr>
              <td>Judge statements at once</td>
              <td>
                {judge.concurrency}. Set BENCH_JUDGE_CONCURRENCY to change it, from 1 to 64.
              </td>
            </tr>
          </tbody>
        </table>
      </section>
      {sheet.models.length === 0 ? (
        <p className="muted">No model calls have been saved yet, so there is no measured rate to send.</p>
      ) : (
        sheet.models.map((model) => <ModelSheet key={`${model.api}-${model.modelId}`} model={model} />)
      )}
      {sheet.judge ? (
        <section className="panel">
          <h2>Judge · {sheet.judge.model}</h2>
          <p className="small muted">Totals from the saved judge passes. The per-minute figures are the busiest single pass.</p>
          <p>
            {sheet.judge.calls.toLocaleString("en-GB")} calls, {sheet.judge.inputTokens.toLocaleString("en-GB")} input tokens, {sheet.judge.outputTokens.toLocaleString("en-GB")} output tokens.
            {sheet.judge.peakCallsPerMinute !== null ? ` Busiest pass: ${sheet.judge.peakCallsPerMinute.toFixed(1)} calls and ${Math.round(sheet.judge.peakInputTokensPerMinute ?? 0).toLocaleString("en-GB")} input tokens a minute.` : ""}
          </p>
        </section>
      ) : null}
      {sheet.ask ? (
        <section className="panel">
          <h2>What to ask a model owner</h2>
          <p className="small muted">
            Scaled from the recorded calls: each task is assumed to cost the average of the tasks already run, and {sheet.ask.tasks} tasks finish in {sheet.ask.hours} hours. This is not a new measurement.
          </p>
          <table className="setup">
            <tbody>
              <tr>
                <td>Requests per minute</td>
                <td>{sheet.ask.requestsPerMinute.toLocaleString("en-GB")}</td>
              </tr>
              <tr>
                <td>Input tokens per minute</td>
                <td>{sheet.ask.inputTokensPerMinute.toLocaleString("en-GB")}</td>
              </tr>
              <tr>
                <td>Output tokens per minute, thinking included</td>
                <td>{sheet.ask.outputTokensPerMinute.toLocaleString("en-GB")}</td>
              </tr>
              <tr>
                <td>Calls at once</td>
                <td>{sheet.ask.callsAtOnce.toLocaleString("en-GB")}, the most that overlapped in the recorded calls</td>
              </tr>
              <tr>
                <td>Output tokens in one reply, thinking included</td>
                <td>{sheet.ask.maxOutputTokens.toLocaleString("en-GB")}, the largest reply already recorded</td>
              </tr>
              <tr>
                <td>Input tokens in one request</td>
                <td>{sheet.ask.maxInputTokens.toLocaleString("en-GB")}, the largest request already recorded</td>
              </tr>
            </tbody>
          </table>
          <p>
            <a href="/api/export/limits">Download JSON</a>
          </p>
        </section>
      ) : null}
    </>
  );
}

function ModelSheet({ model }: { model: MeasuredModel }) {
  return (
    <section className="panel">
      <h2>
        {model.modelId} <span className="muted small">({model.api}{model.provider ? ` · ${model.provider}` : ""})</span>
      </h2>
      <p className="small muted">
        {model.benchmarkRuns} benchmark {model.benchmarkRuns === 1 ? "run" : "runs"}, {model.testRuns} test {model.testRuns === 1 ? "run" : "runs"}, {model.tasks} {model.tasks === 1 ? "task" : "tasks"}.
        {model.busiestMinute ? ` Busiest minute started ${londonTime(model.busiestMinute)}.` : ""}
      </p>
      <table className="setup">
        <tbody>
          <tr>
            <td>Calls</td>
            <td>{model.calls.toLocaleString("en-GB")}</td>
          </tr>
          <tr>
            <td>Input tokens</td>
            <td>{model.inputTokens.toLocaleString("en-GB")}</td>
          </tr>
          <tr>
            <td>Output tokens</td>
            <td>{model.outputTokens.toLocaleString("en-GB")}</td>
          </tr>
          <tr>
            <td>Thinking tokens</td>
            <td>{model.reasoningTokens.toLocaleString("en-GB")}</td>
          </tr>
          <tr>
            <td>Cached input tokens</td>
            <td>{model.cacheShare === null ? "none recorded" : `${model.cachedTokens.toLocaleString("en-GB")} (${(model.cacheShare * 100).toFixed(1)}% of input)`}</td>
          </tr>
          <tr>
            <td>Too many requests</td>
            <td>{model.rateLimitReplies.toLocaleString("en-GB")}</td>
          </tr>
          <tr>
            <td>Peak calls in one minute</td>
            <td>{model.peakCallsPerMinute.toLocaleString("en-GB")}</td>
          </tr>
          <tr>
            <td>Peak input tokens in one minute</td>
            <td>{model.peakInputTokensPerMinute.toLocaleString("en-GB")}</td>
          </tr>
          <tr>
            <td>Peak output tokens in one minute</td>
            <td>{model.peakOutputTokensPerMinute.toLocaleString("en-GB")}</td>
          </tr>
          <tr>
            <td>Calls overlapping</td>
            <td>{model.peakInFlight.toLocaleString("en-GB")}</td>
          </tr>
          <tr>
            <td>Largest reply</td>
            <td>{model.maxOutputTokens.toLocaleString("en-GB")} tokens, thinking included</td>
          </tr>
          <tr>
            <td>Longest call</td>
            <td>{(model.maxLatencyMs / 1000).toFixed(1)}s</td>
          </tr>
        </tbody>
      </table>
    </section>
  );
}
