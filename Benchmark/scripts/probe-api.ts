/**
 * One small paid call through an adapter, to check that a real API accepts the request the
 * adapter builds and that the adapter reads the reply. It sends a short instruction, a
 * 64 px picture and a question whose answer needs the picture.
 *
 *   npx tsx scripts/probe-api.ts <api> <base url> <model id> [settings as JSON]
 *   npx tsx scripts/probe-api.ts openai-responses https://openrouter.ai/api/v1 openai/gpt-6-luna
 *
 * The key is the platform's OpenRouter key from .env.local when the base URL is
 * openrouter.ai (approved for test calls of the platform, 26 November 2026). For any
 * other host it is read from the BENCH_PROBE_KEY variable of this shell. It is held in
 * memory, never printed and never written.
 */
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { createClient, holdKey, ModelCallError, parseModelSpec, scrub, type ModelRequest } from "../src/providers";

const [, , api, baseUrl, modelId, settingsJson = "{}"] = process.argv;
if (!api || !baseUrl || !modelId) {
  console.error("Usage: npx tsx scripts/probe-api.ts <api> <base url> <model id> [settings as JSON]");
  process.exit(2);
}

function readKey(): string {
  if (new URL(baseUrl!).hostname !== "openrouter.ai") return (process.env.BENCH_PROBE_KEY ?? "").trim();
  const file = path.resolve(import.meta.dirname, "..", ".env.local");
  const env = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  return (env.match(/^\s*OPENROUTER_API_KEY\s*=\s*(.*)\s*$/m)?.[1] ?? "").trim().replace(/^(["'])(.*)\1$/, "$2");
}

const key = readKey();
if (!key) {
  console.error("No key: set OPENROUTER_API_KEY in .env.local for openrouter.ai, or BENCH_PROBE_KEY for another host.");
  process.exit(2);
}
const runId = "probe";
holdKey(runId, key);

const spec = parseModelSpec({ api, baseUrl, modelId, settings: { maxOutputTokens: 4000, timeoutMs: 120_000, retries: 1, ...(JSON.parse(settingsJson) as object) } });
const client = createClient(spec, () => key);
const picture = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 20, g: 60, b: 220 } } }).png().toBuffer();

const request: ModelRequest = {
  system: "You are checking a connection. Answer with one JSON object and nothing else.",
  turns: [
    {
      role: "user",
      parts: [
        { type: "text", text: 'Look at the picture. Reply with a JSON object: {"colour": "<the one colour that fills the picture, as an English word>", "sum": <17 plus 25>}' },
        { type: "image", mime: "image/png", data: picture.toString("base64"), label: "probe picture" },
      ],
    },
  ],
  json: true,
  label: "probe",
  meta: { runId, taskId: "probe", step: "probe", turn: 0 },
};

console.log(`Request body (pictures left out):\n${scrub(JSON.stringify(client.describe(request), null, 2))}\n`);
try {
  const reply = await client.call(request);
  console.log(scrub(JSON.stringify({ text: reply.text, stop: reply.stop, rawStop: reply.rawStop, usage: reply.usage, costUsd: reply.costUsd, latencyMs: reply.latencyMs, attempts: reply.attempts, model: reply.model, provider: reply.provider }, null, 2)));
} catch (error) {
  if (error instanceof ModelCallError) {
    console.log(scrub(JSON.stringify({ failed: error.kind, message: error.message, diagnosis: error.diagnosis ?? null }, null, 2)));
  } else {
    console.log(scrub(`Failed: ${error instanceof Error ? error.message : String(error)}`));
  }
  process.exitCode = 1;
}
