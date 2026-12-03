/**
 * The output limit is the model's own maximum, entered with the model. The app has no
 * default for a real model, and the provider's API may offer the number as a prefill.
 * The lookups run against stand-ins that answer in each API's documented shape.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { lookupMaxOutput, parseModelSpec } from "@/providers";
import { settingsSent } from "@/providers/describe";

const KEY = "sk-test-LIMITLOOKUP-0123456789abcdef";
let server: http.Server;
let origin = "";
const seen: { url: string; headers: http.IncomingHttpHeaders }[] = [];

beforeAll(async () => {
  server = http.createServer((request, response) => {
    seen.push({ url: request.url ?? "", headers: request.headers });
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    const url = request.url ?? "";
    if (url === "/or/models") {
      return send(200, { data: [{ id: "vendor/model-a", top_provider: { max_completion_tokens: 128000 } }, { id: "vendor/model-b", top_provider: { max_completion_tokens: null } }] });
    }
    if (url === "/plain/models") return send(200, { object: "list", data: [{ id: "local-model", object: "model" }] });
    if (url === "/gemini/models/gem-x") return send(200, { name: "models/gem-x", inputTokenLimit: 1000000, outputTokenLimit: 65536 });
    if (url === "/anthropic/models/claude-x") return send(200, { id: "claude-x", type: "model", max_tokens: 200000 });
    if (url === "/anthropic/models/claude-old") return send(200, { id: "claude-old", type: "model", display_name: "Old" });
    if (url === "/anthropic/models/claude-missing") return send(404, { type: "error", error: { type: "not_found_error", message: "model: claude-missing" } });
    if (url === "/echo/models") return send(401, { error: { message: `Incorrect API key provided: ${request.headers.authorization}` } });
    return send(404, { error: "no such path" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("the output limit of a run", () => {
  it("must be entered for a real model, and is not clamped or replaced", () => {
    const base = { api: "openai-compatible", baseUrl: "https://x.test/v1", modelId: "m" };
    expect(() => parseModelSpec(base)).toThrow(/maximum output tokens/);
    expect(() => parseModelSpec({ ...base, settings: { maxOutputTokens: "" } })).toThrow(/no default/);
    expect(() => parseModelSpec({ ...base, settings: { maxOutputTokens: "many" } })).toThrow(/whole number/);
    expect(() => parseModelSpec({ ...base, settings: { maxOutputTokens: 0 } })).toThrow(/whole number/);
    expect(parseModelSpec({ ...base, settings: { maxOutputTokens: "2000000" } }).settings.maxOutputTokens).toBe(2_000_000);
    expect(parseModelSpec({ ...base, settings: { maxOutputTokens: 128 } }).settings.maxOutputTokens).toBe(128);
  });

  it("needs nothing for the mock model", () => {
    expect(parseModelSpec({ api: "mock", modelId: "mock" }).settings.maxOutputTokens).toBeGreaterThan(0);
  });

  it("is saved with where it came from, and the run page says so", () => {
    const typed = parseModelSpec({ api: "anthropic", baseUrl: "https://x.test/v1", modelId: "m", settings: { maxOutputTokens: 128000 } });
    expect(typed.settings.maxOutputTokensFrom).toBeNull();
    expect(settingsSent(typed).find((row) => row.setting === "Maximum output tokens")).toMatchObject({ value: "128,000 (entered in the run form)", sent: "max_tokens" });
    const read = parseModelSpec({ api: "gemini", baseUrl: "https://x.test/v1beta", modelId: "m", settings: { maxOutputTokens: 65536, maxOutputTokensFrom: "outputTokenLimit" } });
    expect(read.settings.maxOutputTokensFrom).toBe("outputTokenLimit");
    expect(settingsSent(read).find((row) => row.setting === "Maximum output tokens")?.value).toBe("65,536 (read from the provider's API, outputTokenLimit)");
  });
});

describe("asking the provider for a model's maximum output", () => {
  it("reads OpenRouter's model list, with no key needed", async () => {
    const got = await lookupMaxOutput({ api: "openai-compatible", baseUrl: `${origin}/or`, modelId: "vendor/model-a", key: "" });
    expect(got).toMatchObject({ limit: 128000, field: "top_provider.max_completion_tokens" });
    expect(seen.at(-1)!.headers.authorization).toBeUndefined();
  });

  it("says so when the list has the model without a limit, or lacks the model", async () => {
    const without = await lookupMaxOutput({ api: "openai-compatible", baseUrl: `${origin}/or`, modelId: "vendor/model-b", key: KEY });
    expect(without.limit).toBeNull();
    expect(without.message).toMatch(/reports no maximum output/);
    expect(seen.at(-1)!.headers.authorization).toBe(`Bearer ${KEY}`);
    const plain = await lookupMaxOutput({ api: "openai-compatible", baseUrl: `${origin}/plain`, modelId: "local-model", key: "" });
    expect(plain.limit).toBeNull();
    const absent = await lookupMaxOutput({ api: "openai-compatible", baseUrl: `${origin}/or`, modelId: "vendor/unknown", key: "" });
    expect(absent.message).toMatch(/no model with exactly this id/);
  });

  it("reads Gemini's outputTokenLimit, with the key in its header", async () => {
    const got = await lookupMaxOutput({ api: "gemini", baseUrl: `${origin}/gemini`, modelId: "models/gem-x", key: KEY });
    expect(got).toMatchObject({ limit: 65536, field: "outputTokenLimit" });
    expect(seen.at(-1)!.headers["x-goog-api-key"]).toBe(KEY);
    expect(seen.at(-1)!.url).not.toContain(KEY);
  });

  it("reads Anthropic's max_tokens where the API returns it, and says so where it does not", async () => {
    const got = await lookupMaxOutput({ api: "anthropic", baseUrl: `${origin}/anthropic`, modelId: "claude-x", key: KEY, anthropicVersion: "2026-10-21" });
    expect(got).toMatchObject({ limit: 200000, field: "max_tokens" });
    expect(seen.at(-1)!.headers).toMatchObject({ "x-api-key": KEY, "anthropic-version": "2026-10-21" });
    const old = await lookupMaxOutput({ api: "anthropic", baseUrl: `${origin}/anthropic`, modelId: "claude-old", key: KEY });
    expect(old.limit).toBeNull();
    const missing = await lookupMaxOutput({ api: "anthropic", baseUrl: `${origin}/anthropic`, modelId: "claude-missing", key: KEY });
    expect(missing.message).toMatch(/does not know a model with this id/);
  });

  it("asks nothing where it cannot help", async () => {
    const before = seen.length;
    expect((await lookupMaxOutput({ api: "openai-responses", baseUrl: `${origin}/openai`, modelId: "m", key: KEY })).message).toMatch(/does not report/);
    expect((await lookupMaxOutput({ api: "anthropic", baseUrl: `${origin}/anthropic`, modelId: "claude-x", key: "" })).message).toMatch(/key first/);
    expect((await lookupMaxOutput({ api: "gemini", baseUrl: `${origin}/gemini`, modelId: " ", key: KEY })).message).toMatch(/model id first/);
    expect(seen.length).toBe(before);
  });

  it("never repeats the key, even when the API echoes it back", async () => {
    const got = await lookupMaxOutput({ api: "openai-compatible", baseUrl: `${origin}/echo`, modelId: "m", key: KEY });
    expect(got.limit).toBeNull();
    expect(got.message).toMatch(/answered 401/);
    expect(JSON.stringify(got)).not.toContain(KEY);
    const dead = await lookupMaxOutput({ api: "gemini", baseUrl: "http://127.0.0.1:9/v1beta", modelId: "m", key: KEY });
    expect(dead.message).toMatch(/could not be reached/);
    expect(JSON.stringify(dead)).not.toContain(KEY);
  });
});
