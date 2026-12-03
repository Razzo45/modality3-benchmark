/**
 * A stand-in API on this machine, for trying each API choice of the run form end to
 * end without a real model or a cost. It speaks four wire formats, each as that
 * provider's public documentation describes it, and answers with the mock model's
 * fixed replies, streamed the way the real API streams.
 *
 *   npm run stub:api
 *
 * In the run form, choose the API and enter the matching base URL:
 *
 *   OpenAI-compatible    http://127.0.0.1:3111/v1
 *   Anthropic Messages   http://127.0.0.1:3111/anthropic/v1
 *   Gemini               http://127.0.0.1:3111/gemini/v1beta
 *   OpenAI Responses     http://127.0.0.1:3111/openai/v1
 *
 * Model id: "stub", or a mock id such as mock-cutoff, or "stub-bad-setting" to see
 * how a rejected setting is reported. Key: the one this script prints. A request
 * with any other key is refused in that provider's own error format, with the wrong
 * key repeated in the error text the way some APIs do, so the redaction can be seen
 * working.
 *
 * This proves the app's side of each format. It cannot prove that a real provider
 * accepts the same request.
 */
import http from "node:http";
import { briefFollowUp } from "../src/compose/plan";
import { createMockClient } from "../src/providers/mock";
import { DEFAULT_SETTINGS, type ModelReply, type ModelRequest, type Turn } from "../src/providers/types";

const PORT = Number(process.env.STUB_PORT) || 3111;
const KEY = process.env.STUB_KEY?.trim() || "sk-stub-local-0000000000000000000000";

type Format = "chat" | "anthropic" | "gemini" | "responses";
interface Asked {
  format: Format;
  model: string;
  stream: boolean;
  system: string;
  messages: { role: "user" | "assistant"; text: string; pictures: number }[];
  key: string;
}

const obj = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const list = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.map(obj) : []);
const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** Read a request in its own format into one common shape. */
function read(format: Format, url: string, headers: http.IncomingHttpHeaders, body: Record<string, unknown>): Asked {
  const bearer = String(headers.authorization ?? "").replace(/^Bearer\s+/i, "");
  if (format === "chat") {
    const all = list(body.messages).map((message) => ({
      role: text(message.role),
      text: typeof message.content === "string" ? message.content : list(message.content).map((part) => text(part.text)).join("\n"),
      pictures: list(message.content).filter((part) => part.type === "image_url").length,
    }));
    return {
      format,
      model: text(body.model),
      stream: body.stream === true,
      system: all.find((message) => message.role === "system")?.text ?? "",
      messages: all.filter((message) => message.role !== "system").map((message) => ({ ...message, role: message.role === "assistant" ? "assistant" : "user" })),
      key: bearer,
    };
  }
  if (format === "anthropic") {
    return {
      format,
      model: text(body.model),
      stream: body.stream === true,
      system: text(body.system),
      messages: list(body.messages).map((message) => ({
        role: message.role === "assistant" ? "assistant" : "user",
        text: typeof message.content === "string" ? message.content : list(message.content).map((part) => text(part.text)).join("\n"),
        pictures: list(message.content).filter((part) => part.type === "image").length,
      })),
      key: String(headers["x-api-key"] ?? ""),
    };
  }
  if (format === "gemini") {
    return {
      format,
      model: decodeURIComponent(url.match(/\/models\/([^:/?]+):/)?.[1] ?? ""),
      stream: url.includes(":streamGenerateContent"),
      system: list(obj(body.systemInstruction).parts).map((part) => text(part.text)).join("\n"),
      messages: list(body.contents).map((content) => ({
        role: content.role === "model" ? "assistant" : "user",
        text: list(content.parts).map((part) => text(part.text)).join("\n"),
        pictures: list(content.parts).filter((part) => part.inlineData).length,
      })),
      key: String(headers["x-goog-api-key"] ?? ""),
    };
  }
  return {
    format,
    model: text(body.model),
    stream: body.stream === true,
    system: text(body.instructions),
    messages: list(body.input).map((item) => ({
      role: item.role === "assistant" ? "assistant" : "user",
      text: typeof item.content === "string" ? item.content : list(item.content).map((part) => text(part.text)).join("\n"),
      pictures: list(item.content).filter((part) => part.type === "input_image").length,
    })),
    key: bearer,
  };
}

/** The harness step, told from the words of the instructions, so the mock model can answer it. */
function stepOf(asked: Asked): { step: string; turn: number } {
  const { system, messages } = asked;
  if (system.includes("write the checks you will hold your finished work to")) return { step: "criteria", turn: 0 };
  if (system.startsWith("You are inspecting your own work")) return { step: "revise", turn: Number(messages[0]?.text.match(/This is turn (\d+) of/)?.[1] ?? 2) };
  if (/Planned files:/.test(system)) return { step: "file", turn: 1 };
  return { step: messages.some((message) => message.role === "user" && message.text.includes(briefFollowUp().slice(0, 40))) ? "briefs" : "plan", turn: 1 };
}

