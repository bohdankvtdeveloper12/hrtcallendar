# HRT Calendar API — Cloudflare Workers

Same HTTP contract as `../backend` (Express + Prisma): `/health`, `/api/auth/*`, `/api/board/*`. Point the Expo app at `EXPO_PUBLIC_API_URL=https://<your-worker>/api` (trailing `/api` matches `app/lib/authApi.ts`).

Stack: **Hono**, **Prisma** + **@prisma/adapter-neon** (`PrismaNeon` — Neon’s **WebSocket** `Pool`; Prisma 6 needs transactions, which Neon's HTTP-only adapter does not support). **Cloudflare Workers:** a **new** `PrismaClient` is created per `/api/*` request and `$disconnect()` is scheduled with `executionCtx.waitUntil` so WebSocket I/O is never reused across requests (Workers runtime requirement).

## 1. Create a free Postgres database (Neon)

1. Sign up at [https://neon.tech](https://neon.tech) and create a project.
2. Copy the **connection string** (role + database). It must include `?sslmode=require` (Neon usually adds this).
3. Keep this string secret — it is your `DATABASE_URL`.

## 2. Apply the schema to Neon

From this folder (with `DATABASE_URL` in the environment):

```bash
cd cloudflare_backend
set DATABASE_URL=postgresql://...   # Windows PowerShell: $env:DATABASE_URL="..."
npx prisma db push
```

If you already migrated the same schema from `../backend` against this database, you can skip `db push` — unless a new field was added (e.g. `User.appleSub` for Sign in with Apple); in that case run `db push` again against the same `DATABASE_URL`.

## 3. Local development (`wrangler dev`)

```bash
cd cloudflare_backend
npm install
copy .dev.vars.example .dev.vars
# Edit .dev.vars — set DATABASE_URL and JWT_SECRET (32+ characters).
npm run dev
```

Wrangler serves the worker at **http://127.0.0.1:8787** by default.

**Expo:** set `EXPO_PUBLIC_API_URL` to `http://YOUR_LAN_IP:8787/api` (physical device) or `http://127.0.0.1:8787/api` (simulator on the same machine). Restart Expo after changing env.

## 4. Deploy to Cloudflare Workers (free tier)

1. Install [Wrangler](https://developers.cloudflare.com/workers/wrangler/) and log in: `npx wrangler login`.
2. **Secrets** (encrypted, not in git):

   ```bash
   npx wrangler secret put DATABASE_URL
   npx wrangler secret put JWT_SECRET
   ```

3. **Production vars** — `wrangler.toml` already includes `[vars]` with `NODE_ENV`, **`GOOGLE_CLIENT_IDS`** (for `POST /api/auth/google`), and **`APPLE_CLIENT_IDS`** (comma-separated iOS **bundle IDs** and optional **Services IDs** — whatever appears as JWT `aud` from Sign in with Apple; required for `POST /api/auth/apple`). Adjust `GOOGLE_CLIENT_IDS` if you add Android or change OAuth clients in Google Cloud; values must match every client id your app can mint tokens for (same list as `GOOGLE_CLIENT_IDS` on Render / `EXPO_PUBLIC_GOOGLE_*` in EAS).

   Optional:

   - `CORS_ORIGIN` = comma-separated **https** origins for **Expo web** in the browser only. Native iOS/Android calls do not send `Origin`, so the API works without it. If unset in production, cross-origin browser requests to your API will not receive permissive CORS headers (by design).

   You can instead set variables in the [Workers dashboard](https://dash.cloudflare.com/) → your worker → **Settings** → **Variables** (plain text vars, not secrets, are fine for client ids).

4. Deploy:

   ```bash
   npm run deploy
   ```

5. **Expo release builds:** set `EXPO_PUBLIC_API_URL` to `https://<your-workers-subdomain>.workers.dev/api` (or your custom domain + `/api`) and rebuild the app (see `app/lib/authApi.ts` — production requires `https://`).

## 5. Optional: Cloudflare Hyperdrive

For connection pooling closer to the edge, you can add [Hyperdrive](https://developers.cloudflare.com/hyperdrive/) and point Prisma/Neon at the Hyperdrive connection string. Not required for small apps; Neon’s pooler is already serverless-friendly.

## Notes

- **`503` on login, register, or delete (and you do not see a failed request in the “happy path” metrics):** the worker runs a **config check on every request** before routes. A **503** almost always means `parseWorkerEnv` failed: **`DATABASE_URL` and/or `JWT_SECRET` (32+ chars) are not set** on the **deployed** worker. `GET /health` can return 503 for the same reason. Fix: `npx wrangler secret put DATABASE_URL` and `npx wrangler secret put JWT_SECRET` (see §4), then `npm run deploy`. Run `npx wrangler secret list` to confirm they exist. This does not appear in the “Backend” as a code path in your route handlers — it is the top-level middleware, so you may not see a line of “your” code in logs until you `wrangler tail` and look for `parseWorkerEnv failed`.
- **`503` on `POST /api/auth/google` with log `GOOGLE_CLIENT_IDS empty`:** the worker has no allowed Google OAuth audiences. Set `GOOGLE_CLIENT_IDS` in `wrangler.toml` `[vars]` (or the dashboard) to a comma-separated list of your Web + iOS + Android OAuth **client id** strings, then run `npm run deploy`. Without this, the API correctly responds with *Google sign-in is not configured on this server.*
- **`503` on `POST /api/auth/apple` with log `APPLE_CLIENT_IDS empty`:** set `APPLE_CLIENT_IDS` in `wrangler.toml` `[vars]` (or the dashboard) to your iOS app’s **bundle identifier** (e.g. `com.example.MyApp`), redeploy, and run `npx prisma db push` so `User.appleSub` exists. Apple’s identity token uses that bundle id as JWT `aud` for native sign-in.
- **`401` / jose `unexpected "aud" claim value`:** the token’s `aud` does not match any entry in `APPLE_CLIENT_IDS`. **Fix:** set `APPLE_CLIENT_IDS` to the **exact** `ios.bundleIdentifier` from your Expo `app.json` (no typos, no extra spaces). **Expo Go:** Sign in with Apple mints tokens for **Expo’s** bundle id (commonly `host.exp.Exponent`), not yours — use an **EAS development/production build** of your app, or for local API testing only append `host.exp.Exponent` to `APPLE_CLIENT_IDS`. **Cloudflare dashboard:** if `APPLE_CLIENT_IDS` is set there, it overrides `wrangler.toml` for that worker — ensure it matches the app you’re running.
- **`500 Internal server error`:** run `npx wrangler tail` while reproducing the request — the worker logs the real stack/message. Common causes: wrong `DATABASE_URL`, schema not applied (`npx prisma db push`), or secrets not set on the deployed worker.
- **Rate limiting** from the Express app is not replicated here; add [Rate limiting](https://developers.cloudflare.com/waf/rate-limiting-rules/) in the dashboard or bind **KV**/**Durable Objects** if you need per-IP limits on the edge.
- **Worker bundle** includes Prisma (~3 MB upload); that is normal for Prisma on Workers.
- If **local `wrangler dev` hangs** on database calls with a given Prisma/adapter version, try deploying to Workers anyway, or check [Prisma + Workers troubleshooting](https://www.prisma.io/docs/guides/deployment/cloudflare-workers).
