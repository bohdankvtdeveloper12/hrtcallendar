import { z } from "zod";

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().min(1),
  JWT_SECRET: z.string().min(32),
  CORS_ORIGIN: z.string().optional(),
  JWT_ACCESS_EXPIRES: z.string().min(2).optional(),
  GOOGLE_CLIENT_IDS: z.string().optional(),
  /** Comma-separated iOS bundle IDs (and optional Services IDs) allowed as JWT `aud` for `POST /auth/apple`. */
  APPLE_CLIENT_IDS: z.string().optional(),
});

type ParsedEnv = z.infer<typeof schema>;

export type WorkerEnv = ParsedEnv & {
  JWT_ACCESS_EXPIRES: string;
};

function formatEnvParseError(err: z.ZodError): string {
  const { fieldErrors, formErrors } = err.flatten();
  const fields = Object.entries(fieldErrors)
    .filter(([, msgs]) => msgs && msgs.length)
    .map(([key, msgs]) => `${key}: ${msgs!.join("; ")}`);
  const parts = [...formErrors, ...fields];
  return parts.length ? parts.join(" | ") : err.message;
}

export function parseWorkerEnv(raw: Record<string, string | undefined>): WorkerEnv {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const detail = formatEnvParseError(parsed.error);
    console.error("[env] validation failed:", detail);
    throw new Error(
      `Invalid worker environment (${detail}). Use wrangler secret put DATABASE_URL / JWT_SECRET for deploy, or .dev.vars for wrangler dev — see cloudflare_backend/README.md.`,
    );
  }
  const d = parsed.data;
  const JWT_ACCESS_EXPIRES =
    d.JWT_ACCESS_EXPIRES?.trim() || (d.NODE_ENV === "production" ? "15m" : "7d");
  return { ...d, JWT_ACCESS_EXPIRES };
}
