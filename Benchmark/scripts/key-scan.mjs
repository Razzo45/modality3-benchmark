// Searches the project folder for the platform's OpenRouter key and reports the files that
// hold it, never the key. .env.local is the one file allowed to hold it.
//   node scripts/key-scan.mjs
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKIP = new Set([".git", "node_modules"]);

function readKey() {
  let text;
  try {
    text = readFileSync(path.join(root, ".env.local"), "utf8");
  } catch {
    return null;
  }
  const line = text.split(/\r?\n/).find((l) => /^\s*OPENROUTER_API_KEY\s*=/.test(l));
  const value = line?.slice(line.indexOf("=") + 1).trim().replace(/^["']|["']$/g, "");
  return value ? value : null;
}

const key = readKey();
if (!key) {
  console.log("No OPENROUTER_API_KEY in .env.local, so there is nothing to search for.");
  process.exit(2);
}

const needles = [Buffer.from(key, "utf8"), Buffer.from(key, "utf16le"), Buffer.from(Buffer.from(key).toString("base64"))];
let files = 0;
let bytes = 0;
const hits = [];

function walk(dir) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const rel = path.relative(root, full);
    if (SKIP.has(rel) || rel === ".env.local") continue;
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      walk(full);
      continue;
    }
    let data;
    try {
      data = readFileSync(full);
    } catch {
      continue;
    }
    files += 1;
    bytes += data.length;
    if (needles.some((n) => data.includes(n))) hits.push(rel);
  }
}

walk(root);
console.log(`Searched ${files} files (${(bytes / 1e6).toFixed(1)} MB) outside .git, node_modules and .env.local.`);
if (hits.length === 0) {
  console.log("The key is in none of them.");
} else {
  console.log(`The key is in ${hits.length} file(s):`);
  for (const h of hits) console.log(`  ${h}`);
  process.exit(1);
}
