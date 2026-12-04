// The Anthropic, Gemini and OpenAI Responses adapters, each against a small local server
// that speaks that API's wire format as its public documentation describes it.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createClient, DEFAULT_SETTINGS, dropKey, heldKey, holdKey, ModelCallError, parseModelSpec, scrubProviderText, type ApiKind, type ModelRequest, type ModelSpec } from "@/providers";
import { SENT_AS, settingsSent } from "@/providers/describe";
import { imageSize, mergeExtra } from "@/providers/http";

const KEY = "sk-ant-test-0123456789abcdefSECRETKEY";
const GOOGLE_KEY = "AIzaSyTEST0123456789abcdefghijklmnopqrs";
const RUN = "20260101-000000-prov";

type Seen = { url: string; headers: http.IncomingHttpHeaders; body: Record<string, unknown> };
const seen: Seen[] = [];
let script: (seen: Seen, response: http.ServerResponse, count: number) => void = () => undefined;
let server: http.Server;
let origin = "";

beforeAll(async () => {
  server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (piece: Buffer) => chunks.push(piece));
    request.on("end", () => {
      const item: Seen = { url: request.url ?? "", headers: request.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> };
      seen.push(item);
      script(item, response, seen.length);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  dropKey(RUN);
});

beforeEach(() => {
  seen.length = 0;
  holdKey(RUN, KEY);
});

/** Server-sent events, the way the three APIs stream: an event name line, then a data line. */
function sse(response: http.ServerResponse, events: Record<string, unknown>[], named = true): void {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of events) response.write(`${named && typeof event.type === "string" ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`);
  response.end();
}

function answer(response: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  response.writeHead(status, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify(body));
}

const PICTURE = "QUJDRA==";
const request = (): ModelRequest => ({
  system: "Reply with JSON.",
  turns: [
    { role: "user", parts: [{ type: "text", text: "Hello" }, { type: "image", mime: "image/png", data: PICTURE, label: "ATTACHED FILE: a.png" }] },
    { role: "assistant", parts: [{ type: "text", text: '{"a":' }] },
    { role: "user", parts: [{ type: "text", text: "Go on." }] },
  ],
  json: true,
  label: "test",
  meta: { runId: RUN, taskId: "t", step: "plan", turn: 1 },
});

const PATHS: Record<string, string> = { anthropic: "/v1", gemini: "/v1beta", "openai-responses": "/v1" };
const make = (api: ApiKind, settings: Partial<ModelSpec["settings"]> = {}) =>
  createClient({ api, baseUrl: `${origin}${PATHS[api]}`, modelId: "model-x", settings: { ...DEFAULT_SETTINGS, retries: 1, ...settings } }, () => heldKey(RUN));
const failed = async (call: Promise<unknown>) => (await call.catch((failure: unknown) => failure)) as ModelCallError;

/** The first 24 bytes of a PNG of the given size, which is all a size check reads. */
function pngOf(width: number, height: number): string {
  const head = Buffer.alloc(24);
  head.writeUInt32BE(0x89504e47, 0);
  head.writeUInt32BE(0x0d0a1a0a, 4);
  head.writeUInt32BE(13, 8);
  head.write("IHDR", 12, "latin1");
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  return head.toString("base64");
}

