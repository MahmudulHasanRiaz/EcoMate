#!/bin/sh
set -e

# Central auth service startup: start the server as the non-root user.
#
# Prisma removal: there is no migrate step here anymore. The
# ecomate_auth schema is already applied in staging/production (all
# historical migrations in prisma/migrations/ were applied before
# removal; those SQL files are retained as DDL history only and are
# NOT executed by this image). Future DDL/migration ownership
# (drizzle-kit adoption) is coordinator-owned — do not re-add a
# boot-time migration runner without that decision. /health probes
# the DB (SELECT 1 on the Drizzle pool), so a missing/unreachable
# schema surfaces as degraded instead of a silent green.

if [ -z "$AUTH_DB_URL" ]; then
  echo "[Startup] ERROR: AUTH_DB_URL is not set"
  exit 1
fi

echo "[Startup] Starting server..."
exec su -s /bin/sh nestjs -c "exec node dist/index.js"
