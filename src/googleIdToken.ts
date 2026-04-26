import { createRemoteJWKSet, jwtVerify } from "jose";

const jwks = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));

/** Decode JWT payload only for diagnostics (never treat as verified). */
export function peekGoogleIdTokenPayload(idToken: string): {
  aud?: unknown;
  iss?: unknown;
  azp?: unknown;
} | null {
  try {
    const parts = idToken.split(".");
    if (parts.length < 2) return null;
    const mid = parts[1];
    const b64 = mid.replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
    const json = atob(b64 + pad);
    const payload = JSON.parse(json) as Record<string, unknown>;
    return { aud: payload.aud, iss: payload.iss, azp: payload.azp };
  } catch {
    return null;
  }
}

export type GoogleIdProfile = {
  sub: string;
  email: string;
  givenName: string;
  familyName: string;
};

export async function verifyGoogleIdToken(
  idToken: string,
  audiences: string[],
): Promise<GoogleIdProfile> {
  if (!audiences.length) {
    throw new Error("Google OAuth is not configured (missing GOOGLE_CLIENT_IDS).");
  }
  const { payload } = await jwtVerify(idToken, jwks, {
    issuer: ["https://accounts.google.com", "accounts.google.com"],
    audience: audiences,
  });
  const sub = typeof payload.sub === "string" ? payload.sub : null;
  const emailRaw = typeof payload.email === "string" ? payload.email : null;
  if (!sub || !emailRaw) {
    throw new Error("Invalid Google token payload");
  }
  if (payload.email_verified === false) {
    throw new Error("Google email is not verified");
  }
  const email = emailRaw.trim().toLowerCase();
  const given = (typeof payload.given_name === "string" ? payload.given_name : "").trim() || "Friend";
  const family =
    (typeof payload.family_name === "string" ? payload.family_name : "").trim() || "Member";
  return {
    sub,
    email,
    givenName: given.slice(0, 80),
    familyName: family.slice(0, 80),
  };
}
