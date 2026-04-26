import type { PrismaClient } from "@prisma/client";
import { createMiddleware } from "hono/factory";
import type { WorkerEnv } from "../env.js";
import { verifyAccessToken } from "../jwt.js";
import { prismaFromRequest } from "../prisma.js";
import type { HonoBindings } from "../types.js";

export const requireAuth = createMiddleware<{
  Bindings: HonoBindings;
  Variables: { workerEnv: WorkerEnv; prisma?: PrismaClient; userId?: string; userEmail?: string };
}>(async (c, next) => {
  const header = c.req.header("Authorization");
  const token = header?.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) {
    return c.json({ error: "Missing or invalid Authorization header" }, 401);
  }
  const workerEnv = c.get("workerEnv");
  const prisma = prismaFromRequest(c);
  try {
    const payload = await verifyAccessToken(workerEnv.JWT_SECRET, token);
    const user = await prisma.user.findUnique({
      where: { id: payload.sub },
      select: { id: true, email: true },
    });
    if (!user || user.email !== payload.email) {
      return c.json({ error: "Session expired" }, 401);
    }
    c.set("userId", user.id);
    c.set("userEmail", user.email);
    await next();
  } catch {
    return c.json({ error: "Invalid or expired token" }, 401);
  }
});
