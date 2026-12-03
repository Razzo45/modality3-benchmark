// The one POST every adapter makes. It must outlast a long silence, which the built-in fetch does not.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { longPost } from "@/providers/longPost";

let server: http.Server;
let base = "";

beforeAll(async () => {
  server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      if (request.url === "/sse") {
        response.writeHead(200, { "content-type": "text/event-stream", "x-request-id": "abc" });
        response.write("data: one\n\n");
        setTimeout(() => response.end("data: two\n\n"), 300);
      } else if (request.url === "/refused") {
        response.writeHead(429, { "retry-after": "7", "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "slow down" } }));
      } else if (request.url === "/silent") {
        // Never answers: only the caller's own limit ends this.
      } else {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ got: body, key: request.headers["x-key"] }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

const post = (path: string, signal = new AbortController().signal) => longPost(`${base}${path}`, { headers: { "content-type": "application/json", "x-key": "k" }, body: JSON.stringify({ text: "h\u00e9llo" }), signal });

describe("the POST to a model's API", () => {
  it("sends the body and headers and returns a standard Response", async () => {
    const response = await post("/json");
    expect(response.ok).toBe(true);
    expect(await response.json()).toEqual({ got: '{"text":"h\u00e9llo"}', key: "k" });
  });

  it("hands a streamed answer over piece by piece, with its headers", async () => {
    const response = await post("/sse");
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(response.headers.get("x-request-id")).toBe("abc");
    expect(await response.text()).toBe("data: one\n\ndata: two\n\n");
  });

  it("returns an error answer as it is, for the adapter to read", async () => {
    const response = await post("/refused");
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("7");
    expect(await response.json()).toEqual({ error: { message: "slow down" } });
  });

  it("is ended by the caller's limit and by nothing else", async () => {
    const limit = new AbortController();
    const reason = new Error("the run's own limit");
    setTimeout(() => limit.abort(reason), 400);
    await expect(post("/silent", limit.signal)).rejects.toThrow();
    expect(limit.signal.reason).toBe(reason);
  });
});