describe("Anthropic Messages adapter", () => {
  const stream = (stop: string, text = ['{"a":', "1}"]) => [
    { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "model-x-20261101", content: [], stop_reason: null, usage: { input_tokens: 100, cache_creation_input_tokens: 10, cache_read_input_tokens: 40, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Let me think. This must not reach the answer." } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "c2ln" } },
    { type: "content_block_stop", index: 0 },
    { type: "ping" },
    { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
    ...text.map((piece) => ({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: piece } })),
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 55 } },
    { type: "message_stop" },
  ];

  it("sends the documented request and reads a streamed reply", async () => {
    script = (_, response) => sse(response, stream("end_turn"));
    const reply = await make("anthropic", { reasoningEffort: "max", thinkingType: "adaptive", extraBody: { output_config: { format: "x" }, metadata: { user_id: "bench" } } }).call(request());
    expect(reply.text).toBe('{"a":1}');
    expect(reply.stop).toBe("stop");
    expect(reply.rawStop).toBe("end_turn");
    expect(reply.model).toBe("model-x-20261101");
    expect(reply.usage).toEqual({ inputTokens: 150, outputTokens: 55, reasoningTokens: 0, cachedTokens: 40, totalTokens: 205 });
    expect(reply.costUsd).toBeNull();

    const sent = seen[0]!;
    expect(sent.url).toBe("/v1/messages");
    expect(sent.headers["x-api-key"]).toBe(KEY);
    expect(sent.headers["anthropic-version"]).toBe(DEFAULT_SETTINGS.anthropicVersion);
    expect(sent.headers.authorization).toBeUndefined();
    expect(sent.body).toMatchObject({
      model: "model-x",
      max_tokens: 64000,
      system: [{ type: "text", text: "Reply with JSON.", cache_control: { type: "ephemeral" } }],
      stream: true,
      thinking: { type: "adaptive" },
      // The extra JSON adds to output_config without dropping the effort from the form.
      output_config: { effort: "max", format: "x" },
      metadata: { user_id: "bench" },
    });
    expect(sent.body.temperature).toBeUndefined();
    expect(sent.body.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "Hello" }, { type: "image", source: { type: "base64", media_type: "image/png", data: PICTURE } }] },
      { role: "assistant", content: '{"a":' },
      { role: "user", content: [{ type: "text", text: "Go on." }] },
    ]);
  });

  it("sends no effort, thinking or temperature unless they are entered", async () => {
    script = (_, response) => sse(response, stream("end_turn"));
    await make("anthropic").call(request());
    const body = seen[0]!.body;
    expect(Object.keys(body).sort()).toEqual(["max_tokens", "messages", "model", "stream", "system"]);
  });

  it("sends a thinking budget with its thinking type, a temperature and another version when entered", async () => {
    script = (_, response) => sse(response, stream("end_turn"));
    await make("anthropic", { thinkingType: "enabled", thinkingBudget: 8000, temperature: 0.5, anthropicVersion: "2023-06-01" }).call(request());
    expect(seen[0]!.body).toMatchObject({ thinking: { type: "enabled", budget_tokens: 8000 }, temperature: 0.5 });
    expect(seen[0]!.headers["anthropic-version"]).toBe("2023-06-01");
  });

  it("reads the stop reasons: cut off, context full, refusal", async () => {
    script = (_, response) => sse(response, stream("max_tokens", ['{"a":"unfin']));
    expect((await make("anthropic").call(request())).stop).toBe("length");
    script = (_, response) => sse(response, stream("model_context_window_exceeded"));
    expect((await make("anthropic").call(request())).stop).toBe("length");
    script = (_, response) => sse(response, stream("refusal", []));
    const refused = await make("anthropic").call(request());
    expect(refused.stop).toBe("refused");
    expect(refused.rawStop).toBe("refusal");
  });

  it("reads a reply that is not streamed", async () => {
    script = (_, response) =>
      answer(response, 200, {
        id: "msg_2",
        type: "message",
        role: "assistant",
        model: "model-x-20261101",
        content: [{ type: "thinking", thinking: "hidden" }, { type: "text", text: "{}" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 7, output_tokens: 3 },
      });
    const reply = await make("anthropic", { stream: false }).call(request());
    expect(reply.text).toBe("{}");
    expect(reply.usage).toMatchObject({ inputTokens: 7, outputTokens: 3 });
    expect(seen[0]!.body.stream).toBe(false);
  });

  it("does not retry a rejected key, and reports status, error name, request id and text without the key", async () => {
    script = (item, response) =>
      answer(response, 401, { type: "error", error: { type: "authentication_error", message: `invalid x-api-key: ${String(item.headers["x-api-key"])}` }, request_id: "req_011CSHoEeqs5C35K2UUqR7Fy" }, { "request-id": "req_011CSHoEeqs5C35K2UUqR7Fy" });
    const error = await failed(make("anthropic").call(request()));
    expect(error).toBeInstanceOf(ModelCallError);
    expect(error.kind).toBe("auth");
    expect(seen).toHaveLength(1);
    expect(error.message).not.toContain(KEY);
    expect(error.message).toMatch(/answered 401 \(authentication_error\)/);
    expect(error.diagnosis).toMatchObject({ api: "Anthropic Messages", model: "model-x", status: 401, errorType: "authentication_error", requestId: "req_011CSHoEeqs5C35K2UUqR7Fy" });
    expect(error.diagnosis!.host).toMatch(/^127\.0\.0\.1:\d+$/);
    expect(error.diagnosis!.text).toContain("[redacted]");
    expect(JSON.stringify(error.diagnosis)).not.toContain(KEY);
  });

  it("explains a rejected setting in the API's own words", async () => {
    script = (_, response) => answer(response, 400, { type: "error", error: { type: "invalid_request_error", message: "output_config.effort: Input should be 'low', 'medium', 'high', 'xhigh' or 'max'" }, request_id: "req_2" });
    const error = await failed(make("anthropic", { reasoningEffort: "extreme" }).call(request()));
    expect(error.kind).toBe("bad_request");
    expect(seen).toHaveLength(1);
    expect(error.diagnosis).toMatchObject({ status: 400, errorType: "invalid_request_error", text: "output_config.effort: Input should be 'low', 'medium', 'high', 'xhigh' or 'max'" });
  });

  it("tells a spending limit and an oversized prompt apart from a bad setting", async () => {
    script = (_, response) => answer(response, 400, { type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API." } });
    expect((await failed(make("anthropic").call(request()))).kind).toBe("payment");
    script = (_, response) => answer(response, 400, { type: "error", error: { type: "invalid_request_error", message: "prompt is too long: 1200000 tokens > 1000000 maximum" } });
    expect((await failed(make("anthropic").call(request()))).kind).toBe("too_large");
    script = (_, response) => answer(response, 413, { type: "error", error: { type: "request_too_large", message: "Request exceeds the maximum allowed number of bytes." } });
    expect((await failed(make("anthropic").call(request()))).kind).toBe("too_large");
  });

  it("tries again when the API is overloaded, before and during a reply", async () => {
    script = (_, response, count) => {
      if (count === 1) answer(response, 529, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, { "retry-after": "0" });
      else sse(response, stream("end_turn"));
    };
    expect((await make("anthropic").call(request())).attempts).toBe(2);

    seen.length = 0;
    script = (_, response) => sse(response, [...stream("end_turn").slice(0, 8), { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }]);
    const error = await failed(make("anthropic", { retries: 0 }).call(request()));
    expect(error.kind).toBe("transport");
    expect(error.diagnosis).toMatchObject({ status: null, errorType: "overloaded_error", text: "Overloaded" });
  });

  it("does not try again when the API says not to", async () => {
    script = (_, response) => answer(response, 429, { type: "error", error: { type: "rate_limit_error", message: "This request would exceed your organization's spend limit." } }, { "x-should-retry": "false" });
    const error = await failed(make("anthropic", { retries: 3 }).call(request()));
    expect(error.kind).toBe("rate_limit");
    expect(seen).toHaveLength(1);
  });

  it("treats a reply that breaks off before the end as a failed call, not as an answer", async () => {
    script = (_, response) => sse(response, stream("end_turn").slice(0, 8));
    const error = await failed(make("anthropic", { retries: 0 }).call(request()));
    expect(error.kind).toBe("transport");
    expect(error.message).toMatch(/before the API said it was complete/);
  });

  it("holds a request to the documented limits before anything is sent", async () => {
    const many = (side: number, n: number): ModelRequest => ({ ...request(), turns: [{ role: "user", parts: Array.from({ length: n }, (_, index) => ({ type: "image" as const, mime: "image/png", data: pngOf(side, 100), label: `picture ${index + 1}` })) }] });
    script = (_, response) => sse(response, stream("end_turn"));
    // 20 pictures of 3,200 px are fine; a 21st brings in the lower limit of 3,000 px.
    await make("anthropic").call(many(3200, 20));
    expect(seen).toHaveLength(1);
    const error = await failed(make("anthropic").call(many(3200, 21)));
    expect(error.kind).toBe("too_large");
    expect(error.message).toMatch(/Nothing was sent.*3200 x 100 px.*at most 3000 px.*more than 20 pictures/);
    expect(seen).toHaveLength(1);
    expect((await failed(make("anthropic").call(many(9000, 1)))).message).toMatch(/at most 8000 px/);
    expect(seen).toHaveLength(1);
  });

  it("describes a request for the run folder without the key, the headers or picture bytes", () => {
    const text = JSON.stringify(make("anthropic").describe(request()));
    expect(text).not.toContain(KEY);
    expect(text).not.toContain(PICTURE);
    expect(text).not.toMatch(/x-api-key|anthropic-version/i);
    expect(text).toMatch(/<image\/png, \d+ bytes, sha256 [0-9a-f]{16}: ATTACHED FILE: a\.png>/);
  });
});

describe("Gemini adapter", () => {
  const usage = { promptTokenCount: 200, cachedContentTokenCount: 50, candidatesTokenCount: 30, thoughtsTokenCount: 70, totalTokenCount: 300 };
  const chunks = (finish: string) => [
    { candidates: [{ content: { role: "model", parts: [{ text: "A summary of my reasoning.", thought: true }] }, index: 0 }], modelVersion: "model-x-001" },
    { candidates: [{ content: { role: "model", parts: [{ text: '{"a":' }] }, index: 0 }] },
    { candidates: [{ content: { role: "model", parts: [{ text: "1}" }] }, finishReason: finish, index: 0 }], usageMetadata: usage, modelVersion: "model-x-001" },
  ];

  beforeEach(() => {
    dropKey(RUN);
    holdKey(RUN, GOOGLE_KEY);
  });

  it("sends the documented request and reads a streamed reply", async () => {
    script = (_, response) => sse(response, chunks("STOP"), false);
    const reply = await make("gemini", { thinkingLevel: "high", temperature: 0.4, extraBody: { generationConfig: { mediaResolution: "MEDIA_RESOLUTION_HIGH" } } }).call(request());
    expect(reply.text).toBe('{"a":1}');
    expect(reply.stop).toBe("stop");
    expect(reply.rawStop).toBe("STOP");
    expect(reply.model).toBe("model-x-001");
    // Thinking is not part of candidatesTokenCount, so it is added to give everything generated.
    expect(reply.usage).toEqual({ inputTokens: 200, outputTokens: 100, reasoningTokens: 70, cachedTokens: 50, totalTokens: 300 });

    const sent = seen[0]!;
    expect(sent.url).toBe("/v1beta/models/model-x:streamGenerateContent?alt=sse");
    expect(sent.headers["x-goog-api-key"]).toBe(GOOGLE_KEY);
    expect(sent.headers.authorization).toBeUndefined();
    expect(sent.url).not.toContain(GOOGLE_KEY);
    expect(sent.body).toEqual({
      systemInstruction: { parts: [{ text: "Reply with JSON." }] },
      contents: [
        { role: "user", parts: [{ text: "Hello" }, { inlineData: { mimeType: "image/png", data: PICTURE } }] },
        { role: "model", parts: [{ text: '{"a":' }] },
        { role: "user", parts: [{ text: "Go on." }] },
      ],
      generationConfig: { maxOutputTokens: 64000, temperature: 0.4, responseMimeType: "application/json", thinkingConfig: { thinkingLevel: "high" }, mediaResolution: "MEDIA_RESOLUTION_HIGH" },
    });
  });

  it("sends no thinking setting and no temperature unless they are entered", async () => {
    script = (_, response) => sse(response, chunks("STOP"), false);
    await make("gemini", { jsonMode: false }).call(request());
    expect(seen[0]!.body.generationConfig).toEqual({ maxOutputTokens: 64000 });
    await make("gemini", { thinkingBudget: 0 }).call(request());
    expect(seen[1]!.body.generationConfig).toMatchObject({ thinkingConfig: { thinkingBudget: 0 } });
  });

  it("uses generateContent when not streaming, and reads a cut-off reply", async () => {
    script = (_, response) => answer(response, 200, { candidates: [{ content: { role: "model", parts: [{ text: '{"a":"unfin' }] }, finishReason: "MAX_TOKENS" }], usageMetadata: usage });
    const reply = await make("gemini", { stream: false }).call(request());
    expect(seen[0]!.url).toBe("/v1beta/models/model-x:generateContent");
    expect(reply.stop).toBe("length");
    expect(reply.text).toBe('{"a":"unfin');
  });

  it("reads a stream that arrives as a JSON list in place of server-sent events", async () => {
    script = (_, response) => answer(response, 200, chunks("CONTINUATION"));
    const reply = await make("gemini").call(request());
    expect(reply.text).toBe('{"a":1}');
    // The API's own "more to come" is a cut-off reply to the harness, which asks for the rest itself.
    expect(reply.stop).toBe("length");
  });

  it("reports a blocked prompt and a blocked reply as a refusal", async () => {
    script = (_, response) => answer(response, 200, { promptFeedback: { blockReason: "PROHIBITED_CONTENT" }, usageMetadata: { promptTokenCount: 12 } });
    const blocked = await make("gemini", { stream: false }).call(request());
    expect(blocked.stop).toBe("refused");
    expect(blocked.rawStop).toBe("blockReason: PROHIBITED_CONTENT");
    script = (_, response) => sse(response, chunks("SAFETY"), false);
    expect((await make("gemini").call(request())).stop).toBe("refused");
  });

  it("recognises a wrong key although the API answers it with 400, and keeps the key out of the report", async () => {
    script = (item, response) =>
      answer(response, 400, {
        error: { code: 400, message: `API key not valid. Please pass a valid API key. (x-goog-api-key: ${String(item.headers["x-goog-api-key"])})`, status: "INVALID_ARGUMENT", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID", domain: "googleapis.com" }] },
      });
    const error = await failed(make("gemini").call(request()));
    expect(error.kind).toBe("auth");
    expect(seen).toHaveLength(1);
    expect(error.diagnosis).toMatchObject({ api: "Gemini (generateContent)", status: 400, errorType: "INVALID_ARGUMENT", errorCode: "API_KEY_INVALID" });
    expect(JSON.stringify(error.diagnosis) + error.message).not.toContain(GOOGLE_KEY);
    expect(error.diagnosis!.text).toContain("[redacted]");
  });

  it("waits as long as the API asks and tries again after a rate limit", async () => {
    script = (_, response, count) => {
      if (count === 1) answer(response, 429, { error: { code: 429, message: "Resource has been exhausted.", status: "RESOURCE_EXHAUSTED", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "0s" }] } });
      else sse(response, chunks("STOP"), false);
    };
    const reply = await make("gemini").call(request());
    expect(reply.attempts).toBe(2);
  });

  it("reads the newer error form, and an unknown model", async () => {
    script = (_, response) => answer(response, 404, { error: { code: "model_not_found", message: "The specified model was not found." } });
    const error = await failed(make("gemini").call(request()));
    expect(error.kind).toBe("not_found");
    expect(error.diagnosis).toMatchObject({ status: 404, errorType: "model_not_found", text: "The specified model was not found." });
  });

  it("treats a reply with no finish reason as a failed call", async () => {
    script = (_, response) => sse(response, chunks("STOP").slice(0, 2), false);
    const error = await failed(make("gemini", { retries: 0 }).call(request()));
    expect(error.kind).toBe("transport");
    expect(error.message).toMatch(/no finishReason/);
  });

  it("refuses a request whose own text is over 20 MB before sending it", async () => {
    // A picture or a file this large is uploaded first (tests/gemini-files.test.ts). Text cannot be, so the limit still stops it.
    const big: ModelRequest = { ...request(), turns: [{ role: "user", parts: [{ type: "text", text: "A".repeat(21 * 1024 * 1024) }] }] };
    const error = await failed(make("gemini").call(big));
    expect(error.kind).toBe("too_large");
    expect(error.message).toMatch(/Nothing was sent.*21 MB.*at most 20 MB/);
    expect(seen).toHaveLength(0);
  });
});

