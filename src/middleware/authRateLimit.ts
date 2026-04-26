import { createMiddleware } from "hono/factory";
import type { WorkerEnv } from "../env.js";
import type { HonoBindings } from "../types.js";

type Bucket = { resetAt: number; count: number };

const buckets = new Map<string, Bucket>();
const BUCKET_TTL_MS = 60_000;
const MAX_BUCKETS = 50_000;

function clientKey(c: { req: { header: (n: string) => string | undefined } }): string {
  const cf = c.req.header("cf-connecting-ip");
  if (cf?.trim()) return `ip:${cf.trim()}`;
  const xff = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
  if (xff) return `xff:${xff}`;
  return "unknown";
}

function pruneBuckets(): void {
  if (buckets.size <= MAX_BUCKETS) return;
  const now = Date.now();
  for (const [k, b] of buckets) {
    if (b.resetAt < now) buckets.delete(k);
  }
  if (buckets.size <= MAX_BUCKETS) return;
  const keys = [...buckets.keys()].slice(0, buckets.size - MAX_BUCKETS + 1000);
  for (const k of keys) buckets.delete(k);
}

/**
 * Per-isolate sliding window limiter (best-effort). Pair with Cloudflare dashboard
 * rate rules in production for cross-pop coverage.
 * `routeKey` isolates counters per auth endpoint.
 */
export function authRateLimit(routeKey: string, maxPerWindow: number) {
  return createMiddleware<{
    Bindings: HonoBindings;
    Variables: { workerEnv: WorkerEnv };
  }>(async (c, next) => {
    const key = `${routeKey}:${clientKey(c)}`;
    const now = Date.now();
    pruneBuckets();
    let b = buckets.get(key);
    if (!b || b.resetAt < now) {
      b = { resetAt: now + BUCKET_TTL_MS, count: 0 };
      buckets.set(key, b);
    }
    if (b.count >= maxPerWindow) {
      return c.json({ error: "Too many requests. Try again shortly." }, 429);
    }
    b.count += 1;
    await next();
  });
}
