import { SignJWT, jwtVerify } from "jose";

export type JwtPayload = { sub: string; email: string };

export async function signAccessToken(
  jwtSecret: string,
  accessExpires: string,
  user: { id: string; email: string },
): Promise<string> {
  const key = new TextEncoder().encode(jwtSecret);
  const payload: JwtPayload = { sub: user.id, email: user.email };
  return new SignJWT({ email: payload.email })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(payload.sub)
    .setIssuedAt()
    .setExpirationTime(accessExpires)
    .sign(key);
}

export async function verifyAccessToken(jwtSecret: string, token: string): Promise<JwtPayload> {
  const key = new TextEncoder().encode(jwtSecret);
  const { payload } = await jwtVerify(token, key, { algorithms: ["HS256"] });
  const sub = typeof payload.sub === "string" ? payload.sub : null;
  const email = typeof payload.email === "string" ? payload.email : null;
  if (!sub || !email) {
    throw new Error("Invalid token payload");
  }
  return { sub, email };
}
