import type { PrismaClient } from "@prisma/client";

/** Cap concurrent refresh sessions per user (multi-device) while bounding table growth. */
const MAX_ACTIVE_REFRESH_SESSIONS = 24;

export async function pruneRefreshSessions(prisma: PrismaClient, userId: string): Promise<void> {
  const now = new Date();
  await prisma.refreshToken.deleteMany({
    where: { userId, expiresAt: { lte: now } },
  });
  const alive = await prisma.refreshToken.findMany({
    where: { userId, expiresAt: { gt: now } },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });
  if (alive.length <= MAX_ACTIVE_REFRESH_SESSIONS) return;
  const dropIds = alive
    .slice(0, alive.length - MAX_ACTIVE_REFRESH_SESSIONS)
    .map((r) => r.id);
  if (dropIds.length) {
    await prisma.refreshToken.deleteMany({ where: { id: { in: dropIds } } });
  }
}
