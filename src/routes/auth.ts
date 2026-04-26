import { Prisma, type PrismaClient } from "@prisma/client";
import { Hono } from "hono";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { randomBase64Url, sha256Hex } from "../cryptoUtil.js";
import type { WorkerEnv } from "../env.js";
import {
  peekAppleIdTokenPayload,
  syntheticApplePlaceholderEmail,
  verifyAppleIdToken,
} from "../appleIdToken.js";
import { peekGoogleIdTokenPayload, verifyGoogleIdToken } from "../googleIdToken.js";
import { signAccessToken } from "../jwt.js";
import { authRateLimit } from "../middleware/authRateLimit.js";
import { prismaFromRequest } from "../prisma.js";
import { pruneRefreshSessions } from "../refreshTokenPrune.js";
import { requireAuth } from "../middleware/requireAuth.js";
import type { HonoBindings } from "../types.js";

const registerSchema = z
  .object({
    email: z.string().trim().email().max(320),
    password: z.string().min(8).max(128),
    passwordConfirm: z.string().min(8).max(128),
    firstName: z.string().trim().min(1).max(80),
    lastName: z.string().trim().min(1).max(80),
  })
  .superRefine((data, ctx) => {
    if (data.password !== data.passwordConfirm) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Passwords do not match",
        path: ["passwordConfirm"],
      });
    }
  });

const loginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1).max(128),
});

const googleSchema = z.object({
  idToken: z.string().min(100).max(12000),
});

const appleSchema = z.object({
  idToken: z.string().min(100).max(12000),
  firstName: z.string().trim().max(80).optional(),
  lastName: z.string().trim().max(80).optional(),
});

const deleteAccountSchema = z.object({
  password: z.string().max(128).optional(),
});

const refreshSchema = z.object({
  refreshToken: z.string().min(32).max(512),
});

const REGISTER_FAILED_GENERIC =
  "Unable to register with the provided information. Please review your details and try again.";

