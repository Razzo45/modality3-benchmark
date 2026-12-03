/**
 * One POST to a model's API with no time limit of its own.
 *
 * Node's built-in fetch gives up when 300 seconds pass before the first byte of an answer,
 * and again when 300 seconds pass between two pieces of one. A model that thinks for longer
 * than that before it writes sends nothing in the meantime, so fetch ended such a call as
 * "Headers Timeout Error" long before the time limit set for the run. This sends the same
 * request over node:https, which has no such limit. The run's own time limit per call, given
 * as the signal, is then the only one.
 */
import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";

export function longPost(url: string, init: { headers: Record<string, string>; body: string; signal: AbortSignal }): Promise<Response> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const lib = target.protocol === "http:" ? http : https;
    const request = lib.request(
      target,
      // A connection of its own per call: a call can last many minutes, and a kept connection that went stale would fail the next one.
      { method: "POST", agent: false, headers: { ...init.headers, "content-length": String(Buffer.byteLength(init.body)) }, signal: init.signal },
      (answer) => {
        const headers = new Headers();
        for (const [name, value] of Object.entries(answer.headers)) {
          for (const one of Array.isArray(value) ? value : value === undefined ? [] : [value]) headers.append(name, one);
        }
        const status = answer.statusCode ?? 0;
        if (status < 200 || status > 599) {
          answer.resume();
          reject(new Error(`the API answered with status ${status}`));
          return;
        }
        const empty = status === 204 || status === 205 || status === 304;
        if (empty) answer.resume();
        resolve(new Response(empty ? null : (Readable.toWeb(answer) as ReadableStream<Uint8Array>), { status, statusText: answer.statusMessage ?? "", headers }));
      },
    );
    request.on("error", reject);
    request.end(init.body);
  });
}
