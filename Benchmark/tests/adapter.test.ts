// The OpenAI-compatible adapter against a small local server that speaks the same wire format.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createClient, DEFAULT_SETTINGS, dropKey, heldKey, holdKey, ModelCallError, parseModelSpec, scrub, type ModelRequest, type ModelSpec } from "@/providers";

const KEY = "sk-test-0123456789abcdefSECRETKEY";
const RUN = "20260101-000000-test";

type Seen = { auth: string; body: Record<string, unknown> };
const seen: Seen[] = [];
let script: ((seen: Seen, response: http.ServerResponse, count: number) => void) | null = null;
let server: http.Server;
let baseUrl = "";

function sse(response: http.ServerResponse, chunks: unknown[]): void {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
  response.end("data: [DONE]\n\n");
}

beforeAll(async () => {
  server = http.createServer((request, response) => {
    let raw = "";
    request.on("data", (piece) => (raw += piece));
    request.on("end", () => {
      const item: Seen = { auth: String(request.headers.authorization ?? ""), body: JSON.parse(raw) as Record<string, unknown> };
      seen.push(item);
      script!(item, response, seen.length);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  dropKey(RUN);
});

beforeEach(() => {
  seen.length = 0;
  holdKey(RUN, KEY);
});

const spec = (settings: Partial<ModelSpec["settings"]> = {}): ModelSpec => ({ api: "openai-compatible", baseUrl, modelId: "vendor/model-x", settings: { ...DEFAULT_SETTINGS, retries: 2, ...settings } });
const request = (): ModelRequest => ({
  system: "Reply with JSON.",
  turns: [{ role: "user", parts: [{ type: "text", text: "Hello" }, { type: "image", mime: "image/png", data: "QUJDRA==", label: "ATTACHED FILE: a.png" }] }],
  json: true,
  label: "test",
  meta: { runId: RUN, taskId: "t", step: "plan", turn: 1 },
});
const client = (settings: Partial<ModelSpec["settings"]> = {}) => createClient(spec(settings), () => heldKey(RUN));

describe("OpenAI-compatible adapter", () => {
  it("streams a reply and reads the text, the stop reason, the tokens and the cost", async () => {
    script = (_, response) =>
      sse(response, [
        { model: "vendor/model-x-0001", provider: "SomeHost", choices: [{ delta: { content: '{"a":' } }] },
        { choices: [{ delta: { content: "1}" } }] },
        { choices: [{ delta: {}, finish_reason: "stop" }] },
        { choices: [], usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150, cost: 0.0042, completion_tokens_details: { reasoning_tokens: 12 }, prompt_tokens_details: { cached_tokens: 100 } } },
      ]);
    const reply = await client({ temperature: 0.3, reasoningEffort: "high", extraBody: { top_p: 0.9 } }).call(request());
    expect(reply.text).toBe('{"a":1}');
    expect(reply.stop).toBe("stop");
    expect(reply.usage).toEqual({ inputTokens: 120, outputTokens: 30, reasoningTokens: 12, cachedTokens: 100, totalTokens: 150 });
    expect(reply.costUsd).toBe(0.0042);
    expect(reply.model).toBe("vendor/model-x-0001");
    expect(reply.provider).toBe("SomeHost");
    expect(reply.attempts).toBe(1);

    const sent = seen[0]!;
    expect(sent.auth).toBe(`Bearer ${KEY}`);
    expect(sent.body).toMatchObject({ model: "vendor/model-x", stream: true, max_tokens: 64000, temperature: 0.3, reasoning_effort: "high", top_p: 0.9, response_format: { type: "json_object" } });
    const messages = sent.body.messages as { role: string; content: unknown }[];
    expect(messages[0]).toEqual({ role: "system", content: "Reply with JSON." });
    expect(messages[1]!.content).toEqual([
      { type: "text", text: "Hello" },
      { type: "image_url", image_url: { url: "data:image/png;base64,QUJDRA==" } },
    ]);
  });

  it("reports a reply cut off at the output limit as such", async () => {
    script = (_, response) => sse(response, [{ choices: [{ delta: { content: '{"a":"unfinished' }, finish_reason: "length" }] }]);
    const reply = await client().call(request());
    expect(reply.stop).toBe("length");
    expect(reply.text).toBe('{"a":"unfinished');
  });

  it("reads a reply that is not streamed, and honours the other output-limit field", async () => {
    script = (_, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ choices: [{ message: { content: "{}" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    };
    const reply = await client({ stream: false, maxTokensField: "max_completion_tokens", jsonMode: false, sendImages: false }).call(request());
    expect(reply.text).toBe("{}");
    expect(reply.costUsd).toBeNull();
    const body = seen[0]!.body;
    expect(body.stream).toBe(false);
    expect(body.max_completion_tokens).toBe(64000);
    expect(body.max_tokens).toBeUndefined();
    expect(body.response_format).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("QUJDRA==");
    expect(JSON.stringify(body)).toContain("picture not sent to this model");
  });

  it("waits and tries again after a rate limit, then succeeds", async () => {
    script = (_, response, count) => {
      if (count === 1) {
        response.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
        response.end(JSON.stringify({ error: { message: "Too many requests" } }));
      } else sse(response, [{ choices: [{ delta: { content: "{}" }, finish_reason: "stop" }] }]);
    };
    const reply = await client().call(request());
    expect(reply.attempts).toBe(2);
    expect(seen).toHaveLength(2);
  });

  it("gives up on a server error after the retries, and says how many attempts it made", async () => {
    script = (_, response) => {
      response.writeHead(503, { "retry-after": "0" });
      response.end("upstream down");
    };
    const error = await client().call(request()).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(ModelCallError);
    expect((error as ModelCallError).kind).toBe("transport");
    expect((error as ModelCallError).attempts).toBe(3);
    expect(seen).toHaveLength(3);
  });

  it("does not retry a rejected key, and never lets the key into the error text", async () => {
    script = (item, response) => {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${item.auth.slice(7)}. Header was ${item.auth}` } }));
    };
    const error = (await client().call(request()).catch((failure: unknown) => failure)) as ModelCallError;
    expect(error.kind).toBe("auth");
    expect(seen).toHaveLength(1);
    expect(error.message).not.toContain(KEY);
    expect(error.message).toContain("[redacted]");
  });

  it("stops on a mid-reply error from the API", async () => {
    script = (_, response) => sse(response, [{ choices: [{ delta: { content: "{" } }] }, { error: { code: 400, message: "context length exceeded: maximum context is 8k tokens" } }]);
    const error = (await client().call(request()).catch((failure: unknown) => failure)) as ModelCallError;
    expect(error).toBeInstanceOf(ModelCallError);
    expect(error.kind).toBe("too_large");
  });

  it("fails cleanly when no key is held", async () => {
    dropKey(RUN);
    const error = (await client().call(request()).catch((failure: unknown) => failure)) as ModelCallError;
    expect(error.kind).toBe("auth");
    expect(seen).toHaveLength(0);
  });

  it("describes a request for the run folder without the key and without picture bytes", () => {
    const text = JSON.stringify(client().describe(request()));
    expect(text).not.toContain(KEY);
    expect(text).not.toContain("QUJDRA==");
    expect(text).not.toMatch(/authorization|bearer/i);
    expect(text).toContain("ATTACHED FILE: a.png");
    expect(text).toMatch(/<image\/png, \d+ bytes, sha256 [0-9a-f]{16}: ATTACHED FILE: a\.png>/);
  });
});

describe("keys and the run form", () => {
  it("scrubs a held key and anything shaped like a bearer token", () => {
    holdKey(RUN, KEY);
    expect(scrub(`key=${KEY}`)).toBe("key=[redacted]");
    expect(scrub("Authorization: Bearer abcdefghijklmnop.qrstuv")).toBe("Authorization: Bearer [redacted]");
    expect(scrub("no secrets here")).toBe("no secrets here");
    dropKey(RUN);
    expect(heldKey(RUN)).toBe("");
  });

  it("checks what the run form sends", () => {
    const parsed = parseModelSpec({ api: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1/", modelId: " vendor/model ", settings: { maxOutputTokens: "32000", temperature: "", extraBody: '{"top_p":0.9}' } });
    expect(parsed).toMatchObject({ api: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1", modelId: "vendor/model" });
    expect(parsed.settings).toMatchObject({ maxOutputTokens: 32000, temperature: null, extraBody: { top_p: 0.9 }, retries: 4 });
    expect("key" in parsed).toBe(false);
    expect(() => parseModelSpec({ api: "openai-compatible", baseUrl: "http://example.com/v1", modelId: "m" })).toThrow(/https/);
    expect(() => parseModelSpec({ api: "openai-compatible", baseUrl: "https://x.test/v1", modelId: "" })).toThrow(/model id/i);
    expect(() => parseModelSpec({ api: "openai-compatible", baseUrl: "https://x.test/v1", modelId: "m", settings: { maxOutputTokens: 1000, extraBody: "[1]" } })).toThrow(/JSON object/);
    expect(() => parseModelSpec({ api: "other", modelId: "m" })).toThrow(/Choose one of/);
    expect(parseModelSpec({ api: "openai-compatible", baseUrl: "http://127.0.0.1:8080/v1", modelId: "m", settings: { maxOutputTokens: 1000 } }).baseUrl).toBe("http://127.0.0.1:8080/v1");
  });
});
