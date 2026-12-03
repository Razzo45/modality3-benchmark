import Link from "next/link";
import { listRuns } from "@/harness/read";
import { londonTime } from "../time";

export const dynamic = "force-dynamic";

export default function RunsPage() {
  const runs = listRuns();
  return (
    <>
      <h1>Runs</h1>
      {runs.length === 0 ? (
        <p className="muted">No runs yet.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Started</th>
              <th>Model</th>
              <th>Turns</th>
              <th>Status</th>
              <th className="num">Score</th>
              <th>Judge</th>
            </tr>
          </thead>
          <tbody>
            {runs.map((run) => {
              const task = run.tasks[0];
              return (
                <tr key={run.id}>
                  <td>
                    <Link href={`/runs/${run.id}`}>{londonTime(run.createdAt)}</Link>
                  </td>
                  <td>
                    {run.model} <span className="muted small">({run.api})</span> {run.test ? <span className="pill warn">test run</span> : null}
                  </td>
                  <td>{run.turns}</td>
                  <td>
                    <span className={`pill ${run.status}`}>{run.status}</span> <span className="muted small">{run.status === "running" ? task?.step : ""}</span>
                  </td>
                  <td className="num">
                    {task?.score === null || task?.score === undefined ? "—" : task.score.toFixed(1)}
                    {task?.provisional ? <span className="muted small"> provisional</span> : null}
                  </td>
                  <td>
                    {run.judge.mock ? (
                      <span className="pill warn">mock judge</span>
                    ) : (
                      <span className="small">
                        {run.judge.model}
                        {run.judge.locked ? "" : " (unlocked)"}
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </>
  );
}
