// The Gemini adapter's use of Google's File API, against a small local server that answers the way
// Google documents: an upload answers {"file": {...}}, asking about a file answers the file itself.
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createClient, DEFAULT_SETTINGS, type ModelRequest, type ModelSpec, type Part } from "@/providers";

let server: http.Server;
let baseUrl = "";
let origin = "";
let asked = 0;
let fate: "ACTIVE" | "FAILED" = "ACTIVE";
let gone = false;
const uploads: { name: string; bytes: number; mime: string }[] = [];
const sent: Record<string, any>[] = [];

beforeAll(async () => {
  process.env.BENCH_CACHE_DIR = path.join(process.cwd(), ".test-tmp", "gemini-files", String(Date.now()));
  server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (piece) => chunks.push(piece));
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      const url = request.url ?? "";
      const json = (value: unknown, headers: Record<string, string> = {}) => {
        response.writeHead(200, { "content-type": "application/json", ...headers });
        response.end(JSON.stringify(value));
      };
      if (url === "/upload/v1beta/files") return json({}, { "x-goog-upload-url": `${origin}/session/${uploads.length + 1}` });
      if (url.startsWith("/session/")) {
        const n = uploads.length + 1;
        uploads.push({ name: `files/f${n}`, bytes: body.length, mime: String(request.headers["content-type"]) });
        // A video is not ready at once.
        return json({ file: { name: `files/f${n}`, uri: `${origin}/v1beta/files/f${n}`, state: String(request.headers["content-type"]).startsWith("video/") ? "PROCESSING" : "ACTIVE" } });
      }
      if (url.startsWith("/v1beta/files/")) {
        asked += 1;
        // Only the first upload is gone; a file uploaded after it answers as usual.
        if (gone && url.endsWith("/files/f1")) {
          response.writeHead(404, { "content-type": "application/json" });
          return response.end(JSON.stringify({ error: { message: "File not found" } }));
        }
        const name = url.slice("/v1beta/".length);
        // Asked twice before it is ready. The answer is the file itself, with no wrapper.
        if (asked < 2) return json({ name, state: "PROCESSING" });
        return json(fate === "FAILED" ? { name, state: "FAILED", error: { message: "unsupported codec" } } : { name, uri: `${origin}/v1beta/${name}`, state: "ACTIVE" });
      }
      sent.push(JSON.parse(body.toString()));
      return json({ candidates: [{ content: { parts: [{ text: "{}" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  baseUrl = `${origin}/v1beta`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  asked = 0;
  fate = "ACTIVE";
  gone = false;
  uploads.length = 0;
  sent.length = 0;
});

const spec = (): ModelSpec => ({ api: "gemini", baseUrl, modelId: "m", settings: { ...DEFAULT_SETTINGS, stream: false, retries: 0 } });
const request = (parts: Part[]): ModelRequest => ({ system: "s", turns: [{ role: "user", parts }], json: true, label: "x", meta: { runId: "r", taskId: "t", step: "criteria", turn: 0 } });
const picture = (megabytes: number, label: string, fill: string): Part => ({ type: "image", mime: "image/png", data: fill.repeat(megabytes * 1024 * 1024), label });
const partsOf = () => sent[0]!.contents[0].parts as Record<string, any>[];

describe("large files and pictures sent to Gemini", () => {
  it("keeps a small request as it is, with nothing uploaded", async () => {
    await createClient(spec(), () => "k").call(request([{ type: "text", text: "hi" }, picture(1, "small.png", "A")]));
    expect(uploads.length).toBe(0);
    expect(partsOf().filter((part) => part.inlineData).length).toBe(1);
  });

  it("uploads attached pictures that together pass the 20 MB limit, largest first, until the rest fits", async () => {
    // 12 MB + 9 MB + 2 MB of pictures: over the limit together, though each is under it.
    await createClient(spec(), () => "k").call(request([{ type: "text", text: "task" }, picture(9, "nine.png", "B"), picture(12, "twelve.png", "C"), picture(2, "two.png", "D")]));
    expect(uploads.map((file) => file.mime)).toEqual(["image/png"]);
    const parts = partsOf();
    expect(parts.filter((part) => part.fileData).map((part) => part.fileData.fileUri)).toEqual([`${origin}/v1beta/files/f1`]);
    expect(parts.filter((part) => part.inlineData).length).toBe(2);
    // The request that went out is under the limit.
    expect(JSON.stringify(sent[0]).length).toBeLessThan(20 * 1024 * 1024);
  });

  it("waits for an uploaded video to be ready and reads the answer, which is the file itself", async () => {
    const video: Part = { type: "file", mime: "video/quicktime", filename: "MVI_8905.mov", label: "MVI_8905.mov", bytes: 30 * 1024 * 1024, data: "E".repeat(30 * 1024 * 1024) };
    await createClient(spec(), () => "k").call(request([{ type: "text", text: "task" }, video]));
    expect(asked).toBe(2);
    expect(partsOf().find((part) => part.fileData)!.fileData).toEqual({ mimeType: "video/quicktime", fileUri: `${origin}/v1beta/files/f1` });
  }, 30_000);

  it("always uploads a video or a sound, however small the request, as gdp does", async () => {
    asked = 5;
    const clip: Part = { type: "file", mime: "video/mp4", filename: "short.mp4", label: "short.mp4", bytes: 3000, data: "G".repeat(4000) };
    const sound: Part = { type: "file", mime: "audio/mpeg", filename: "voice.mp3", label: "voice.mp3", bytes: 3000, data: "H".repeat(4000) };
    await createClient(spec(), () => "k").call(request([{ type: "text", text: "task" }, clip, sound, picture(1, "small.png", "I")]));
    expect(uploads.map((file) => file.mime).sort()).toEqual(["audio/mpeg", "video/mp4"]);
    expect(partsOf().filter((part) => part.inlineData).length).toBe(1);
  });

  it("uploads a PDF over 2 MB and keeps a smaller one inside the request", async () => {
    const pdf = (megabytes: number, name: string, fill: string): Part => ({ type: "file", mime: "application/pdf", filename: name, label: name, bytes: megabytes * 1024 * 1024, data: fill.repeat(Math.ceil((megabytes * 1024 * 1024 * 4) / 3)) });
    await createClient(spec(), () => "k").call(request([{ type: "text", text: "task" }, pdf(3, "big.pdf", "J"), pdf(1, "small.pdf", "K")]));
    expect(uploads.length).toBe(1);
    expect(partsOf().filter((part) => part.inlineData).length).toBe(1);
  });

  it("makes one upload when several calls need the same file at once", async () => {
    asked = 5;
    const clip = (): Part => ({ type: "file", mime: "video/mp4", filename: "same.mp4", label: "same.mp4", bytes: 3000, data: "L".repeat(4000) });
    const client = createClient(spec(), () => "k");
    await Promise.all([client.call(request([clip()])), client.call(request([clip()])), client.call(request([clip()]))]);
    expect(uploads.length).toBe(1);
    expect(sent.length).toBe(3);
  });

  it("asks Google whether a stored address still works, and uploads again when the file is gone", async () => {
    asked = 5;
    const clip = (): Part => ({ type: "file", mime: "video/mp4", filename: "kept.mp4", label: "kept.mp4", bytes: 3000, data: "M".repeat(4000) });
    await createClient(spec(), () => "k").call(request([clip()]));
    expect(uploads.length).toBe(1);
    // A new process: the address is in the cache file, and nothing in memory says it was confirmed.
    vi.resetModules();
    const fresh = await import("@/providers");
    await fresh.createClient(spec(), () => "k").call(request([clip()]));
    expect(uploads.length).toBe(1);
    vi.resetModules();
    const later = await import("@/providers");
    gone = true;
    await later.createClient(spec(), () => "k").call(request([clip()]));
    expect(uploads.length).toBe(2);
    expect(sent[2]!.contents[0].parts.find((part: Record<string, any>) => part.fileData).fileData.fileUri).toBe(`${origin}/v1beta/files/f2`);
  });

  it("says what Google said when it cannot use a file", async () => {
    fate = "FAILED";
    const video: Part = { type: "file", mime: "video/quicktime", filename: "odd.mov", label: "odd.mov", bytes: 30 * 1024 * 1024, data: "F".repeat(30 * 1024 * 1024) };
    await expect(createClient(spec(), () => "k").call(request([{ type: "text", text: "task" }, video]))).rejects.toThrow(/did not accept odd\.mov \(state FAILED\): unsupported codec/);
  }, 30_000);
});
