import { Hono } from "hono";
import type { WorkerEnv } from "../env.js";
import type { PrismaClient } from "@prisma/client";
import { prismaFromRequest } from "../prisma.js";
import { requireAuth } from "../middleware/requireAuth.js";
import {
  boardPayloadSchema,
  defaultBoardPayload,
  sanitizeBoardPayloadLinks,
} from "../boardPayload.js";
import type { HonoBindings } from "../types.js";

const MAX_BOARD_PUT_BYTES = 900_000;

export const boardRoutes = new Hono<{
  Bindings: HonoBindings;
  Variables: { workerEnv: WorkerEnv; prisma?: PrismaClient; userId?: string; userEmail?: string };
}>()
  .get("/", requireAuth, async (c) => {
    const workerEnv = c.get("workerEnv");
    const prisma = prismaFromRequest(c);
    const userId = c.get("userId");
    if (!userId) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    const row = await prisma.userBoard.findUnique({
      where: { userId },
      select: { payload: true, updatedAt: true },
    });
    if (!row) {
      return c.json({ board: defaultBoardPayload, updatedAt: null });
    }
    const parsed = boardPayloadSchema.safeParse(row.payload);
    const board = parsed.success
      ? sanitizeBoardPayloadLinks(parsed.data)
      : defaultBoardPayload;
    return c.json({
      board,
      updatedAt: row.updatedAt.toISOString(),
    });
  })

  .put("/", requireAuth, async (c) => {
    const workerEnv = c.get("workerEnv");
    const prisma = prismaFromRequest(c);
    const userId = c.get("userId");
    if (!userId) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    const len = c.req.header("content-length");
    if (len) {
      const n = parseInt(len, 10);
      if (Number.isFinite(n) && n > MAX_BOARD_PUT_BYTES) {
        return c.json({ error: "Board payload too large" }, 413);
      }
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON" }, 400);
    }
    const parsed = boardPayloadSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "Validation failed", details: parsed.error.flatten() }, 400);
    }
    const sanitized = sanitizeBoardPayloadLinks(parsed.data);
    const payloadObj = sanitized as object;

    const baseHeader = c.req.header("X-Board-Base-Updated-At")?.trim();
    const existing = await prisma.userBoard.findUnique({
      where: { userId },
      select: { updatedAt: true, payload: true },
    });

    if (!existing) {
      await prisma.userBoard.create({
        data: { userId, payload: payloadObj },
      });
      const row = await prisma.userBoard.findUnique({
        where: { userId },
        select: { updatedAt: true },
      });
      return c.json({
        ok: true,
        updatedAt: row?.updatedAt.toISOString() ?? new Date().toISOString(),
      });
    }

    if (baseHeader) {
      const baseMs = Date.parse(baseHeader);
      if (!Number.isFinite(baseMs)) {
        return c.json({ error: "Invalid X-Board-Base-Updated-At header" }, 400);
      }
      if (existing.updatedAt.getTime() !== baseMs) {
        const prevParsed = boardPayloadSchema.safeParse(existing.payload);
        const board = prevParsed.success
          ? sanitizeBoardPayloadLinks(prevParsed.data)
          : defaultBoardPayload;
        return c.json(
          {
            error: "Board was modified elsewhere",
            board,
            updatedAt: existing.updatedAt.toISOString(),
          },
          409,
        );
      }
      // `update()` starts an interactive transaction in Prisma 6 — unsupported by PrismaNeonHTTP.
      // Use `updateMany` (single statement) and bump `updatedAt` manually (`updateMany` skips @updatedAt).
      const now = new Date();
      const updated = await prisma.userBoard.updateMany({
        where: {
          userId,
          updatedAt: existing.updatedAt,
        },
        data: { payload: payloadObj, updatedAt: now },
      });
      if (updated.count === 0) {
        const again = await prisma.userBoard.findUnique({
          where: { userId },
          select: { updatedAt: true, payload: true },
        });
        if (!again) {
          return c.json({ error: "Board not found" }, 404);
        }
        const prevParsed = boardPayloadSchema.safeParse(again.payload);
        const board = prevParsed.success
          ? sanitizeBoardPayloadLinks(prevParsed.data)
          : defaultBoardPayload;
        return c.json(
          {
            error: "Board was modified elsewhere",
            board,
            updatedAt: again.updatedAt.toISOString(),
          },
          409,
        );
      }
    } else {
      const now = new Date();
      const n = await prisma.userBoard.updateMany({
        where: { userId },
        data: { payload: payloadObj, updatedAt: now },
      });
      if (n.count === 0) {
        return c.json({ error: "Board not found" }, 404);
      }
    }

    const row = await prisma.userBoard.findUnique({
      where: { userId },
      select: { updatedAt: true },
    });
    return c.json({
      ok: true,
      updatedAt: row?.updatedAt.toISOString() ?? new Date().toISOString(),
    });
  });
