/**
 * The browser that opens HTML outputs and prints PDFs.
 *
 * It arrives with `npm install`: scripts/postinstall.mjs downloads the Chrome for Testing
 * build that this version of playwright-core is pinned to, into
 * node_modules/playwright-core/.local-browsers. Every machine therefore renders with the
 * same browser version, whatever Chrome or Edge it has installed.
 *
 * BENCH_BROWSER can name another Chromium-family browser by its full path. That is an
 * explicit choice: without it, a browser installed on the machine is never used, so that
 * a missing download shows up in the setup check and not as different screenshots.
 */
import fs from "node:fs";
import type { Browser } from "playwright-core";

export interface BrowserChoice {
  path: string | null;
  source: "npm install" | "BENCH_BROWSER" | null;
  /** What is missing and how to get it, when there is no browser. */
  problem: string | null;
}

/** Flags from gdp: WebGL is drawn in software, so every machine draws the same picture. */
export const BROWSER_ARGS = ["--no-sandbox", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist", "--hide-scrollbars"];

async function playwright(): Promise<typeof import("playwright-core")> {
  // Read once, when playwright-core is first loaded: "0" means inside its own package folder.
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= "0";
  return import("playwright-core");
}

export async function findBrowser(): Promise<BrowserChoice> {
  const chosen = process.env.BENCH_BROWSER?.trim();
  if (chosen) {
    if (fs.existsSync(chosen)) return { path: chosen, source: "BENCH_BROWSER", problem: null };
    return { path: null, source: null, problem: `BENCH_BROWSER names ${chosen}, and no file is there. Correct it, or remove it to use the browser that npm install downloads.` };
  }
  try {
    const { chromium } = await playwright();
    const bundled = chromium.executablePath();
    if (bundled && fs.existsSync(bundled)) return { path: bundled, source: "npm install", problem: null };
    return {
      path: null,
      source: null,
      problem: `The browser was not downloaded (expected at ${bundled || "node_modules/playwright-core/.local-browsers"}). Run "npm run setup" in the project folder with an internet connection.`,
    };
  } catch (error) {
    return { path: null, source: null, problem: `playwright-core could not be loaded (${error instanceof Error ? error.message.split("\n")[0] : String(error)}). Run "npm install" in the project folder.` };
  }
}

/** Starts the browser. Throws a plain message that names what is missing. */
export async function launchBrowser(): Promise<Browser> {
  const choice = await findBrowser();
  if (!choice.path) throw new Error(choice.problem ?? "No browser is available.");
  const { chromium } = await playwright();
  try {
    return await chromium.launch({ executablePath: choice.path, headless: true, args: BROWSER_ARGS });
  } catch (error) {
    throw new Error(`The browser at ${choice.path} could not be started: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
  }
}

/** The browser's own name and version, for the setup check and the run record. */
export async function browserVersion(): Promise<string> {
  const browser = await launchBrowser();
  try {
    return `Chrome ${browser.version()}`;
  } finally {
    await browser.close();
  }
}
