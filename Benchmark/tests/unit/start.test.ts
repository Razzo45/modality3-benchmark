import { describe, expect, it } from "vitest";
import { DEFAULT_TURNS } from "@/config";
import { MAX_TURNS, startRun, tasksAtOnceFrom } from "@/harness/run";
import { createClient, DEFAULT_SETTINGS } from "@/providers";
import { refuseForeign } from "@/server/http";

const model = { api: "mock" as const, baseUrl: "", modelId: "mock", settings: DEFAULT_SETTINGS };

describe("unit", () => {
  it("keeps the composition turn count between 1 and 10, starting at 3", () => {
    expect(DEFAULT_TURNS).toBe(3);
    expect(MAX_TURNS).toBe(10);
    expect(() => startRun({ model, key: "", turns: 0, taskIds: ["5ac1f874-threejs-website"] })).toThrow(/1 to 10/);
    expect(() => startRun({ model, key: "", turns: 11, taskIds: ["5ac1f874-threejs-website"] })).toThrow(/1 to 10/);
    expect(() => startRun({ model, key: "", turns: 3, taskIds: [] })).toThrow(/at least one task/);
    expect(() => tasksAtOnceFrom(0)).toThrow(/1 to 32/);
  });

  it("refuses a real model with no key and a request from another host", async () => {
    expect(() =>
      startRun({ model: { ...model, api: "gemini", baseUrl: "https://generativelanguage.googleapis.com" }, key: "", turns: 3, taskIds: ["5ac1f874-threejs-website"] }),
    ).toThrow(/API key/);
    const foreign = new Request("http://example.test/api/runs", { method: "POST", headers: { host: "example.test", "content-type": "application/json" }, body: "{}" });
    const refused = refuseForeign(foreign);
    expect(refused?.status).toBe(403);
  });

  it("answers a criteria step from the local stand-in, not a model run", async () => {
    const client = createClient(model, () => "");
    const reply = await client.call({
      system: "checks",
      turns: [{ role: "user", parts: [{ type: "text", text: "the task" }] }],
      json: true,
      label: "criteria",
      meta: { runId: "unit", taskId: "unit", step: "criteria", turn: 0 },
    });
    expect(reply.provider).toBe("mock");
    expect(reply.costUsd).toBe(0);
    expect(JSON.parse(reply.text).criteria.length).toBeGreaterThan(0);
  });
});