const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function googleAudiences(env: WorkerEnv): string[] {
  return (env.GOOGLE_CLIENT_IDS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function appleAudiences(env: WorkerEnv): string[] {
  return (env.APPLE_CLIENT_IDS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function userPublic(u: {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  passwordHash: string | null;
  isGuest: boolean;
  guestNumber: number | null;
}) {
  const base = {
    id: u.id,
    email: u.email,
    firstName: u.firstName,
    lastName: u.lastName,
    hasPassword: u.passwordHash != null && u.passwordHash.length > 0,
  };
  if (u.isGuest) {
    return {
      ...base,
      isGuest: true as const,
      ...(u.guestNumber != null ? { guestNumber: u.guestNumber } : {}),
    };
  }
  return base;
}

async function issueAuthPair(
  prisma: PrismaClient,
  workerEnv: WorkerEnv,
  user: { id: string; email: string },
): Promise<{ token: string; refreshToken: string }> {
  const refreshToken = randomBase64Url(48);
  const expiresAt = new Date(Date.now() + REFRESH_TTL_MS);
  const tokenHash = await sha256Hex(refreshToken);
  // Sequential (not `$transaction`) — required for PrismaNeonHTTP on Workers.
  await prisma.refreshToken.create({
    data: {
      userId: user.id,
      tokenHash,
      expiresAt,
    },
  });
  await pruneRefreshSessions(prisma, user.id);
  const token = await signAccessToken(
    workerEnv.JWT_SECRET,
    workerEnv.JWT_ACCESS_EXPIRES,
    user,
  );
  return { token, refreshToken };
}

export const authRoutes = new Hono<{
  Bindings: HonoBindings;
  Variables: { workerEnv: WorkerEnv; prisma?: PrismaClient; userId?: string; userEmail?: string };
}>()
  .post("/register", authRateLimit("register", 12), async (c) => {
    const workerEnv = c.get("workerEnv");
    const prisma = prismaFromRequest(c);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON" }, 400);
    }
    const parsed = registerSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "Validation failed", details: parsed.error.flatten() }, 400);
    }
    const { email, password, firstName, lastName } = parsed.data;

    const existing = await prisma.user.findUnique({ where: { email: email.toLowerCase() } });
    if (existing) {
      return c.json({ error: REGISTER_FAILED_GENERIC }, 400);
    }

    const passwordHash = await bcrypt.hash(password, 12);
    let user;
    try {
      user = await prisma.user.create({
        data: {
          email: email.toLowerCase(),
          passwordHash,
          firstName,
          lastName,
        },
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
        return c.json({ error: REGISTER_FAILED_GENERIC }, 400);
      }
      throw e;
    }

    const { token, refreshToken } = await issueAuthPair(prisma, workerEnv, user);
    return c.json({ token, refreshToken, user: userPublic(user) }, 201);
  })

  .post("/login", authRateLimit("login", 40), async (c) => {
    const workerEnv = c.get("workerEnv");
    const prisma = prismaFromRequest(c);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON" }, 400);
    }
    const parsed = loginSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "Validation failed", details: parsed.error.flatten() }, 400);
    }
    const { email, password } = parsed.data;

    const user = await prisma.user.findUnique({ where: { email: email.toLowerCase() } });
    if (!user) {
      return c.json({ error: "Invalid email or password" }, 401);
    }

    if (!user.passwordHash) {
      return c.json(
        {
          error:
            "This account has no password. Use Sign in with Apple or Continue with Google to sign in.",
        },
        401,
      );
    }

    const ok = await bcrypt.compare(password, user.passwordHash);
    if (!ok) {
      return c.json({ error: "Invalid email or password" }, 401);
    }

    const { token, refreshToken } = await issueAuthPair(prisma, workerEnv, user);
    return c.json({ token, refreshToken, user: userPublic(user) });
  })

  // Each successful POST creates a new `User` (new `id`, monotonic guestNumber). Clients must not reuse one AsyncStorage bucket for all guests.
  .post("/guest", authRateLimit("guest", 15), async (c) => {
    const workerEnv = c.get("workerEnv");
    const prisma = prismaFromRequest(c);
    /**
     * Monotonic guest counter. Ensure row `id=1` exists (unseeded DBs), then bump + read.
     * We intentionally avoid `upsert` here: Prisma `upsert` on Neon from Cloudflare Workers
     * has been observed to hang (no response until the runtime cancels the request). Simple
     * `create` + `updateMany` + `findUnique` round-trips complete reliably.
     * Avoid `update()` — PrismaNeonHTTP does not support interactive transactions.
     */
    try {
      await prisma.guestSequence.create({ data: { id: 1, value: 0 } });
    } catch (e) {
      if (!(e instanceof Prisma.PrismaClientKnownRequestError) || e.code !== "P2002") {
        throw e;
      }
    }
    const bumped = await prisma.guestSequence.updateMany({
      where: { id: 1 },
      data: { value: { increment: 1 } },
    });
    if (bumped.count === 0) {
      return c.json({ error: "Server misconfigured: guest sequence" }, 500);
    }
    const seq = await prisma.guestSequence.findUnique({ where: { id: 1 } });
    if (!seq) {
      return c.json({ error: "Server misconfigured: guest sequence" }, 500);
    }
    const guestNumber = seq.value;
    try {
      const user = await prisma.user.create({
        data: {
          email: `guest+${guestNumber}@guest.hrtapp.local`,
          passwordHash: null,
          firstName: "guest",
          lastName: String(guestNumber),
          isGuest: true,
          guestNumber,
        },
      });
      const { token, refreshToken } = await issueAuthPair(prisma, workerEnv, user);
      return c.json({ token, refreshToken, user: userPublic(user) }, 201);
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
        return c.json({ error: "Could not create guest account. Try again." }, 409);
      }
      throw e;
    }
  })

  .post("/google", authRateLimit("google", 45), async (c) => {
    const workerEnv = c.get("workerEnv");
    const prisma = prismaFromRequest(c);
    const audiences = googleAudiences(workerEnv);
    if (!audiences.length) {
      console.warn("[auth/google] rejected: GOOGLE_CLIENT_IDS empty");
      return c.json({ error: "Google sign-in is not configured on this server." }, 503);
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      console.warn("[auth/google] invalid JSON body");
      return c.json({ error: "Invalid JSON" }, 400);
    }
    const parsed = googleSchema.safeParse(body);
    if (!parsed.success) {
      console.warn("[auth/google] validation failed", parsed.error.flatten().fieldErrors);
      return c.json({ error: "Validation failed", details: parsed.error.flatten() }, 400);
    }

    let profile;
    try {
      profile = await verifyGoogleIdToken(parsed.data.idToken, audiences);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Invalid Google token";
      const peek = peekGoogleIdTokenPayload(parsed.data.idToken);
      console.warn("[auth/google] token verify failed", {
        message: msg,
        tokenAud: peek?.aud,
        tokenIss: peek?.iss,
        tokenAzp: peek?.azp,
        configuredAudienceCount: audiences.length,
      });
      return c.json({ error: msg }, 401);
    }

    try {
      const bySub = await prisma.user.findUnique({ where: { googleSub: profile.sub } });
      if (bySub) {
        const { token, refreshToken } = await issueAuthPair(prisma, workerEnv, bySub);
        console.log("[auth/google] ok session user_id=", bySub.id);
        return c.json({ token, refreshToken, user: userPublic(bySub) });
      }

      const byEmail = await prisma.user.findFirst({
        where: { email: { equals: profile.email, mode: "insensitive" } },
      });
      if (byEmail) {
        if (byEmail.googleSub && byEmail.googleSub !== profile.sub) {
          return c.json({ error: "This email is linked to a different Google account." }, 409);
        }
        const now = new Date();
        const linked = await prisma.user.updateMany({
          where: { id: byEmail.id },
          data: { googleSub: profile.sub, updatedAt: now },
        });
        if (linked.count === 0) {
          return c.json({ error: "Could not link this Google account. Try again." }, 409);
        }
        const updated = await prisma.user.findUnique({ where: { id: byEmail.id } });
        if (!updated) {
          return c.json({ error: "Could not link this Google account. Try again." }, 409);
        }
        const { token, refreshToken } = await issueAuthPair(prisma, workerEnv, updated);
        console.log("[auth/google] ok linked_google user_id=", updated.id);
        return c.json({ token, refreshToken, user: userPublic(updated) });
      }

      const created = await prisma.user.create({
        data: {
          email: profile.email,
          googleSub: profile.sub,
          firstName: profile.givenName,
          lastName: profile.familyName,
          passwordHash: null,
        },
      });
      const { token, refreshToken } = await issueAuthPair(prisma, workerEnv, created);
      console.log("[auth/google] ok new_user user_id=", created.id);
      return c.json({ token, refreshToken, user: userPublic(created) }, 201);
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
        console.warn("[auth/google] prisma unique conflict", { code: e.code });
        return c.json({ error: "Could not create or link this Google account. Try again." }, 409);
      }
      console.error("[auth/google] unexpected error", e);
      throw e;
    }
  })

  .post("/apple", authRateLimit("apple", 45), async (c) => {
    const workerEnv = c.get("workerEnv");
    const prisma = prismaFromRequest(c);
    const audiences = appleAudiences(workerEnv);
    if (!audiences.length) {
      console.warn("[auth/apple] rejected: APPLE_CLIENT_IDS empty");
      return c.json({ error: "Apple Sign In is not configured on this server." }, 503);
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      console.warn("[auth/apple] invalid JSON body");
      return c.json({ error: "Invalid JSON" }, 400);
    }
    const parsed = appleSchema.safeParse(body);
    if (!parsed.success) {
      console.warn("[auth/apple] validation failed", parsed.error.flatten().fieldErrors);
      return c.json({ error: "Validation failed", details: parsed.error.flatten() }, 400);
    }

    let profile;
    try {
      profile = await verifyAppleIdToken(parsed.data.idToken, audiences);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Invalid Apple token";
      const peek = peekAppleIdTokenPayload(parsed.data.idToken);
      console.warn("[auth/apple] token verify failed", {
        message: msg,
        tokenAud: peek?.aud,
        tokenIss: peek?.iss,
        configuredAudienceCount: audiences.length,
      });
      return c.json({ error: msg }, 401);
    }

    const given =
      (parsed.data.firstName?.trim() || "").slice(0, 80) || "Friend";
    const family =
      (parsed.data.lastName?.trim() || "").slice(0, 80) || "Member";
    const emailForRow = profile.email ?? syntheticApplePlaceholderEmail(profile.sub);

    try {
      const bySub = await prisma.user.findUnique({ where: { appleSub: profile.sub } });
      if (bySub) {
        const { token, refreshToken } = await issueAuthPair(prisma, workerEnv, bySub);
        console.log("[auth/apple] ok session user_id=", bySub.id);
        return c.json({ token, refreshToken, user: userPublic(bySub) });
      }

      if (profile.email) {
        const byEmail = await prisma.user.findFirst({
          where: { email: { equals: profile.email, mode: "insensitive" } },
        });
        if (byEmail) {
          if (byEmail.appleSub && byEmail.appleSub !== profile.sub) {
            return c.json({ error: "This email is linked to a different Apple ID." }, 409);
          }
          const now = new Date();
          const linked = await prisma.user.updateMany({
            where: { id: byEmail.id },
            data: { appleSub: profile.sub, updatedAt: now },
          });
          if (linked.count === 0) {
            return c.json({ error: "Could not link this Apple account. Try again." }, 409);
          }
          const updated = await prisma.user.findUnique({ where: { id: byEmail.id } });
          if (!updated) {
            return c.json({ error: "Could not link this Apple account. Try again." }, 409);
          }
          const { token, refreshToken } = await issueAuthPair(prisma, workerEnv, updated);
          console.log("[auth/apple] ok linked_apple user_id=", updated.id);
          return c.json({ token, refreshToken, user: userPublic(updated) });
        }
      }

      const created = await prisma.user.create({
        data: {
          email: emailForRow,
          appleSub: profile.sub,
          firstName: given,
          lastName: family,
          passwordHash: null,
        },
      });
      const { token, refreshToken } = await issueAuthPair(prisma, workerEnv, created);
      console.log("[auth/apple] ok new_user user_id=", created.id);
      return c.json({ token, refreshToken, user: userPublic(created) }, 201);
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
        console.warn("[auth/apple] prisma unique conflict", { code: e.code });
        return c.json({ error: "Could not create or link this Apple account. Try again." }, 409);
      }
      console.error("[auth/apple] unexpected error", e);
      throw e;
    }
  })

  .post("/refresh", async (c) => {
    const workerEnv = c.get("workerEnv");
    const prisma = prismaFromRequest(c);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON" }, 400);
    }
    const parsed = refreshSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "Validation failed", details: parsed.error.flatten() }, 400);
    }
    const tokenHash = await sha256Hex(parsed.data.refreshToken);
    const row = await prisma.refreshToken.findUnique({
      where: { tokenHash },
      include: { user: true },
    });
    const invalid = !row || row.expiresAt.getTime() <= Date.now();
    if (invalid || !row.user) {
      return c.json({ error: "Invalid or expired session" }, 401);
    }

    const refreshToken = randomBase64Url(48);
    const expiresAt = new Date(Date.now() + REFRESH_TTL_MS);
    const newHash = await sha256Hex(refreshToken);

    await prisma.refreshToken.delete({ where: { id: row.id } });
    await prisma.refreshToken.create({
      data: {
        userId: row.userId,
        tokenHash: newHash,
        expiresAt,
      },
    });

    const token = await signAccessToken(workerEnv.JWT_SECRET, workerEnv.JWT_ACCESS_EXPIRES, {
      id: row.user.id,
      email: row.user.email,
    });
    return c.json({
      token,
      refreshToken,
      user: userPublic(row.user),
    });
  })

  .get("/me", requireAuth, async (c) => {
    const workerEnv = c.get("workerEnv");
    const prisma = prismaFromRequest(c);
    const id = c.get("userId");
    if (!id) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    const user = await prisma.user.findUnique({ where: { id } });
    if (!user) {
      return c.json({ error: "User not found" }, 401);
    }
    return c.json({ user: userPublic(user) });
  })

  .delete("/account", requireAuth, async (c) => {
    const workerEnv = c.get("workerEnv");
    const prisma = prismaFromRequest(c);
    const id = c.get("userId");
    if (!id) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    let body: unknown = {};
    try {
      body = await c.req.json();
    } catch {
      body = {};
    }
    const parsed = deleteAccountSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "Validation failed", details: parsed.error.flatten() }, 400);
    }

    const user = await prisma.user.findUnique({ where: { id } });
    if (!user) {
      return c.json({ error: "User not found" }, 401);
    }

    if (user.passwordHash) {
      const pw = parsed.data.password?.trim() ?? "";
      if (!pw) {
        return c.json({ error: "Password is required to delete this account." }, 400);
      }
      const passwordOk = await bcrypt.compare(pw, user.passwordHash);
      if (!passwordOk) {
        return c.json({ error: "Incorrect password" }, 403);
      }
    }

    await prisma.user.delete({ where: { id: user.id } });
    return c.body(null, 204);
  });
