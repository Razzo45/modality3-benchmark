/**
 * Where an npm package's files are on disk.
 *
 * Found by walking up from the project folder, not with require.resolve: inside the
 * running app the bundler rewrites require.resolve to a made-up address, and a program
 * that needs real files (LibreOffice's WebAssembly, pdf.js's fonts) then finds nothing.
 */
import fs from "node:fs";
import path from "node:path";
import { rootDir } from "@/config";

export function packageDir(name: string): string {
  let dir = rootDir();
  for (;;) {
    const candidate = path.join(dir, "node_modules", ...name.split("/"));
    if (fs.existsSync(path.join(candidate, "package.json"))) return candidate;
    const up = path.dirname(dir);
    if (up === dir) throw new Error(`The ${name} package is not installed. Run "npm install" in the project folder.`);
    dir = up;
  }
}

export function packageVersion(name: string): string {
  try {
    return (JSON.parse(fs.readFileSync(path.join(packageDir(name), "package.json"), "utf8")) as { version?: string }).version ?? "?";
  } catch {
    return "?";
  }
}
