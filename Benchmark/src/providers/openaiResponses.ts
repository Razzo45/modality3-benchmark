/**
 * Adapter for OpenAI's Responses API.
 *
 * Built from OpenAI's public API reference as read on 26 November 2026, checked
 * against a stand-in that speaks the same format, and run live through OpenRouter's
 * Responses endpoint with an OpenAI model. Not yet called at api.openai.com itself.
 *
 *   POST {base}/responses         base is https://api.openai.com/v1 unless changed
 *   Authorization: Bearer <key>
 *
 * The whole conversation is sent on every call and nothing is carried over on
 * OpenAI's side. Unless the run form says otherwise, store: false is sent, so
 * OpenAI does not keep the response either.
 */
import fs from "node:fs";
import { createHttpClient, fileRef, mergeExtra, num, obj, pictureLeftOut, pictureRef, settingsOf, str, WireFailure, type Collected, type Wire } from "./http";
import { openAiError, openAiKind } from "./openaiCompatible";
import { stageByFileId } from "./fileUploads";
import type { FilePart, ModelClient, ModelRequest, ModelSpec, StopReason } from "./types";

const MB = 1024 * 1024;

type InputPart =
  | { type: "input_text"; text: string }
  | { type: "input_image"; image_url: string }
  | { type: "input_image"; file_id: string }
  | { type: "input_file"; filename: string; file_data: string }
  | { type: "input_file"; file_id: string };

function fileData(part: FilePart, forRecord: boolean): string {
  if (forRecord) return fileRef(part);
  const data = part.data ?? (part.path ? fs.readFileSync(part.path).toString("base64") : "");
  return `data:${part.mime};base64,${data}`;
}

const NAMES_JSON = /json/i;

export function buildResponsesBody(spec: ModelSpec, request: ModelRequest, forRecord = false): Record<string, unknown> {
  const s = settingsOf(spec, request);
  const input: Array<{ role: "user" | "assistant" | "system"; content: string | InputPart[] }> = [];
  for (const turn of request.turns) {
    if (turn.role === "assistant") {
      input.push({ role: "assistant", content: turn.parts.map((part) => (part.type === "text" ? part.text : "")).join("") });
      continue;
    }
    input.push({
      role: "user",
      content: turn.parts
        .filter((part) => part.type !== "text" || part.text)
        .map((part): InputPart => {
          if (part.type === "text") return { type: "input_text", text: part.text };
          // A file or picture uploaded to the Files API is named by its id.
          if (part.type === "file") return part.uri ? { type: "input_file", file_id: part.uri } : { type: "input_file", filename: part.filename, file_data: fileData(part, forRecord) };
          if (!s.sendImages) return { type: "input_text", text: pictureLeftOut(part) };
          if (part.uri) return { type: "input_image", file_id: part.uri };
          return { type: "input_image", image_url: forRecord ? pictureRef(part) : `data:${part.mime};base64,${part.data}` };
        }),
    });
  }
  // OpenAI refuses text.format json_object unless an input message holds the word "json",
  // and the instructions field does not count (seen in a live run, 26 November 2026).
  // So when only the instructions hold the word they travel as the first input message
  // instead, and when nothing holds it the JSON mode is left off for that call.
  const wantsJson = request.json && s.jsonMode;
  const inputNamesJson = request.turns.some((turn) => turn.parts.some((part) => part.type === "text" && NAMES_JSON.test(part.text)));
  const systemAsMessage = wantsJson && !inputNamesJson && NAMES_JSON.test(request.system);
  if (systemAsMessage) input.unshift({ role: "system", content: request.system });
  const text = {
    ...(wantsJson && (inputNamesJson || systemAsMessage) ? { format: { type: "json_object" } } : {}),
    ...(s.verbosity ? { verbosity: s.verbosity } : {}),
  };
  return mergeExtra(
    {
      model: spec.modelId,
      ...(request.system.trim() && !systemAsMessage ? { instructions: request.system } : {}),
      input,
      // Counts reasoning and visible text together.
      max_output_tokens: request.maxOutputTokens ?? s.maxOutputTokens,
      stream: s.stream,
      ...(s.storeResponse ? {} : { store: false }),
      ...(s.temperature !== null ? { temperature: s.temperature } : {}),
      ...(s.reasoningEffort ? { reasoning: { effort: s.reasoningEffort } } : {}),
      ...(Object.keys(text).length ? { text } : {}),
    },
    s.extraBody,
  );
}

