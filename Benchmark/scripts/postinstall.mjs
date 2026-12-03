/**
 * Runs at the end of `npm install`, and as `npm run setup`.
 *
 * Downloads the browser this app uses (the Chrome for Testing build that playwright-core
 * is pinned to) into node_modules/playwright-core/.local-browsers, so nothing has to be
 * installed on the machine separately and every machine renders with the same browser.
 *
 * A failed download does not fail `npm install`: it is reported here, and again by the
 * setup check when the app starts and on its Setup page, with what to do.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "node_modules", "playwright-core", "cli.js");

if (process.env.BENCH_SKIP_BROWSER_DOWNLOAD === "1") {
  console.log("Benchmark setup: browser download skipped (BENCH_SKIP_BROWSER_DOWNLOAD=1).");
  process.exit(0);
}
if (!fs.existsSync(cli)) {
  console.log("Benchmark setup: playwright-core is not installed yet, so the browser was not downloaded. Run npm install again.");
  process.exit(0);
}

console.log("Benchmark setup: making sure the browser is downloaded (about 180 MB the first time).");
// --no-shell: the full browser only. It is the one the screenshots were checked with.
const result = spawnSync(process.execPath, [cli, "install", "--no-shell", "chromium"], {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: "0" },
});
if (result.status === 0) {
  console.log("Benchmark setup: the browser is in place.");
} else {
  console.log(
    [
      "Benchmark setup: the browser could NOT be downloaded.",
      "  The app will say so on its Setup page and will not start a run without it.",
      '  With an internet connection, run "npm run setup" in the project folder.',
    ].join("\n"),
  );
}