describe("OpenAI Responses adapter", () => {
  const usage = { input_tokens: 328, input_tokens_details: { cached_tokens: 100, cache_write_tokens: 0 }, output_tokens: 1035, output_tokens_details: { reasoning_tokens: 832 }, total_tokens: 1363 };
  const done = (status: string, extra: Record<string, unknown> = {}) => ({ id: "resp_1", object: "response", status, error: null, incomplete_details: null, model: "model-x-2026-11-01", output: [], usage, ...extra });
  const stream = (last: Record<string, unknown>) => [
    { type: "response.created", response: done("in_progress", { usage: null }), sequence_number: 0 },
    { type: "response.output_item.added", output_index: 0, item: { id: "rs_1", type: "reasoning", summary: [] }, sequence_number: 1 },
    { type: "response.output_text.delta", item_id: "msg_1", output_index: 1, content_index: 0, delta: '{"a":', sequence_number: 2 },
    { type: "response.output_text.delta", item_id: "msg_1", output_index: 1, content_index: 0, delta: "1}", sequence_number: 3 },
    { type: "response.output_text.done", item_id: "msg_1", output_index: 1, content_index: 0, text: '{"a":1}', sequence_number: 4 },
    last,
  ];
  const message = (text: string) => ({ type: "message", id: "msg_1", status: "completed", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] });

  it("sends the documented request and reads a streamed reply", async () => {
    script = (_, response) => sse(response, stream({ type: "response.completed", response: done("completed", { output: [message('{"a":1}')] }), sequence_number: 5 }));
    const reply = await make("openai-responses", { reasoningEffort: "xhigh", verbosity: "low", extraBody: { reasoning: { summary: "auto" } } }).call(request());
    // The text arrives in pieces and again whole in the last event; it is counted once.
    expect(reply.text).toBe('{"a":1}');
    expect(reply.stop).toBe("stop");
    expect(reply.rawStop).toBe("completed");
    expect(reply.model).toBe("model-x-2026-11-01");
    expect(reply.usage).toEqual({ inputTokens: 328, outputTokens: 1035, reasoningTokens: 832, cachedTokens: 100, totalTokens: 1363 });

    const sent = seen[0]!;
    expect(sent.url).toBe("/v1/responses");
    expect(sent.headers.authorization).toBe(`Bearer ${KEY}`);
    // Only the instructions name JSON here, so they travel as the first input message (see the next test).
    expect(sent.body).toEqual({
      model: "model-x",
      input: [
        { role: "system", content: "Reply with JSON." },
        { role: "user", content: [{ type: "input_text", text: "Hello" }, { type: "input_image", image_url: `data:image/png;base64,${PICTURE}` }] },
        { role: "assistant", content: '{"a":' },
        { role: "user", content: [{ type: "input_text", text: "Go on." }] },
      ],
      max_output_tokens: 64000,
      stream: true,
      store: false,
      reasoning: { effort: "xhigh", summary: "auto" },
      text: { format: { type: "json_object" }, verbosity: "low" },
    });
  });

  it("meets OpenAI's rule that an input message must hold the word json before JSON mode is asked for", async () => {
    // Seen live on 26 November 2026: the instructions field does not count towards the rule.
    script = (_, response) => sse(response, stream({ type: "response.completed", response: done("completed") }));
    const client = make("openai-responses");
    const withWord = request();
    withWord.turns[0]!.parts[0] = { type: "text", text: "Answer as a JSON object." };
    await client.call(withWord);
    expect(seen[0]!.body.instructions).toBe("Reply with JSON.");
    expect((seen[0]!.body.input as { role: string }[]).map((item) => item.role)).toEqual(["user", "assistant", "user"]);
    expect(seen[0]!.body.text).toEqual({ format: { type: "json_object" } });

    // The word is nowhere: JSON mode is left off for that call and nothing else changes.
    await client.call({ ...request(), system: "Reply with one object." });
    expect(seen[1]!.body.instructions).toBe("Reply with one object.");
    expect(seen[1]!.body.text).toBeUndefined();
  });

  it("sends no effort, verbosity or temperature unless entered, and lets the response be kept when asked", async () => {
    script = (_, response) => sse(response, stream({ type: "response.completed", response: done("completed") }));
    await make("openai-responses", { jsonMode: false, storeResponse: true }).call(request());
    expect(Object.keys(seen[0]!.body).sort()).toEqual(["input", "instructions", "max_output_tokens", "model", "stream"]);
  });

  it("reads a reply cut off at the output limit, and one held back by the content filter", async () => {
    script = (_, response) => sse(response, stream({ type: "response.incomplete", response: done("incomplete", { incomplete_details: { reason: "max_output_tokens" } }) }));
    const cut = await make("openai-responses").call(request());
    expect(cut.stop).toBe("length");
    expect(cut.rawStop).toBe("incomplete: max_output_tokens");
    script = (_, response) => sse(response, stream({ type: "response.incomplete", response: done("incomplete", { incomplete_details: { reason: "content_filter" } }) }));
    expect((await make("openai-responses").call(request())).stop).toBe("refused");
  });

  it("reads a reply that is not streamed, and a refusal", async () => {
    script = (_, response) => answer(response, 200, done("completed", { output: [{ type: "reasoning", id: "rs_1", summary: [] }, message("{}")] }));
    const reply = await make("openai-responses", { stream: false }).call(request());
    expect(reply.text).toBe("{}");
    expect(seen[0]!.body.stream).toBe(false);
    script = (_, response) => answer(response, 200, done("completed", { output: [{ type: "message", role: "assistant", content: [{ type: "refusal", refusal: "I can't help with that." }] }] }));
    expect((await make("openai-responses", { stream: false }).call(request())).stop).toBe("refused");
  });

  it("reports a rejected key with the status, the error names and the request id, without the key", async () => {
    script = (item, response) =>
      answer(response, 401, { error: { message: `Incorrect API key provided: ${String(item.headers.authorization).slice(7)}.`, type: "invalid_request_error", param: null, code: "invalid_api_key" } }, { "x-request-id": "req_abc123" });
    const error = await failed(make("openai-responses").call(request()));
    expect(error.kind).toBe("auth");
    expect(seen).toHaveLength(1);
    expect(error.diagnosis).toMatchObject({ api: "OpenAI Responses", status: 401, errorType: "invalid_request_error", errorCode: "invalid_api_key", requestId: "req_abc123" });
    expect(JSON.stringify(error.diagnosis) + error.message).not.toContain(KEY);
  });

  it("does not wait and retry when the account is out of credit", async () => {
    script = (_, response) => answer(response, 429, { error: { message: "You exceeded your current quota.", type: "insufficient_quota", param: null, code: "insufficient_quota" } });
    const error = await failed(make("openai-responses", { retries: 3 }).call(request()));
    expect(error.kind).toBe("payment");
    expect(seen).toHaveLength(1);
  });

  it("names a rejected setting", async () => {
    script = (_, response) => answer(response, 400, { error: { message: "Unsupported value: 'reasoning.effort' does not support 'max' with this model.", type: "invalid_request_error", param: "reasoning.effort", code: "unsupported_value" } });
    const error = await failed(make("openai-responses", { reasoningEffort: "max" }).call(request()));
    expect(error.kind).toBe("bad_request");
    expect(error.diagnosis).toMatchObject({ status: 400, errorCode: "unsupported_value" });
    expect(error.diagnosis!.text).toContain("reasoning.effort");
  });

  it("tries again when the response fails on the server's side, during a reply", async () => {
    script = (_, response, count) =>
      sse(response, stream(count === 1 ? { type: "response.failed", response: done("failed", { error: { code: "server_error", message: "The server had an error." } }) } : { type: "response.completed", response: done("completed") }));
    const reply = await make("openai-responses").call(request());
    expect(reply.attempts).toBe(2);
    seen.length = 0;
    script = (_, response) => sse(response, [...stream({ type: "error", code: "context_length_exceeded", message: "Your input exceeds the context window of this model.", param: null })]);
    expect((await failed(make("openai-responses").call(request()))).kind).toBe("too_large");
    expect(seen).toHaveLength(1);
  });

  it("treats a stream that ends without a final event as a failed call", async () => {
    script = (_, response) => sse(response, stream({ type: "response.output_item.done", output_index: 1, item: message('{"a":1}') }));
    const error = await failed(make("openai-responses", { retries: 0 }).call(request()));
    expect(error.kind).toBe("transport");
  });
});