/** The response object: whole when the reply is not streamed, and inside the last event when it is. */
function takeResponse(response: Record<string, unknown>, into: Collected): void {
  if (typeof response.model === "string") into.model = response.model;
  if (response.usage) into.usage = obj(response.usage);
  const status = str(response.status) ?? "";
  if (status === "failed" || response.error) {
    const inner = obj(response.error);
    const error = { message: str(inner.message) ?? "The API reported that the response failed.", type: typeof inner.type === "string" ? inner.type : null, code: str(inner.code) };
    throw new WireFailure(error.code === "rate_limit_exceeded" ? "rate_limit" : error.code === "server_error" ? "transport" : openAiKind(400, error), error);
  }
  if (!into.text && !into.refusal && Array.isArray(response.output)) {
    for (const item of response.output.map(obj)) {
      if (item.type !== "message" || !Array.isArray(item.content)) continue;
      for (const part of item.content.map(obj)) {
        if (part.type === "output_text" && typeof part.text === "string") into.text += part.text;
        else if (part.type === "refusal" && typeof part.refusal === "string") into.refusal += part.refusal;
      }
    }
  }
  const reason = str(obj(response.incomplete_details).reason);
  into.rawStop = status === "incomplete" && reason ? `incomplete: ${reason}` : status || null;
  into.done = status === "completed" || status === "incomplete";
}

function take(chunk: Record<string, unknown>, into: Collected): void {
  switch (chunk.type) {
    case "response.output_text.delta":
      if (typeof chunk.delta === "string") into.text += chunk.delta;
      return;
    case "response.refusal.delta":
      if (typeof chunk.delta === "string") into.refusal += chunk.delta;
      return;
    case "response.completed":
    case "response.incomplete":
    case "response.failed":
      takeResponse(obj(chunk.response), into);
      return;
    case "error": {
      const inner = Object.keys(obj(chunk.error)).length ? obj(chunk.error) : chunk;
      const error = { message: str(inner.message) ?? "The API reported an error.", type: typeof inner.type === "string" && inner.type !== "error" ? inner.type : null, code: str(inner.code) };
      throw new WireFailure(error.code === "rate_limit_exceeded" ? "rate_limit" : error.code === "server_error" ? "transport" : openAiKind(400, error), error);
    }
    default:
      if (chunk.object === "response") takeResponse(chunk, into);
  }
}

function finish(into: Collected): ReturnType<Wire["finish"]> {
  if (!into.done || into.rawStop === null) {
    throw new WireFailure("transport", { message: `The reply ended before the API said it was complete${into.rawStop ? ` (status "${into.rawStop}")` : ""}.`, type: null, code: null });
  }
  let stop: StopReason = "stop";
  if (into.rawStop === "incomplete: content_filter") stop = "refused";
  else if (into.rawStop.startsWith("incomplete")) stop = "length";
  else if (into.refusal && !into.text.trim()) stop = "refused";
  const u = into.usage ?? {};
  const inputTokens = num(u.input_tokens);
  const outputTokens = num(u.output_tokens);
  return {
    stop,
    usage: {
      inputTokens,
      outputTokens,
      reasoningTokens: num(obj(u.output_tokens_details).reasoning_tokens),
      cachedTokens: num(obj(u.input_tokens_details).cached_tokens),
      totalTokens: num(u.total_tokens) || inputTokens + outputTokens,
    },
    // OpenAI reports no cost. A reseller that speaks this format may (OpenRouter does).
    costUsd: typeof u.cost === "number" ? u.cost : null,
  };
}

export function createOpenAiResponsesClient(spec: ModelSpec, getKey: () => string): ModelClient {
  const stage = (request: ModelRequest) => stageByFileId("openai", spec, request, getKey, () => true);
  const http = createHttpClient(spec, getKey, {
    url: `${spec.baseUrl.replace(/\/+$/, "")}/responses`,
    headers: (key) => ({ authorization: `Bearer ${key}` }),
    body: (request, forRecord) => buildResponsesBody(spec, request, forRecord),
    limits: { requestBytes: 512 * MB, images: 1500, source: "OpenAI's documented limits for image input" },
    errorOf: openAiError,
    kindFor: openAiKind,
    take,
    finish,
  });
  return { spec, describe: (request) => http.describe(request), call: async (request) => http.call(await stage(request)), stage };
}
