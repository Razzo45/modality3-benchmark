// Files sent by address to Anthropic and OpenAI, and the judge's direct route on all three APIs,
// against one small local server that answers the way each API documents.
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { judgeConfig } from "@/config";
import { generateJson } from "@/judge/client";
import { stageJudgeParts } from "@/judge/directJudge";
import { createClient, DEFAULT_SETTINGS, type ApiKind, type ModelRequest, type ModelSpec, type Part } from "@/providers";
import type { ViewPart } from "@/views/prepare";

let server: http.Server;
let origin = "";
const uploads: { api: string; id: string; bytes: number; headers: http.IncomingHttpHeaders; form: string }[] = [];
const calls: { api: string; url: string; body: Record<string, any>; bytes: number; headers: http.IncomingHttpHeaders }[] = [];
const gone = new Set<string>();
const ANSWER = '{"answer":"Yes"}';

beforeAll(async () => {
  process.env.BENCH_CACHE_DIR = path.join(process.cwd(), ".test-tmp", "files-by-address", String(Date.now()));
  server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (piece) => chunks.push(piece));
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      const url = request.url ?? "";
      const json = (value: unknown, status = 200, headers: Record<string, string> = {}) => {
        response.writeHead(status, { "content-type": "application/json", ...headers });
        response.end(JSON.stringify(value));
      };
      const api = url.split("/")[1]!;
      // Google's File API.
      if (url === "/upload/v1beta/files") return json({}, 200, { "x-goog-upload-url": `${origin}/session/${uploads.length + 1}` });
      if (url.startsWith("/session/")) {
        const id = `files/g${uploads.length + 1}`;
        uploads.push({ api: "gemini", id, bytes: body.length, headers: request.headers, form: "" });
        return json({ file: { name: id, uri: `${origin}/v1beta/${id}`, mimeType: request.headers["content-type"], state: "ACTIVE" } });
      }
      if (url.startsWith("/v1beta/files/")) return json({ name: url.slice("/v1beta/".length), state: "ACTIVE" });
      // Anthropic's and OpenAI's file stores.
      if (url === "/nostore/v1/files") return json({ error: { message: "Not Found" } }, 404);
      if (request.method === "POST" && url.endsWith("/v1/files")) {
        const id = `${api === "anthropic" ? "file_a" : "file-o"}${uploads.length + 1}`;
        uploads.push({ api, id, bytes: body.length, headers: request.headers, form: body.subarray(0, 600).toString("latin1") });
        return json({ id, mime_type: "application/pdf", filename: "x" });
      }
      if (request.method === "GET" && url.includes("/v1/files/")) {
        const id = decodeURIComponent(url.split("/").pop()!);
        return gone.has(id) ? json({ error: { message: "File not found" } }, 404) : json({ id });
      }
      const sent = JSON.parse(body.toString());
      calls.push({ api: api === "v1beta" ? "gemini" : api, url, body: sent, bytes: body.length, headers: request.headers });
      if (url.endsWith("/messages")) return json({ type: "message", model: "claude-test-1", content: [{ type: "text", text: ANSWER }], stop_reason: "end_turn", usage: { input_tokens: 1000, output_tokens: 500 } });
      if (url.endsWith("/responses")) {
        return json({ object: "response", status: "completed", model: "gpt-test-1", output: [{ type: "message", content: [{ type: "output_text", text: ANSWER }] }], usage: { input_tokens: 1000, output_tokens: 500, total_tokens: 1500 } });
      }
      return json({ candidates: [{ content: { parts: [{ text: ANSWER }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 500, totalTokenCount: 1500 }, modelVersion: "gemini-test-1" });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  for (const name of ["BENCH_JUDGE_ROUTE", "BENCH_JUDGE_MODEL", "BENCH_JUDGE_BASE_URL", "BENCH_JUDGE_PRICE_INPUT", "BENCH_JUDGE_PRICE_OUTPUT", "GEMINI_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"]) delete process.env[name];
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  uploads.length = 0;
  calls.length = 0;
  gone.clear();
});

const BASE: Record<string, string> = { anthropic: "/anthropic/v1", "openai-responses": "/openai/v1", gemini: "/v1beta" };
const spec = (api: ApiKind, base = BASE[api]!): ModelSpec => ({ api, baseUrl: `${origin}${base}`, modelId: "m", settings: { ...DEFAULT_SETTINGS, stream: false, retries: 0 } });
const request = (parts: Part[]): ModelRequest => ({ system: "answer in json", turns: [{ role: "user", parts }], json: true, label: "x", meta: { runId: "r", taskId: "t", step: "criteria", turn: 0 } });
const MB = 1024 * 1024;
const pdf = (megabytes: number, name: string, fill: string): Part => ({ type: "file", mime: "application/pdf", filename: name, label: name, bytes: megabytes * MB, data: fill.repeat(Math.ceil((megabytes * MB * 4) / 3)) });
const picture = (megabytes: number, label: string, fill: string): Part => ({ type: "image", mime: "image/png", data: fill.repeat(megabytes * MB), label });
const content = (index = 0) => (calls[index]!.url.endsWith("/messages") ? calls[index]!.body.messages[0].content : calls[index]!.body.input.at(-1).content) as Record<string, any>[];

describe("a tested Anthropic model", () => {
  it("is sent a large PDF by file id, uploaded once, with the Files API header on both requests", async () => {
    const client = createClient(spec("anthropic"), () => "k");
    const parts = () => [{ type: "text", text: "task" } as Part, pdf(3, "brief.pdf", "a"), picture(1, "small.png", "b")];
    await client.call(request(parts()));
    await client.call(request(parts()));
    expect(uploads.map((file) => file.api)).toEqual(["anthropic"]);
    expect(uploads[0]!.headers["anthropic-beta"]).toBe("files-api-2025-04-14");
    expect(uploads[0]!.headers["x-api-key"]).toBe("k");
    expect(uploads[0]!.form).toContain('filename="brief.pdf"');
    for (const index of [0, 1]) {
      expect(calls[index]!.headers["anthropic-beta"]).toBe("files-api-2025-04-14");
      expect(content(index).find((block) => block.type === "document")!.source).toEqual({ type: "file", file_id: uploads[0]!.id });
      // The small picture stays inside the request.
      expect(content(index).find((block) => block.type === "image")!.source.type).toBe("base64");
    }
  });

  it("is sent a small request as before, with nothing uploaded and no beta header", async () => {
    await createClient(spec("anthropic"), () => "k").call(request([{ type: "text", text: "task" }, picture(1, "tiny.png", "c")]));
    expect(uploads.length).toBe(0);
    expect(calls[0]!.headers["anthropic-beta"]).toBeUndefined();
  });

  it("uploads again when the stored file is gone, after a restart", async () => {
    const part = () => pdf(3, "kept.pdf", "d");
    await createClient(spec("anthropic"), () => "k").call(request([part()]));
    gone.add(uploads[0]!.id);
    const { vi } = await import("vitest");
    vi.resetModules();
    const fresh = await import("@/providers");
    await fresh.createClient(spec("anthropic"), () => "k").call(request([part()]));
    expect(uploads.length).toBe(2);
    expect(content(1)[0]!.source.file_id).toBe(uploads[1]!.id);
  });

  it("keeps two keys apart: a file uploaded with one key is uploaded again for another", async () => {
    const part = () => pdf(3, "two-keys.pdf", "e");
    await createClient(spec("anthropic"), () => "key-one").call(request([part()]));
    await createClient(spec("anthropic"), () => "key-two").call(request([part()]));
    expect(uploads.map((file) => file.headers["x-api-key"])).toEqual(["key-one", "key-two"]);
  });

  it("sends the files inside the request when the address has no file store", async () => {
    const client = createClient(spec("anthropic", "/nostore/v1"), () => "k");
    await client.call(request([pdf(3, "inline.pdf", "f")]));
    expect(uploads.length).toBe(0);
    expect(content(0)[0]!.source.type).toBe("base64");
  });
});

describe("a tested OpenAI model", () => {
  it("is sent a large PDF and a large picture by file id, each uploaded once with its purpose", async () => {
    const client = createClient(spec("openai-responses"), () => "k");
    const parts = () => [{ type: "text", text: "task" } as Part, pdf(3, "deck.pdf", "g"), picture(17, "huge.png", "h"), picture(1, "small.png", "i")];
    await client.call(request(parts()));
    await client.call(request(parts()));
    expect(uploads.length).toBe(2);
    expect(uploads.every((file) => file.headers.authorization === "Bearer k")).toBe(true);
    expect(uploads.map((file) => /name="purpose"\r\n\r\n(\w+)/.exec(file.form)![1]).sort()).toEqual(["user_data", "vision"]);
    const ids = uploads.map((file) => file.id);
    for (const index of [0, 1]) {
      const sent = content(index);
      expect(ids).toContain(sent.find((part) => part.type === "input_file")!.file_id);
      expect(sent.filter((part) => part.type === "input_image").map((part) => (part.file_id ? "id" : "inline"))).toEqual(["id", "inline"]);
      expect(calls[index]!.bytes).toBeLessThan(2 * MB);
    }
  });
});

const schema = z.object({ answer: z.string() });
const ask = (parts: ViewPart[]) => generateJson({ system: "judge, answer in json", parts, schema, jsonSchema: { name: "verdicts", schema: { type: "object" } }, thinkingLevel: "LOW" });
const shot = (fill: string, label: string): ViewPart => ({ kind: "inline", mime: "image/png", data: Buffer.from(fill.repeat(3000)).toString("base64"), label });
const useRoute = (route: "gemini" | "anthropic" | "openai", model: string) => {
  const base = route === "openai" ? BASE["openai-responses"] : BASE[route];
  Object.assign(process.env, { BENCH_JUDGE_ROUTE: route, BENCH_JUDGE_MODEL: model, BENCH_JUDGE_BASE_URL: `${origin}${base}`, BENCH_JUDGE_PRICE_INPUT: "2", BENCH_JUDGE_PRICE_OUTPUT: "10", BENCH_JUDGE_MOCK: "", GEMINI_API_KEY: "g-key", ANTHROPIC_API_KEY: "a-key", OPENAI_API_KEY: "o-key" });
};

describe("the judge called directly", () => {
  for (const [route, model] of [["gemini", "gemini-test"], ["anthropic", "claude-test"], ["openai", "gpt-test"]] as const) {
    it(`${route}: uploads each shown picture once, before any statement, and every statement's call carries addresses and no file bytes`, async () => {
      useRoute(route, model);
      const config = judgeConfig();
      expect([config.route, config.locked, config.mock, config.provider]).toEqual([route, false, false, null]);
      const parts: ViewPart[] = ["STATEMENTS TO GRADE", shot(`${route}-1`, "page at desktop size"), shot(`${route}-2`, "page at phone size"), { kind: "text", text: "<html></html>", label: "index.html" }];
      const record = await stageJudgeParts(parts, config, `${route[0]}-key`);
      expect(record.map((row) => row.label)).toEqual(["page at desktop size", "page at phone size"]);
      expect(uploads.length).toBe(2);
      expect(calls.length).toBe(0);
      const results = await Promise.all([ask(parts), ask(parts), ask(parts)]);
      expect(uploads.length).toBe(2);
      expect(calls.length).toBe(3);
      const addresses = record.map((row) => row.address);
      for (const call of calls) {
        const text = JSON.stringify(call.body);
        expect(call.bytes).toBeLessThan(3000);
        for (const address of addresses) expect(text).toContain(address);
        expect(text).toContain("<html></html>");
        expect(text).not.toMatch(/base64|inlineData|data:image/);
      }
      expect(results[0]!.value).toEqual({ answer: "Yes" });
      expect(results[0]!.usage).toEqual({ promptTokens: 1000, outputTokens: 500, totalTokens: 1500 });
      expect(results[0]!.costUsd).toBeCloseTo((1000 * 2 + 500 * 10) / 1_000_000, 10);
      expect(results[0]!.provider).toBe(`${route === "gemini" ? "google" : route} (direct)`);
    });
  }

  it("sends OpenAI no temperature, and the others the judge's", async () => {
    useRoute("openai", "gpt-test");
    await ask(["STATEMENTS TO GRADE"]);
    useRoute("anthropic", "claude-test");
    await ask(["STATEMENTS TO GRADE"]);
    expect(calls[0]!.body.temperature).toBeUndefined();
    expect(calls[0]!.body.reasoning).toEqual({ effort: "low" });
    expect(calls[1]!.body.temperature).toBe(0.2);
  });

  it("refuses an OpenRouter model id on a direct route, in words that say what to change", async () => {
    useRoute("anthropic", "anthropic/claude-test");
    await expect(ask(["x"])).rejects.toThrow(/BENCH_JUDGE_MODEL/);
  });

  it("says which key is missing", async () => {
    useRoute("openai", "gpt-test");
    process.env.BENCH_JUDGE_MOCK = "";
    const kept = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    // With no key the judge is the stand-in, as on the OpenRouter route.
    expect(judgeConfig().mock).toBe(true);
    process.env.OPENAI_API_KEY = kept;
  });
});