describe("what the three adapters share", () => {
  it("names a server it cannot reach, and gives up on a reply that never ends", async () => {
    const dead = createClient({ api: "anthropic", baseUrl: "http://127.0.0.1:9/v1", modelId: "m", settings: { ...DEFAULT_SETTINGS, retries: 0 } }, () => KEY);
    const unreachable = await failed(dead.call(request()));
    expect(unreachable.kind).toBe("transport");
    expect(unreachable.diagnosis).toMatchObject({ host: "127.0.0.1:9", status: null });
    expect(unreachable.message).toMatch(/Could not reach 127\.0\.0\.1:9/);

    script = (_, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write('data: {"type":"ping"}\n\n');
      setTimeout(() => response.end(), 1500);
    };
    const slow = await failed(make("anthropic", { retries: 0, timeoutMs: 300 }).call(request()));
    expect(slow.kind).toBe("timeout");
    expect(slow.diagnosis!.text).toMatch(/time limit per call/);
  });

  it("answers a page that is not JSON with a clear failure", async () => {
    script = (_, response) => {
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<html>Sign in to continue</html>");
    };
    const error = await failed(make("openai-responses", { retries: 0 }).call(request()));
    expect(error.kind).toBe("transport");
    expect(error.message).toMatch(/not JSON/);
    expect(error.diagnosis!.text).toContain("Sign in to continue");
  });

  it("removes a key that an API repeats back in a header line or a query string", () => {
    expect(scrubProviderText("x-api-key: abcd1234efgh was rejected")).toBe("x-api-key: [redacted] was rejected");
    expect(scrubProviderText('{"x-goog-api-key":"zzzz9999yyyy"}')).toBe('{"x-goog-api-key":"[redacted]"}');
    expect(scrubProviderText("GET /v1beta/models?key=abcdefgh12345&alt=sse")).toBe("GET /v1beta/models?key=[redacted]&alt=sse");
    expect(scrubProviderText(`key ${GOOGLE_KEY} is not valid`)).toBe("key [redacted] is not valid");
  });

  it("merges the extra request JSON field by field, with lists and plain values replacing", () => {
    expect(mergeExtra({ a: { b: 1, c: 2 }, list: [1, 2], keep: true }, { a: { c: 3, d: 4 }, list: [9], extra: "x" })).toEqual({ a: { b: 1, c: 3, d: 4 }, list: [9], keep: true, extra: "x" });
  });

  it("reads the size of a PNG, a GIF and a JPEG from their first bytes", () => {
    expect(imageSize(pngOf(1920, 1080))).toEqual({ width: 1920, height: 1080 });
    const gif = Buffer.alloc(10);
    gif.write("GIF89a", 0, "latin1");
    gif.writeUInt16LE(640, 6);
    gif.writeUInt16LE(480, 8);
    expect(imageSize(gif.toString("base64"))).toEqual({ width: 640, height: 480 });
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x58, 0x03, 0x20, 0x03, 0x01, 0x22, 0x00]);
    expect(imageSize(jpeg.toString("base64"))).toEqual({ width: 800, height: 600 });
    expect(imageSize(Buffer.from("not a picture at all, just text").toString("base64"))).toBeNull();
  });

  it("says on the run page exactly which request field each setting became", async () => {
    const full: Partial<ModelSpec["settings"]> = { temperature: 0.5, reasoningEffort: "E", verbosity: "V", thinkingType: "T", thinkingBudget: 123, thinkingLevel: "L", storeResponse: false };
    const reach = (body: Record<string, unknown>, field: string): unknown => field.split(".").reduce<unknown>((at, name) => (at && typeof at === "object" ? (at as Record<string, unknown>)[name] : undefined), body);
    for (const api of ["openai-compatible", "openai-responses", "anthropic", "gemini"] as const) {
      const client = createClient({ api, baseUrl: `${origin}/v1`, modelId: "m", settings: { ...DEFAULT_SETTINGS, ...full } }, () => KEY);
      const body = client.describe(request()) as Record<string, unknown>;
      for (const [setting, sentAs] of Object.entries(SENT_AS[api])) {
        // A field name is everything before the first colon or space; the rest of the text is explanation.
        const field = sentAs.match(/^[A-Za-z_.]+/)?.[0] ?? "";
        if (setting === "anthropicVersion" || (setting === "stream" && api === "gemini")) continue;
        expect(reach(body, field), `${api}: ${setting} should be sent as ${field}`).not.toBeUndefined();
      }
      const rows = settingsSent(client.spec);
      expect(rows.find((row) => row.setting === "Extra request JSON")?.sent).toBe("nothing added");
    }
    const quiet = settingsSent({ api: "anthropic", baseUrl: "https://x.test/v1", modelId: "m", settings: DEFAULT_SETTINGS });
    expect(quiet.find((row) => row.setting === "Effort")).toEqual({ setting: "Effort", value: "empty", sent: "not sent, so the provider's default applies" });
    expect(quiet.find((row) => row.setting === "API version")?.value).toBe(DEFAULT_SETTINGS.anthropicVersion);
  });

  it("checks what the run form sends for the new APIs, and puts no model id or effort in by itself", () => {
    const parsed = parseModelSpec({ api: "anthropic", baseUrl: "https://api.anthropic.com/v1/", modelId: " some-model ", settings: { maxOutputTokens: 1000, reasoningEffort: " max ", thinkingType: "", thinkingBudget: "", thinkingLevel: "", verbosity: "" } });
    expect(parsed).toMatchObject({ api: "anthropic", baseUrl: "https://api.anthropic.com/v1", modelId: "some-model" });
    expect(parsed.settings).toMatchObject({ reasoningEffort: "max", thinkingType: null, thinkingBudget: null, thinkingLevel: null, verbosity: null, temperature: null, storeResponse: false });
    expect(DEFAULT_SETTINGS).toMatchObject({ reasoningEffort: null, thinkingType: null, thinkingBudget: null, thinkingLevel: null, verbosity: null, temperature: null });
    expect(() => parseModelSpec({ api: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta?key=abc", modelId: "m" })).toThrow(/key goes in the key field/);
    expect(() => parseModelSpec({ api: "gemini", baseUrl: "", modelId: "m" })).toThrow(/base URL/);
    expect(() => parseModelSpec({ api: "anthropic", baseUrl: "https://x.test/v1", modelId: "m", settings: { maxOutputTokens: 1000, thinkingBudget: "lots" } })).toThrow(/thinking budget/);
    expect(parseModelSpec({ api: "gemini", baseUrl: "http://127.0.0.1:3111/gemini/v1beta", modelId: "m", settings: { maxOutputTokens: 1000, thinkingBudget: "-1" } }).settings.thinkingBudget).toBe(-1);
  });
});
