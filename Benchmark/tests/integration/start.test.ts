import { beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { POST } from "../../app/api/runs/route";
import { GET as modalityTurns } from "../../app/api/modality3-turns/route";
import { DEFAULT_SETTINGS } from "@/providers";

const runs = path.join(process.cwd(), ".test-tmp", "platform-integration");

beforeAll(() => {
  process.env.BENCH_RUNS_DIR = runs;
  process.env.BENCH_CACHE_DIR = path.join(runs, "cache");
  process.env.BENCH_JUDGE_MOCK = "1";
  fs.rmSync(runs, { recursive: true, force: true });
});

function post(body: unknown, host = "127.0.0.1:3010"): Request {
  return new Request(`http://${host}/api/runs`, {
    method: "POST",
    headers: { host, origin: `http://${host}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("integration", () => {
  it("refuses Start from another website", async () => {
    const response = await POST(post({ model: { api: "mock", modelId: "mock" }, turns: 3, taskIds: ["5ac1f874-threejs-website"] }, "example.test"));
    expect(response.status).toBe(403);
  });

  it("refuses Start when the model id is missing", async () => {
    const response = await POST(post({ model: { api: "mock", baseUrl: "", modelId: "", settings: DEFAULT_SETTINGS }, key: "", turns: 3, taskIds: ["5ac1f874-threejs-website"] }));
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error?: string };
    expect(body.error).toMatch(/model id/);
  });

  it("reads the Modality 3 turn cap the panel saved", async () => {
    const response = await modalityTurns();
    const body = (await response.json()) as { maxTurns?: number };
    expect(response.status).toBe(200);
    expect(Number.isInteger(body.maxTurns) && (body.maxTurns ?? 0) >= 1).toBe(true);
  });
});
