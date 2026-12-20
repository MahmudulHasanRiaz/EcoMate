#!/bin/sh
set -e

echo "[Startup] Ensuring mobile-builds directory permissions..."
mkdir -p /app/mobile-builds/.tmp /app/mobile-builds/storefront/android /app/mobile-builds/admin/android /app/mobile-builds/pos/android
chown -R 1001:1001 /app/mobile-builds

echo "[Startup] Ensuring private backup storage permissions..."
BACKUP_DIR="${BACKUP_STORAGE_DIR:-/app/backup-storage}"
BACKUP_TMP_DIR="${BACKUP_WORK_DIR:-$BACKUP_DIR/work}"
if [ "$BACKUP_DIR" = "/app/backup-storage" ]; then
  case "$BACKUP_TMP_DIR" in
    /app/backup-storage|/app/backup-storage/*) ;;
    *)
      echo "[Startup] BACKUP_WORK_DIR must stay inside /app/backup-storage"
      exit 1
      ;;
  esac
  mkdir -p "$BACKUP_DIR" "$BACKUP_TMP_DIR"
  chown -R 1001:1001 "$BACKUP_DIR"
else
  if [ ! -d "$BACKUP_DIR" ] || [ ! -d "$BACKUP_TMP_DIR" ]; then
    echo "[Startup] Custom backup directories must be pre-created and mounted"
    exit 1
  fi
  echo "[Startup] Custom backup directories must be writable by UID 1001"
fi

# The encryption key for attendance device credentials and marketing OAuth
# tokens is generated on first boot when it is not supplied by the environment,
# and then lives here. Without these permissions the provisioner cannot write it
# and startup fails.
echo "[Startup] Ensuring app data directory permissions..."
APP_KEYS_DIR="${APP_DATA_DIR:-${LICENSE_DATA_DIR:-/app/app-data}}"
mkdir -p "$APP_KEYS_DIR"
chown -R 1001:1001 "$APP_KEYS_DIR"
chmod 700 "$APP_KEYS_DIR"
if [ -f "$APP_KEYS_DIR/encryption.key" ]; then
  chmod 600 "$APP_KEYS_DIR/encryption.key"
fi

# Migration runner selection (Prisma removal STEP 3, packages/db-migrate).
# Default `prisma` = unchanged behaviour (self-heal + prisma migrate deploy).
# ECOMATE_MIGRATE_RUNNER=db-migrate selects the pg-only SQL runner, which
# adopts _prisma_migrations history on first run. Rollback = set it back to
# `prisma` and redeploy. See packages/db-migrate/README.md (soak contract).
case "${ECOMATE_MIGRATE_RUNNER:-prisma}" in
  db-migrate)
    echo "[Startup] Applying migrations with db-migrate (pg SQL runner)..."
    node db-migrate/migrate.mjs up --app backend
    ;;
  prisma)
    echo "[Startup] Resolving failed migrations (self-heal before migrate deploy)..."
    # Reads the same DATABASE_URL env the migrate step uses. A failed migration row
    # would otherwise block `migrate deploy` (P3009) on every redeploy until fixed by
    # hand; this resolves known ones safely and aborts on unknowns.
    ./resolve-failed-migrations.sh
    npx prisma migrate deploy 2>&1
    ;;
  *)
    echo "[Startup] ERROR: ECOMATE_MIGRATE_RUNNER must be 'prisma' or 'db-migrate' (got '${ECOMATE_MIGRATE_RUNNER}')"
    exit 1
    ;;
esac
echo "[Startup] Migrations applied successfully"

# Tenant runtime role (SaaS): the app must NOT run as the superuser —
# superusers bypass RLS entirely, and the boot-time RLS coverage gate
# refuses to start when connected as one (proven live, 2026-11-17).
# The runtime connects as `ecomate_app` (LOGIN, NOSUPERUSER, NOBYPASSRLS)
# via TENANT_DATABASE_URL; migrations keep running as the owner via
# DATABASE_URL. The 0002 migration creates the role (NOLOGIN) and grants
# it DML + default privileges; this step gives it LOGIN + the password
# from TENANT_APP_DB_PASSWORD (idempotent — safe on every boot, and it
# rotates the password when the env value changes). Fail closed when the
# password is unset: a missing app-role password must never silently fall
# back to the superuser DSN.
if [ -z "$TENANT_APP_DB_PASSWORD" ]; then
  echo "[Startup] ERROR: TENANT_APP_DB_PASSWORD is not set (the tenant runtime role ecomate_app needs a password; refusing to run as the superuser)"
  exit 1
fi
echo "[Startup] Ensuring tenant runtime role ecomate_app (LOGIN, NOSUPERUSER, NOBYPASSRLS)..."
ESCAPED_APP_PW=$(printf '%s' "$TENANT_APP_DB_PASSWORD" | sed "s/'/''/g")
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
  -c "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'ecomate_app') THEN CREATE ROLE ecomate_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS; END IF; END \$\$;" \
  -c "ALTER ROLE ecomate_app WITH LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '$ESCAPED_APP_PW';"
echo "[Startup] Tenant runtime role ready."

if [ "$RUN_SEED" = "true" ]; then
  echo "[Startup] Running database seeding..."
  npx prisma db seed
fi

# Scale-test seeder (staging ONLY). Runs in the background after boot when
# — and only when — ALLOW_SCALE_SEED=1 is set in the stack env; no stack
# sets it by default. The script re-checks the same flag itself and
# additionally refuses known client production domains unconditionally,
# so this can never seed a client by accident. Fire-and-forget: a failure
# never blocks or fails startup. Re-boots are safe: the script refuses to
# double-seed.
#
# Launch notes (learned 2026-11-04, staging run died silently): do NOT go
# through `npx` — as the nestjs user its npm cache/HOME handling can kill
# the process before the script prints anything, and the old redirect hid
# every trace in a container-local /tmp file nobody could read. Instead
# run tsx's CLI directly with node, and tee the output to BOTH the file
# and the container stdout so it shows up in `docker logs` / Portainer.
if [ "$ALLOW_SCALE_SEED" = "1" ]; then
  echo "[Startup] ALLOW_SCALE_SEED=1 — scale seeder scheduled in background (log: /tmp/scale-seed.log)"
  ( sleep 20; su -s /bin/sh nestjs -c "cd /app && node node_modules/tsx/dist/cli.mjs prisma/scripts/seed-scale-catalog.ts --apply; echo \"[seed-scale] launcher exit=\$?\"" 2>&1 | tee /tmp/scale-seed.log ) &
fi

echo "[Startup] Starting server..."

# Heap ceiling.
#
# Without this, Node uses its default old-space (~256MB here) and the process is
# killed during startup with "Ineffective mark-compacts near heap limit /
# JavaScript heap out of memory" while Prisma loads the 186-table schema. The
# crash happened during route mapping, before the server ever accepted traffic,
# so it presented as an unexplained migration/redeploy failure.
#
# Overridable so a larger host can raise it without editing this file. Must stay
# below the container memory limit in docker-compose.yml, or the kernel OOM-kills
# the process before Node's own ceiling is reached. Pass the flag through `su`
# so it reaches node, not just the shell.
: "${NODE_MAX_OLD_SPACE_SIZE:=1280}"
export NODE_OPTIONS="--max-old-space-size=${NODE_MAX_OLD_SPACE_SIZE} ${NODE_OPTIONS:-}"
echo "[Startup] NODE_OPTIONS=${NODE_OPTIONS}"

exec su -s /bin/sh nestjs -c "NODE_OPTIONS='${NODE_OPTIONS}' node dist/src/main"
