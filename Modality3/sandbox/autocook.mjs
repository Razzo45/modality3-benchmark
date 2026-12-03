import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const tsx = "C:\\Users\\RazvanHome\\Documents\\AgenticVideo-autocook\\node_modules\\tsx\\dist\\cli.mjs";
const host = "C:\\Modality3\\sandbox\\autocook-host.ts";

function geminiKey() {
  const current = process.env.GEMINI_API_KEY;
  if (current && current !== "replace-me") return current;
  const file = "C:\\Users\\RazvanHome\\AppData\\Local\\Cursor\\AgentStores\\cursor_agent_stores\\bc-f31e0f1e-28a7-4a87-95c8-4333d79ed366\\files\\uploads\\gemini key.txt";
  if (!fs.existsSync(file)) return "";
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/).map((row) => row.trim()).filter(Boolean);
  const line = lines[0] || "";
  const value = line.includes("=") ? line.split("=").slice(1).join("=") : line;
  return value.trim().replace(/^["']|["']$/g, "");
}

function hostEnv() {
  const env = {};
  for (const name of ["PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "SYSTEMDRIVE", "PROGRAMFILES"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  const key = geminiKey();
  if (key) env.GEMINI_API_KEY = key;
  return env;
}

export function runAutocook(request) {
  const dir = path.join(request.scratch, "host");
  fs.mkdirSync(dir, { recursive: true });
  const input = path.join(dir, `${Date.now()}-${request.op}.json`);
  const output = path.join(dir, `${Date.now()}-${request.op}.out.json`);
  fs.writeFileSync(input, JSON.stringify(request));
  const ran = spawnSync(process.execPath, [tsx, host, input, output], {
    cwd: "C:\\Modality3\\autocook-main",
    env: hostEnv(),
    encoding: "utf8",
    windowsHide: true,
    timeout: 180000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (!fs.existsSync(output)) {
    const detail = `${ran.stderr || ""} ${ran.stdout || ""}`.replace(/\s+/g, " ").trim().slice(0, 400);
    return { ok: false, error: detail || "Autocook did not return a result." };
  }
  return JSON.parse(fs.readFileSync(output, "utf8"));
}
