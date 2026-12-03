import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const model = "gemini-4-carbon";
const pack = "C:\\Users\\RazvanHome\\Desktop\\GDP-case-study-pack";
const tasks = [
  "19a973f9-video-combined",
  "4a2443c0-slides",
  "ee4947c6-image",
  "a47b3dc6-vector",
  "5ac1f874-threejs-website",
];
const runs = "C:\\Modality3\\runs";
fs.mkdirSync(runs, { recursive: true });

function run(task) {
  const out = path.join(runs, task);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [
      "C:\\Modality3\\loop.mjs",
      path.join(pack, task),
      out,
      model,
    ], { cwd: "C:\\Modality3", stdio: "inherit" });
    const timer = setTimeout(() => {
      child.kill();
      resolve(124);
    }, 90 * 60 * 1000);
    child.on("exit", (status) => {
      clearTimeout(timer);
      resolve(status ?? 1);
    });
  });
}

for (const task of tasks) {
  process.stdout.write(`\n=== ${task} ${model} ===\n`);
  const status = await run(task);
  process.stdout.write(`=== ${task} exit ${status} ===\n`);
  if (status === 3) process.exit(3);
}
