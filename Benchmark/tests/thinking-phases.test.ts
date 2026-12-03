// The run's two thinking settings: one for planning calls, one for building calls.
import { describe, expect, it } from "vitest";
import { buildAnthropicBody } from "@/providers/anthropic";
import { buildGeminiBody } from "@/providers/gemini";
import { buildBody } from "@/providers/openaiCompatible";
import { buildResponsesBody } from "@/providers/openaiResponses";
import { DEFAULT_SETTINGS, parseModelSpec, type ApiKind, type ModelRequest, type ModelSpec } from "@/providers";

const spec = (api: ApiKind, more: Partial<ModelSpec["settings"]> = {}): ModelSpec => ({ api, baseUrl: "https://example.test/v1", modelId: "m", settings: { ...DEFAULT_SETTINGS, planThinking: "medium", buildThinking: "low", ...more } });
const request = (phase?: "plan" | "build"): ModelRequest => ({ system: "Reply in JSON.", turns: [{ role: "user", parts: [{ type: "text", text: "hello" }] }], json: true, label: "x", meta: { runId: "r", taskId: "t", step: "program", turn: 1 }, ...(phase ? { phase } : {}) });
type Body = Record<string, any>;

describe("thinking by kind of call", () => {
  it("sends Gemini the thinking level in capitals: MEDIUM to plan, LOW to build", () => {
    expect((buildGeminiBody(spec("gemini"), request("plan")) as Body).generationConfig.thinkingConfig).toEqual({ thinkingLevel: "MEDIUM" });
    expect((buildGeminiBody(spec("gemini"), request("build")) as Body).generationConfig.thinkingConfig).toEqual({ thinkingLevel: "LOW" });
  });

  it("sends the other three APIs the effort in small letters", () => {
    expect((buildBody(spec("openai-compatible"), request("build")) as Body).reasoning_effort).toBe("low");
    expect((buildResponsesBody(spec("openai-responses"), request("plan")) as Body).reasoning).toEqual({ effort: "medium" });
    expect((buildAnthropicBody(spec("anthropic"), request("build")) as Body).output_config).toEqual({ effort: "low" });
  });

  it("sends nothing when the box was left empty, and nothing for a call of no kind", () => {
    const empty = spec("gemini", { planThinking: null, buildThinking: null });
    expect((buildGeminiBody(empty, request("build")) as Body).generationConfig.thinkingConfig).toBeUndefined();
    expect((buildGeminiBody(spec("gemini"), request()) as Body).generationConfig.thinkingConfig).toBeUndefined();
    expect((buildBody(spec("openai-compatible", { buildThinking: null }), request("build")) as Body).reasoning_effort).toBeUndefined();
  });

  it("keeps the two settings when the run form sends them, and reads an empty box as none", () => {
    const parsed = parseModelSpec({ api: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta", modelId: "m", settings: { maxOutputTokens: 65536, planThinking: "medium", buildThinking: "" } });
    expect(parsed.settings.planThinking).toBe("medium");
    expect(parsed.settings.buildThinking).toBeNull();
  });
});
