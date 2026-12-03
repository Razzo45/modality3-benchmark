import fs from "node:fs";
import path from "node:path";
import { DEFAULT_TURNS, rootDir } from "@/config";
import { MAX_TURNS } from "@/harness/run";
import { API_BASE_URLS, API_LABELS, AVAILABLE_APIS, DEFAULT_SETTINGS } from "@/providers";
import { setupReport } from "@/setup/check";
import { listTasks } from "@/tasks";
import { RunForm } from "./run-form";
import Link from "next/link";

export const dynamic = "force-dynamic";

function modality3Turns(): string {
  const file = path.join(rootDir(), "modality3-turn-cap.json");
  const fallback = "3";
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, `${JSON.stringify({ maxTurns: 3 }, null, 2)}\n`);
    return fallback;
  }
  try {
    const body = JSON.parse(fs.readFileSync(file, "utf8")) as { maxTurns?: unknown };
    const maxTurns = Number(body.maxTurns);
    if (Number.isInteger(maxTurns) && maxTurns >= 1) return String(maxTurns);
  } catch {
    /* the stored value is replaced below */
  }
  fs.writeFileSync(file, `${JSON.stringify({ maxTurns: 3 }, null, 2)}\n`);
  return fallback;
}

export default async function Home() {
  const setup = await setupReport();
  const missing = setup.items.filter((item) => !item.ok && item.level === "required");
  let tasks: ReturnType<typeof listTasks> = [];
  try {
    tasks = listTasks();
  } catch {
    tasks = [];
  }
  return (
    <>
      <h1>Run a model</h1>
      {missing.length ? (
        <div className="notice warn">
          <strong>The app is not fully set up, so no run can start.</strong>
          Missing: {missing.map((item) => item.name).join(", ")}. The <Link href="/setup">Setup page</Link> says what to do for each.
        </div>
      ) : null}
      <section className="panel">
        <RunForm
          apis={AVAILABLE_APIS.map((api) => ({ id: api, label: API_LABELS[api], baseUrl: API_BASE_URLS[api] }))}
          tasks={tasks}
          defaults={{ turns: DEFAULT_TURNS, maxTurns: MAX_TURNS, settings: DEFAULT_SETTINGS, modality3Turns: modality3Turns() }}
        />
      </section>
    </>
  );
}
