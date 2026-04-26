import type { PrismaClient } from "@prisma/client";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { parseWorkerEnv } from "./env.js";
import type { WorkerEnv } from "./env.js";
import { authRoutes } from "./routes/auth.js";
import { boardRoutes } from "./routes/board.js";
import { createPrismaClient } from "./prisma.js";
import type { HonoBindings } from "./types.js";

const app = new Hono<{
  Bindings: HonoBindings;
  Variables: { workerEnv: WorkerEnv; prisma?: PrismaClient };
}>();

app.onError((err, c) => {
  // Always log for `wrangler tail` / dashboard — client still gets a generic body.
  console.error("[api] unhandled error", err);
  const workerEnv = c.get("workerEnv");
  if (workerEnv?.NODE_ENV === "development") {
    return c.json(
      {
        error: "Internal server error",
        debug: err instanceof Error ? err.message : String(err),
      },
      500,
    );
  }
  return c.json({ error: "Internal server error" }, 500);
});

app.use(async (c, next) => {
  const b = c.env as HonoBindings;
  try {
    const workerEnv = parseWorkerEnv({
      NODE_ENV: b.NODE_ENV ?? "development",
      DATABASE_URL: b.DATABASE_URL,
      JWT_SECRET: b.JWT_SECRET,
      CORS_ORIGIN: b.CORS_ORIGIN,
      JWT_ACCESS_EXPIRES: b.JWT_ACCESS_EXPIRES,
      GOOGLE_CLIENT_IDS: b.GOOGLE_CLIENT_IDS,
      APPLE_CLIENT_IDS: b.APPLE_CLIENT_IDS,
    });
    c.set("workerEnv", workerEnv);
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Invalid configuration";
    console.error("[api] parseWorkerEnv failed (503):", msg);
    const isProd = (b.NODE_ENV ?? "development") === "production";
    if (isProd) {
      return c.json(
        {
          error:
            "The API is not fully configured. Set Cloudflare Worker secrets DATABASE_URL and JWT_SECRET (npx wrangler secret put from cloudflare_backend/), then redeploy. See cloudflare_backend/README.md.",
          code: "MISCONFIGURED",
        },
        503,
      );
    }
    return c.json({ error: msg, code: "MISCONFIGURED" }, 503);
  }
  await next();
});

app.use(
  "*",
  cors({
    origin(origin, c) {
      const workerEnv = c.get("workerEnv");
      const corsOrigins = workerEnv.CORS_ORIGIN?.split(",")
        .map((s: string) => s.trim())
        .filter(Boolean);
      if (corsOrigins && corsOrigins.length > 0) {
        if (!origin) return true;
        return corsOrigins.includes(origin);
      }
      return workerEnv.NODE_ENV === "production" ? false : true;
    },
    allowHeaders: ["Authorization", "Content-Type", "Accept"],
    exposeHeaders: ["Content-Length"],
    maxAge: 600,
  }),
);

/**
 * Neon `Pool` WebSockets are request-scoped on Cloudflare Workers (no cross-request I/O).
 * Skip OPTIONS so CORS preflight does not open a DB connection.
 */
app.use("/api/*", async (c, next) => {
  if (c.req.method === "OPTIONS") {
    await next();
    return;
  }
  const workerEnv = c.get("workerEnv");
  const prisma = createPrismaClient(workerEnv.DATABASE_URL);
  c.set("prisma", prisma);
  try {
    await next();
  } finally {
    const done = prisma.$disconnect().catch(() => {});
    const ec = c.executionCtx;
    if (ec?.waitUntil) {
      ec.waitUntil(done);
    } else {
      void done;
    }
  }
});

app.get("/health", (c) => {
  return c.json({ ok: true, service: "hrt-calendar-api", runtime: "cloudflare-worker" });
});

app.route("/api/auth", authRoutes);
app.route("/api/board", boardRoutes);

app.notFound((c) =>
  c.json(
    {
      error: "Not found",
      path: c.req.path,
      hint: "Auth routes are under /api (e.g. POST /api/auth/apple). If the path looks wrong, check EXPO_PUBLIC_API_URL ends with /api.",
    },
    404,
  ),
);

export default app;
