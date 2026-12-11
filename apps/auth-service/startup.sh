#!/bin/sh
set -e

# Central auth service startup: apply pending Prisma migrations FIRST,
# then start the server as the non-root user.
#
# Why migrations run here instead of a manual step: the 2026-11-29
# redeploy shipped a Prisma client that selects the new
# `user.phoneNumber` / `phoneNumberVerified` columns (SMS phase,
# 20261129031500) and the `social_handoff` table (central-redirect,
# 20261129120000), but nothing in the stack ever applied those two
# migrations — this service had no migrate step, unlike backend and
# platform-api, whose startup scripts both run `prisma migrate deploy`.
# The result was deterministic: every GET /internal/users/by-email
# threw P2022 (column does not exist) → HTTP 500 → the platform-api
# seed failed its central-user lookup and the platform-api container
# crash-looped (12/13), while /health (SELECT 1) stayed green so the
# auth service looked healthy. Applying migrations at boot makes this
# class of failure impossible: the schema can never lag behind the
# code the image ships.
#
# `migrate deploy` is idempotent and a no-op when nothing is pending.
# It reads AUTH_DB_URL via prisma.config.ts (same env the runtime
# client uses). A failed migration aborts startup (set -e) — fail
# closed, never serve with a half-applied schema.

if [ -z "$AUTH_DB_URL" ]; then
  echo "[Startup] ERROR: AUTH_DB_URL is not set"
  exit 1
fi

echo "[Startup] Applying auth-service migrations..."
npx prisma migrate deploy 2>&1
echo "[Startup] Migrations applied successfully"

echo "[Startup] Starting server..."
exec su -s /bin/sh nestjs -c "exec node dist/index.js"
