import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";

const jwks = createRemoteJWKSet(new URL("https://appleid.apple.com/auth/keys"));
const APPLE_ISSUER = "https://appleid.apple.com";

function formatAudForMessage(peek: { aud?: unknown } | null): string {
  const raw = peek?.aud;
  if (raw == null) return "(missing in token)";
  if (Array.isArray(raw)) return raw.map(String).join(", ");
  return String(raw);
}

/** Decode JWT payload only for diagnostics (never treat as verified). */
export function peekAppleIdTokenPayload(idToken: string): { aud?: unknown; iss?: unknown } | null {
  try {
    const parts = idToken.split(".");
    if (parts.length < 2) return null;
    const mid = parts[1];
    const b64 = mid.replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
    const json = atob(b64 + pad);
    const payload = JSON.parse(json) as Record<string, unknown>;
    return { aud: payload.aud, iss: payload.iss };
  } catch {
    return null;
  }
}

export type AppleIdProfile = {
  sub: string;
  /** Present in the identity token on first sign-in; may be absent later (user still found by `sub`). */
  email: string | null;
};

function isEmailVerifiedClaim(raw: unknown): boolean {
  return raw === true || raw === "true" || raw === "1";
}

/** Stable synthetic email when Apple does not include `email` in the ID token (still unique per `sub`). */
export function syntheticApplePlaceholderEmail(sub: string): string {
  const slug = sub.replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
  return `apple.${slug || "user"}@siwa.hrtapp.local`;
}

export async function verifyAppleIdToken(
  idToken: string,
  audiences: string[],
): Promise<AppleIdProfile> {
  const normalized = [...new Set(audiences.map((a) => a.trim()).filter(Boolean))];
  if (!normalized.length) {
    throw new Error("Apple Sign In is not configured (missing APPLE_CLIENT_IDS).");
  }

  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(idToken, jwks, {
      issuer: APPLE_ISSUER,
      audience: normalized.length === 1 ? normalized[0]! : normalized,
    }));
  } catch (e) {
    const peek = peekAppleIdTokenPayload(idToken);
    const tokenAud = formatAudForMessage(peek);
    if (e instanceof Error && e.message.includes('unexpected "aud"')) {
      throw new Error(
        `Apple token aud "${tokenAud}" is not in APPLE_CLIENT_IDS (${normalized.join(", ")}). ` +
          `Use the exact iOS bundle identifier from app.json (e.g. com.bohdandev.MyCalendarApp). ` +
          `If you test Sign in with Apple inside Expo Go, aud is often host.exp.Exponent — use an EAS dev client/production build, or add that bundle only on a non-production API.`,
      );
    }
    throw e instanceof Error ? e : new Error(String(e));
  }

  const sub = typeof payload.sub === "string" ? payload.sub : null;
  if (!sub) {
    throw new Error("Invalid Apple token payload");
  }
  const emailRaw = typeof payload.email === "string" ? payload.email.trim() : null;
  const email = emailRaw ? emailRaw.toLowerCase() : null;
  if (email && !isEmailVerifiedClaim(payload.email_verified)) {
    throw new Error("Apple email is not verified");
  }
  return { sub, email };
}
