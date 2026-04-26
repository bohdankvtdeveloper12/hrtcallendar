import { PrismaNeon } from "@prisma/adapter-neon";
import { PrismaClient } from "@prisma/client";

/**
 * One **WebSocket** `Pool` per PrismaClient. Cloudflare Workers forbid reusing that I/O across
 * requests, so callers must create a client per request and `waitUntil($disconnect())` (see `index.ts`).
 */
export function createPrismaClient(databaseUrl: string): PrismaClient {
  return new PrismaClient({
    adapter: new PrismaNeon({ connectionString: databaseUrl }),
  });
}

/** Routes under `/api/*` must run after the prisma middleware in `index.ts`. */
export function prismaFromRequest(c: { get(key: "prisma"): PrismaClient | undefined }): PrismaClient {
  const p = c.get("prisma");
  if (!p) {
    throw new Error("Missing prisma on request context (expected /api/* after prisma middleware)");
  }
  return p;
}
