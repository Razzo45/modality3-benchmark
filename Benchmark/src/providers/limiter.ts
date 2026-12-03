/**
 * Slows calls to one host when that host says there are too many.
 *
 * A call takes a slot, up to the calls-at-once ceiling. After a "too many requests"
 * reply the next call to that host waits, and the wait doubles if it happens again.
 * A call that gets through halves the extra wait. The mock model and this machine's
 * own test servers are not limited.
 */
import { callsAtOnce } from "@/config";
import { sleep } from "@/util";

export interface RateLimiter {
  acquire(key: string, signal?: AbortSignal): Promise<void>;
  release(key: string): void;
  penalize(key: string, retryAfterMs?: number): void;
  noteSuccess(key: string): void;
  paceMs(key: string): number;
}

export function createLimiter(opts: { maxInFlight: number; now?: () => number; wait?: (ms: number, signal?: AbortSignal) => Promise<void> }): RateLimiter {
  const now = opts.now ?? (() => Date.now());
  const wait = opts.wait ?? sleep;
  const maxInFlight = Math.max(1, opts.maxInFlight);
  const inFlight = new Map<string, number>();
  const nextAt = new Map<string, number>();
  const pace = new Map<string, number>();

  return {
    async acquire(key, signal) {
      for (;;) {
        if (signal?.aborted) throw signal.reason;
        const hold = Math.max(0, (nextAt.get(key) ?? 0) - now());
        const full = (inFlight.get(key) ?? 0) >= maxInFlight;
        if (hold <= 0 && !full) {
          inFlight.set(key, (inFlight.get(key) ?? 0) + 1);
          return;
        }
        await wait(Math.max(hold, 20), signal);
      }
    },
    release(key) {
      inFlight.set(key, Math.max(0, (inFlight.get(key) ?? 1) - 1));
    },
    penalize(key, retryAfterMs) {
      const grown = Math.min(120_000, Math.max(retryAfterMs ?? 0, (pace.get(key) ?? 250) * 2));
      pace.set(key, grown);
      nextAt.set(key, Math.max(nextAt.get(key) ?? 0, now() + grown));
    },
    noteSuccess(key) {
      const current = pace.get(key) ?? 0;
      if (current < 250) return;
      const eased = Math.floor(current / 2);
      if (eased < 250) pace.delete(key);
      else pace.set(key, eased);
    },
    paceMs(key) {
      return pace.get(key) ?? 0;
    },
  };
}

const LOCAL = /^(127\.0\.0\.1|localhost)(:\d+)?$/i;
let shared: RateLimiter | null = null;

/** The process-wide limiter, or null for this machine and for tests that opt out. */
export function limiterFor(host: string): RateLimiter | null {
  if (LOCAL.test(host) || process.env.BENCH_NO_LIMITER === "1") return null;
  if (!shared) shared = createLimiter({ maxInFlight: callsAtOnce() });
  return shared;
}
