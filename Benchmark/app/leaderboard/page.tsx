import Link from "next/link";
import { currentPackVersion, packsRoot } from "@/config";
import { chartLines, leaderboard, type BoardRow } from "@/results/leaderboard";
import { listPackVersions } from "@/tasks/import";
import { londonTime } from "../time";

export const dynamic = "force-dynamic";

export default async function LeaderboardPage({ searchParams }: { searchParams: Promise<{ version?: string }> }) {
  const { version: asked } = await searchParams;
  const versions = listPackVersions(packsRoot());
  const version = asked && /^\d+(?:\.\d+)*$/.test(asked) ? asked : currentPackVersion();
  const board = leaderboard(version);
  const shown = versions.includes(version) ? versions : [...versions, version];
  return (
    <>
      <h1>Leaderboard</h1>
      <p className="muted">
        Finished runs of pack {version}. A test run is left out, and a check task never counts. The line chart is the headline score, the middle of the task scores, against the date the run started.
      </p>
      <p className="filter">
        {shown.map((item) => (
          <Link key={item} href={`/leaderboard?version=${item}`}>
            {item === version ? <strong>{item}</strong> : item}
          </Link>
        ))}
        <a href={`/api/export/leaderboard?version=${version}`}>Download JSON</a>
      </p>
      <Chart rows={board.rows} />
      <ul className="legend">
        {chartLines(board.rows).lines.map((line) => (
          <li key={line.modelId}>
            <i style={{ background: line.color }} />
            {line.modelId}
          </li>
        ))}
      </ul>
      <section className="panel">
        {board.rows.length === 0 ? (
          <p className="muted">No finished benchmark run for this pack yet.</p>
        ) : (
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Model</th>
                  <th>Settings</th>
                  <th className="num">Median</th>
                  <th className="num">Mean</th>
                  {board.tasks.map((task) => (
                    <th key={task.id} className="num" title={task.title}>
                      {task.title}
                    </th>
                  ))}
                  <th className="num">Cost</th>
                  <th className="num">Tokens</th>
                  <th className="num">Time</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {board.rows.map((row) => (
                  <tr key={row.runId}>
                    <td>
                      <Link href={`/runs/${row.runId}`}>{londonTime(row.date)}</Link>
                    </td>
                    <td>
                      {row.modelId} <span className="muted small">({row.api})</span>
                    </td>
                    <td className="small">{row.settingsLabel}</td>
                    <td className="num">{score(row.headline)}{row.provisional ? <span className="muted small"> provisional</span> : null}</td>
                    <td className="num">{score(row.mean)}</td>
                    {board.tasks.map((task) => {
                      const found = row.tasks.find((item) => item.taskId === task.id);
                      return (
                        <td key={task.id} className="num">
                          {found ? score(found.score) : "—"}
                        </td>
                      );
                    })}
                    <td className="num">{money(row.costUsd)}</td>
                    <td className="num">{row.tokens.toLocaleString("en-GB")}</td>
                    <td className="num">{seconds(row.modelSeconds)}</td>
                    <td>
                      <a href={`/api/export/run/${row.runId}`}>JSON</a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

function Chart({ rows }: { rows: BoardRow[] }) {
  const chart = chartLines(rows);
  if (!chart.lines.length) return null;
  return (
    <svg className="chart" viewBox="0 0 760 260" role="img" aria-label="Headline score by run date">
      {chart.yTicks.map((tick) => (
        <g key={tick.label}>
          <line x1={44} x2={744} y1={tick.y} y2={tick.y} stroke="#e3e3de" />
          <text x={40} y={tick.y + 4} textAnchor="end" fontSize="11" fill="#666b76">
            {tick.label}
          </text>
        </g>
      ))}
      {chart.lines.map((line) => (
        <g key={line.modelId}>
          <polyline fill="none" stroke={line.color} strokeWidth="2" points={line.points.map((point) => `${point.x},${point.y}`).join(" ")} />
          {line.points.map((point) => (
            <circle key={`${line.modelId}-${point.date}`} cx={point.x} cy={point.y} r="4" fill={line.color}>
              <title>{`${line.modelId}: ${point.score.toFixed(1)}`}</title>
            </circle>
          ))}
        </g>
      ))}
      {chart.xTicks.map((tick) => (
        <text key={tick.label} x={tick.x} y={252} textAnchor="middle" fontSize="11" fill="#666b76">
          {tick.label}
        </text>
      ))}
    </svg>
  );
}

function score(value: number | null): string {
  return value === null ? "—" : value.toFixed(1);
}

function money(value: number | null): string {
  if (value === null) return "—";
  return `$${value.toFixed(value !== 0 && Math.abs(value) < 0.01 ? 6 : 2)}`;
}

function seconds(value: number): string {
  if (value < 60) return `${value.toFixed(1)}s`;
  const minutes = Math.floor(value / 60);
  return `${minutes}m ${Math.round(value % 60)}s`;
}
