#!/usr/bin/env bash
# Wave 25 disposable PG16 proof. Loopback 55441, /tmp/wave25-pg.
# Recreates cluster every run (seed single-use). No staging/prod.
set -euo pipefail
PGBIN=/usr/lib/postgresql/16/bin
HERE="$(cd "$(dirname "$0")" && pwd)"
export PATH="$HOME/.cargo/bin:$PATH"
if "$PGBIN/pg_isready" -h 127.0.0.1 -p 55441 -q; then
  su postgres -c "$PGBIN/pg_ctl -D /tmp/wave25-pg/data -m immediate stop" || true
fi
rm -rf /tmp/wave25-pg
mkdir -p /tmp/wave25-pg/run
chown -R postgres:postgres /tmp/wave25-pg
su postgres -c "$PGBIN/initdb -D /tmp/wave25-pg/data -U postgres --auth=trust -E UTF8" >/dev/null
cat >> /tmp/wave25-pg/data/postgresql.conf <<'EOF'
port = 55441
listen_addresses = '127.0.0.1'
unix_socket_directories = '/tmp/wave25-pg/run'
fsync = off
EOF
su postgres -c "$PGBIN/pg_ctl -D /tmp/wave25-pg/data -l /tmp/wave25-pg/pg.log -w start"
PSQL="psql -h 127.0.0.1 -p 55441 -U postgres -v ON_ERROR_STOP=1 -q"
$PSQL -c "CREATE DATABASE ecomate"
$PSQL -c "CREATE DATABASE ecomate_platform"
$PSQL -d ecomate -f "$HERE/schema/tenant.sql"
$PSQL -d ecomate -f "$HERE/schema/tenant-seed.sql"
$PSQL -d ecomate -f "$HERE/schema/tenant15.sql"
$PSQL -d ecomate -f "$HERE/schema/tenant25.sql"
$PSQL -d ecomate_platform -f "$HERE/schema/platform.sql"
$PSQL -d ecomate_platform -f "$HERE/schema/platform15.sql"
$PSQL -d ecomate_platform -f "$HERE/schema/platform25.sql"
cd "$HERE/proof"
SQLX_OFFLINE=true CARGO_BUILD_JOBS=1 cargo run --offline -j 1
