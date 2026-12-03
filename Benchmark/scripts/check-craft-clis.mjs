/**
 * Runs each Craft CLI and keeps the text it prints.
 * The executables are not in git. The app's setup check calls this, and an
 * operator can run it directly: node scripts/check-craft-clis.mjs
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** The CLIs the Modality 3 sandbox actually calls. */
export const CRAFT_CLIS = [
  { id: "photocraft", name: "PhotoCraft", bin: "C:\\Modality3\\engines\\photocraft\\photocraft-cli.exe" },
  { id: "vectorcraft", name: "VectorCraft", bin: "C:\\Modality3\\engines\\vectorcraft\\vectorcraft-0.25.1-windows-x64-portable\\vectorcraft-cli.exe" },
  { id: "filmcraft", name: "FilmCraft", bin: "C:\\Modality3\\engines\\filmcraft\\filmcraft-0.21.0-windows-x64-portable\\filmcraft-cli.exe" },
  { id: "anicraft", name: "AniCraft", bin: "C:\\Modality3\\engines\\anicraft\\anicraft-cli.exe" },
  { id: "deckcraft", name: "DeckCraft", bin: "C:\\Modality3\\engines\\deckcraft\\deckcraft-0.20.0-windows-x64-portable\\deckcraft-cli.exe" },
  { id: "wordcraft", name: "WordCraft", bin: "C:\\Modality3\\engines\\wordcraft\\wordcraft-0.19.1-windows-x64-portable\\wordcraft-cli.exe" },
  { id: "gridcraft", name: "GridCraft", bin: "C:\\Modality3\\engines\\gridcraft\\gridcraft-0.20.0-windows-x64-portable\\gridcraft-cli.exe" },
  { id: "pdfcraft", name: "PdfCraft", bin: "C:\\Modality3\\engines\\pdfcraft\\pdfcraft-0.23.2-windows-x64-portable\\pdfcraft-cli.exe" },
];

function printed(text) {
  return String(text ?? "")
    .replace(/^\uFEFF/, "")
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" | ");
}

/** One real run of `--version` per CLI. `response` is the text that process printed. */
export function checkCraftClis() {
  return CRAFT_CLIS.map((cli) => {
    if (!fs.existsSync(cli.bin)) {
      return {
        ...cli,
        ok: false,
        response: `Not found at ${cli.bin}.`,
        fix: `Install the ${cli.name} CLI at that path. The executable is not kept in git.`,
      };
    }
    const ran = spawnSync(cli.bin, ["--version"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
    });
    if (ran.error) {
      const message = ran.error instanceof Error ? ran.error.message : String(ran.error);
      return { ...cli, ok: false, response: message.split("\n")[0].trim(), fix: `Run "${cli.bin}" --version.` };
    }
    const response = printed(ran.stdout);
    if (ran.status !== 0 || !response) {
      const err = printed(ran.stderr);
      return {
        ...cli,
        ok: false,
        response: err || `Exited ${ran.status ?? "with no status"} and printed nothing.`,
        fix: `Run "${cli.bin}" --version. A working copy prints its version.`,
      };
    }
    return { ...cli, ok: true, response, fix: null };
  });
}

function ranDirectly() {
  const entry = process.argv[1];
  if (!entry) return false;
  return pathToFileURL(path.resolve(entry)).href === import.meta.url;
}

if (ranDirectly()) {
  const results = checkCraftClis();
  for (const item of results) console.log(`${item.ok ? "ok" : "FAIL"}\t${item.name}\t${item.response}`);
  if (results.some((item) => !item.ok)) process.exitCode = 1;
}
