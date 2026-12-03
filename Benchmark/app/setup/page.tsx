import Link from "next/link";
import { setupReport } from "@/setup/check";
import { londonTime } from "../time";

export const dynamic = "force-dynamic";

export default async function SetupPage() {
  const report = await setupReport(true);
  const missing = report.items.filter((item) => !item.ok && item.level === "required");
  return (
    <>
      <p className="small">
        <Link href="/">← All runs</Link>
      </p>
      <h1>Setup</h1>
      <p className="muted">
        Everything the app depends on, checked just now ({londonTime(report.at)}). Most programs arrive with <span className="mono">npm install</span>. The eight Craft CLIs stay on this machine, are not kept in git, and are run by this check. Reload this page to check again.
      </p>

      {report.ok ? (
        <div className="notice ok">
          <strong>Every required part is in place.</strong> Runs can start.
        </div>
      ) : (
        <div className="notice warn">
          <strong>
            {missing.length} required {missing.length === 1 ? "part is" : "parts are"} missing. No run can start until {missing.length === 1 ? "it is" : "they are"} fixed.
          </strong>
          {missing.map((item) => item.name).join(", ")}.
        </div>
      )}

      <section className="panel">
        <table className="setup">
          <thead>
            <tr>
              <th>Part</th>
              <th>State</th>
              <th>Comes from</th>
              <th>Found</th>
              <th>Used for</th>
            </tr>
          </thead>
          <tbody>
            {report.items.map((item) => (
              <tr key={item.id}>
                <td>{item.name}</td>
                <td>{item.ok ? <span className="pill done">in place</span> : item.level === "required" ? <span className="pill stopped">missing</span> : <span className="pill warn">not set</span>}</td>
                <td className="small">{item.arrives}</td>
                <td className="small">
                  {item.detail}
                  {item.fix ? (
                    <>
                      <br />
                      <strong>What to do:</strong> {item.fix}
                    </>
                  ) : null}
                </td>
                <td className="small muted">{item.neededFor}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </>
  );
}
