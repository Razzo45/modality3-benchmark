// The tested model is sent a file as itself when its API accepts the type.
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { buildAnthropicBody } from "@/providers/anthropic";
import { buildGeminiBody } from "@/providers/gemini";
import { acceptedFor, fitParts, fitsFile } from "@/providers/limits";
import { buildBody } from "@/providers/openaiCompatible";
import { buildResponsesBody } from "@/providers/openaiResponses";
import { DEFAULT_SETTINGS, type ModelRequest, type ModelSpec, type Part } from "@/providers/types";
import { prepareFile } from "@/views/prepare";

const spec = (api: ModelSpec["api"], baseUrl = "https://example.test/v1"): ModelSpec => ({ api, baseUrl, modelId: "m", settings: DEFAULT_SETTINGS });
const request = (parts: Part[]): ModelRequest => ({ system: "Reply with JSON only", turns: [{ role: "user", parts }], json: true, label: "t", meta: { runId: "r", taskId: "t", step: "plan", turn: 1 } });
const file = (mime: string, filename: string): Part => ({ type: "file", mime, filename, label: filename, bytes: 5, data: Buffer.from("hello").toString("base64") });

describe("what each API is sent", () => {
  it("comes from the API's documentation, and is not guessed for a generic endpoint", () => {
    expect(acceptedFor("anthropic")).toMatchObject({ image: true, pdf: true, video: false, audio: false, office: false });
    expect(acceptedFor("gemini")).toMatchObject({ image: true, pdf: true, video: true, audio: true, office: false });
    expect(acceptedFor("openai-responses")).toMatchObject({ pdf: true, office: true, officeTextOnly: true, video: false });
    expect(acceptedFor("mock")).toMatchObject({ video: true, office: true });
    expect(acceptedFor("openai-compatible")).toBeNull();
    expect(fitsFile(100 * 1024 * 1024, acceptedFor("anthropic")!)).toBe(false);
    expect(fitsFile(1024, acceptedFor("anthropic")!)).toBe(true);
  });

  it("sends a PDF as a document to Anthropic and as a file elsewhere", () => {
    const pdf = file("application/pdf", "panel.pdf");
    expect(JSON.stringify(buildAnthropicBody(spec("anthropic"), request([pdf])))).toContain('"type":"document"');
    expect(JSON.stringify(buildGeminiBody(spec("gemini"), request([pdf])))).toContain('"inlineData"');
    const uploaded: Part = { type: "file", mime: "application/pdf", filename: "panel.pdf", label: "panel.pdf", bytes: 5, uri: "https://example.test/files/1" };
    expect(JSON.stringify(buildGeminiBody(spec("gemini"), request([uploaded])))).toContain("fileData");
    const chat = buildBody(spec("openai-compatible", "https://openrouter.ai/api/v1"), request([pdf]));
    expect(JSON.stringify(chat)).toContain('"type":"file"');
    expect(JSON.stringify(chat)).toContain('"engine":"native"');
    expect(JSON.stringify(buildBody(spec("openai-compatible"), request([pdf])))).not.toContain("file-parser");
    expect(JSON.stringify(buildResponsesBody(spec("openai-responses"), request([pdf])))).toContain("input_file");
    const video = file("video/mp4", "clip.mp4");
    expect(JSON.stringify(buildBody(spec("openai-compatible"), request([video])))).toContain("video_url");
  });

  it("drops pictures past the API's own count and says so", () => {
    const pictures: Part[] = [1, 2, 3].map((n) => ({ type: "image" as const, mime: "image/png", data: "aaaa", label: `p${n}` }));
    const out = fitParts(pictures, { ...acceptedFor("mock")!, maxImages: 2, requestBytes: null });
    expect(out.filter((part) => part.type === "image")).toHaveLength(2);
    expect(out.at(-1)).toMatchObject({ type: "text" });
    expect(JSON.stringify(out.at(-1))).toContain("p3");
  });

  it("attaches a PDF and a picture as themselves for a model whose API accepts them", async () => {
    const dir = path.join(process.cwd(), ".test-tmp", "send-files");
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const pdf = path.join(dir, "note.pdf");
    const png = path.join(dir, "dot.png");
    fs.writeFileSync(pdf, "%PDF-1.4 hello");
    const raw = await sharp({ create: { width: 20, height: 10, channels: 3, background: "#336699" } }).png().toBuffer();
    fs.writeFileSync(png, raw);
    const send = acceptedFor("gemini")!;
    const asPdf = await prepareFile({ id: "p", name: "note.pdf", absPath: pdf }, "ATTACHED FILE", "model", { send });
    const filePart = asPdf.parts.find((part) => typeof part !== "string" && part.kind === "file");
    expect(filePart).toMatchObject({ kind: "file", mime: "application/pdf", bytes: fs.statSync(pdf).size });
    expect(asPdf.parts.some((part) => typeof part !== "string" && part.kind === "inline")).toBe(false);
    const asPng = await prepareFile({ id: "i", name: "dot.png", absPath: png }, "ATTACHED FILE", "model", { send });
    const image = asPng.parts.find((part) => typeof part !== "string" && part.kind === "inline");
    expect(image && image.kind === "inline" ? Buffer.from(image.data, "base64").length : 0).toBe(raw.length);
    // The judge is not on this path: the same picture goes through the standard view.
    const judged = await prepareFile({ id: "i", name: "dot.png", absPath: png }, "CONSIDERED OUTPUT", "judge");
    expect(judged.parts.some((part) => typeof part === "string" && part.includes("at its own size"))).toBe(false);
  });
});