/** An error in the provider's own format. */
function refusal(format: Format, kind: "key" | "setting", key: string): { status: number; body: unknown; headers?: Record<string, string> } {
  if (format === "anthropic") {
    return kind === "key"
      ? { status: 401, body: { type: "error", error: { type: "authentication_error", message: `invalid x-api-key: ${key}` }, request_id: "req_stub_0001" }, headers: { "request-id": "req_stub_0001" } }
      : { status: 400, body: { type: "error", error: { type: "invalid_request_error", message: "output_config.effort: this stand-in rejects the effort you sent, to show how a rejected setting is reported" }, request_id: "req_stub_0002" }, headers: { "request-id": "req_stub_0002" } };
  }
  if (format === "gemini") {
    return kind === "key"
      ? { status: 400, body: { error: { code: 400, message: `API key not valid. Please pass a valid API key. (${key})`, status: "INVALID_ARGUMENT", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID", domain: "googleapis.com" }] } } }
      : { status: 400, body: { error: { code: 400, message: "Invalid value at 'generation_config.thinking_config.thinking_level': this stand-in rejects the level you sent, to show how a rejected setting is reported", status: "INVALID_ARGUMENT" } } };
  }
  return kind === "key"
    ? { status: 401, body: { error: { message: `Incorrect API key provided: ${key}.`, type: "invalid_request_error", param: null, code: "invalid_api_key" } }, headers: { "x-request-id": "req_stub_0001" } }
    : { status: 400, body: { error: { message: "Unsupported value: this stand-in rejects the reasoning effort you sent, to show how a rejected setting is reported.", type: "invalid_request_error", param: "reasoning.effort", code: "unsupported_value" } }, headers: { "x-request-id": "req_stub_0002" } };
}

const pieces = (value: string, size = 700): string[] => (value ? (value.match(new RegExp(`[\\s\\S]{1,${size}}`, "g")) ?? []) : []);

function send(response: http.ServerResponse, asked: Asked, reply: ModelReply): void {
  const { format, model, stream } = asked;
  const json = (value: unknown) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(value));
  };
  const events = (items: Record<string, unknown>[], named: boolean, tail = "") => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const item of items) response.write(`${named ? `event: ${String(item.type)}\n` : ""}data: ${JSON.stringify(item)}\n\n`);
    response.end(tail);
  };
  const u = reply.usage;

  if (format === "chat") {
    const usage = { prompt_tokens: u.inputTokens, completion_tokens: u.outputTokens, total_tokens: u.totalTokens, cost: 0 };
    if (!stream) return json({ model, choices: [{ message: { role: "assistant", content: reply.text }, finish_reason: reply.stop }], usage });
    return events([...pieces(reply.text).map((piece) => ({ model, choices: [{ delta: { content: piece } }] })), { choices: [{ delta: {}, finish_reason: reply.stop }] }, { choices: [], usage }], false, "data: [DONE]\n\n");
  }

  if (format === "anthropic") {
    const stop = reply.stop === "length" ? "max_tokens" : reply.stop === "refused" ? "refusal" : "end_turn";
    if (!stream) return json({ id: "msg_stub", type: "message", role: "assistant", model, content: [{ type: "text", text: reply.text }], stop_reason: stop, stop_sequence: null, usage: { input_tokens: u.inputTokens, output_tokens: u.outputTokens } });
    return events(
      [
        { type: "message_start", message: { id: "msg_stub", type: "message", role: "assistant", model, content: [], stop_reason: null, usage: { input_tokens: u.inputTokens, output_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "(the stand-in's thinking, which must not end up in the answer)" } },
        { type: "content_block_stop", index: 0 },
        { type: "ping" },
        { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
        ...pieces(reply.text).map((piece) => ({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: piece } })),
        { type: "content_block_stop", index: 1 },
        { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: u.outputTokens } },
        { type: "message_stop" },
      ],
      true,
    );
  }

  if (format === "gemini") {
    const finish = reply.stop === "length" ? "MAX_TOKENS" : reply.stop === "refused" ? "SAFETY" : "STOP";
    const usageMetadata = { promptTokenCount: u.inputTokens, candidatesTokenCount: u.outputTokens, thoughtsTokenCount: 0, totalTokenCount: u.totalTokens };
    if (!stream) return json({ candidates: [{ content: { role: "model", parts: [{ text: reply.text }] }, finishReason: finish, index: 0 }], usageMetadata, modelVersion: model });
    const parts = pieces(reply.text);
    return events(
      [
        { candidates: [{ content: { role: "model", parts: [{ text: "(the stand-in's thought summary, which must not end up in the answer)", thought: true }] }, index: 0 }], modelVersion: model },
        ...parts.slice(0, -1).map((piece) => ({ candidates: [{ content: { role: "model", parts: [{ text: piece }] }, index: 0 }], modelVersion: model })),
        { candidates: [{ content: { role: "model", parts: [{ text: parts.at(-1) ?? "" }] }, finishReason: finish, index: 0 }], usageMetadata, modelVersion: model },
      ],
      false,
    );
  }

  const status = reply.stop === "stop" ? "completed" : "incomplete";
  const done = {
    id: "resp_stub",
    object: "response",
    status,
    error: null,
    incomplete_details: status === "incomplete" ? { reason: reply.stop === "refused" ? "content_filter" : "max_output_tokens" } : null,
    model,
    output: [{ type: "message", id: "msg_stub", status, role: "assistant", content: [{ type: "output_text", text: reply.text, annotations: [] }] }],
    usage: { input_tokens: u.inputTokens, input_tokens_details: { cached_tokens: 0 }, output_tokens: u.outputTokens, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: u.totalTokens },
  };
  if (!stream) return json(done);
  return events(
    [
      { type: "response.created", response: { ...done, status: "in_progress", output: [], usage: null }, sequence_number: 0 },
      ...pieces(reply.text).map((piece, index) => ({ type: "response.output_text.delta", item_id: "msg_stub", output_index: 0, content_index: 0, delta: piece, sequence_number: index + 1 })),
      { type: status === "completed" ? "response.completed" : "response.incomplete", response: done, sequence_number: 9999 },
    ],
    true,
  );
}

