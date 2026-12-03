/**
 * Small helpers for the API routes. The app is for one person on one machine: it
 * listens on 127.0.0.1 only, and a request that changes anything must come from
 * the app's own pages.
 */
import { scrub } from "@/providers/secrets";

export function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

export function fail(error: unknown, status = 400): Response {
  return json({ error: scrub(error instanceof Error ? error.message : String(error)) }, status);
}

const LOCAL_HOST = /^(127\.0\.0\.1|localhost)(:\d+)?$/i;

/**
 * Refuses a request that another website's page could have sent. The Host must be
 * this machine (so a rebinding DNS name is refused), an Origin, when present, must
 * be the same host, and the body must be JSON (which a cross-site form cannot send).
 */
export function refuseForeign(request: Request): Response | null {
  const host = request.headers.get("host") ?? "";
  if (!LOCAL_HOST.test(host)) return json({ error: "This app answers on 127.0.0.1 only." }, 403);
  const origin = request.headers.get("origin");
  if (origin) {
    let originHost = "";
    try {
      originHost = new URL(origin).host;
    } catch {
      /* refused below */
    }
    if (originHost !== host) return json({ error: "The request did not come from this app's own page." }, 403);
  }
  if (request.method !== "GET" && !(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return json({ error: "Send JSON." }, 415);
  }
  return null;
}