const NAMES: Record<Format, string> = { chat: "Chat Completions", anthropic: "Anthropic Messages", gemini: "Gemini", responses: "OpenAI Responses" };

function formatOf(url: string): Format | null {
  const path = url.split("?")[0] ?? "";
  if (path.endsWith("/chat/completions")) return "chat";
  if (path.endsWith("/messages")) return "anthropic";
  if (/\/models\/[^/]+:(streamGenerateContent|generateContent)$/.test(path)) return "gemini";
  if (path.endsWith("/responses")) return "responses";
  return null;
}

const server = http.createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", (piece: Buffer) => chunks.push(piece));
  request.on("end", () => {
    void (async () => {
      const answer = (status: number, value: unknown, headers: Record<string, string> = {}) => {
        response.writeHead(status, { "content-type": "application/json", ...headers });
        response.end(JSON.stringify(value));
      };
      const format = request.method === "POST" ? formatOf(request.url ?? "") : null;
      if (!format) return answer(404, { error: { message: "This stand-in answers POST to /chat/completions, /messages, /models/<id>:generateContent, /models/<id>:streamGenerateContent and /responses." } });
      const asked = read(format, request.url ?? "", request.headers, obj(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
      const stamp = new Date().toLocaleTimeString("en-GB");
      if (asked.key !== KEY) {
        console.log(`${stamp}  ${NAMES[format]}: refused, wrong key`);
        const no = refusal(format, "key", asked.key);
        return answer(no.status, no.body, no.headers);
      }
      if (asked.model === "stub-bad-setting") {
        console.log(`${stamp}  ${NAMES[format]}: refused, as asked by the model id`);
        const no = refusal(format, "setting", "");
        return answer(no.status, no.body, no.headers);
      }
      const { step, turn } = stepOf(asked);
      const turns: Turn[] = asked.messages.map((message) => ({ role: message.role, parts: [{ type: "text", text: message.text }] }));
      const ask: ModelRequest = { system: asked.system, turns, json: true, label: step, meta: { runId: "stub", taskId: `${Date.now()}`, step, turn } };
      const modelId = asked.model.startsWith("mock") ? asked.model : "mock";
      const reply = await createMockClient({ api: "mock", baseUrl: "", modelId, settings: DEFAULT_SETTINGS }, () => "").call(ask);
      const pictures = asked.messages.reduce((n, message) => n + message.pictures, 0);
      console.log(`${stamp}  ${NAMES[format]}${asked.stream ? ", streamed" : ""}: ${step}${turn > 1 ? ` (turn ${turn})` : ""}: ${asked.messages.length} message(s), ${pictures} picture(s) in, ${reply.text.length} characters out, stop "${reply.stop}"`);
      send(response, asked, reply);
    })().catch((error: unknown) => {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: error instanceof Error ? error.message : String(error) } }));
    });
  });
});

server.listen(PORT, "127.0.0.1", () => {
  const base = `http://127.0.0.1:${PORT}`;
  console.log("Stand-in API. Base URLs to enter in the run form:");
  console.log(`  OpenAI-compatible    ${base}/v1`);
  console.log(`  Anthropic Messages   ${base}/anthropic/v1`);
  console.log(`  Gemini               ${base}/gemini/v1beta`);
  console.log(`  OpenAI Responses     ${base}/openai/v1`);
  console.log(`Key to enter in the run form: ${KEY}`);
  console.log("This is not a real model. Its replies are the mock model's fixed replies.");
});
