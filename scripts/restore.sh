#!/bin/sh
# EcoMate offline database restore (batch2) — DESTRUCTIVE.
# Replays an archive from scripts/backup.sh into the databases named
# by DATABASE_URL / PLATFORM_DATABASE_URL / AUTH_DATABASE_URL.
# Each dump is --clean --if-exists: existing objects are dropped.
#
# Usage:
#   CONFIRM=restore DATABASE_URL=... [PLATFORM_DATABASE_URL=...] \
#     [AUTH_DATABASE_URL=...] [BACKUP_ENCRYPTION_KEY=...] \
#     sh scripts/restore.sh <archive.tar.gz[.enc]>
#
# Stop the app services first (backend, worker, platform-api,
# auth-service) so nothing writes during the replay. See
# docs/dr-runbook.md for the full drill.
set -eu
umask 077

ARCHIVE="${1:?usage: restore.sh <archive.tar.gz[.enc]>}"
[ -f "$ARCHIVE" ] || { echo "restore: no such file: $ARCHIVE" >&2; exit 1; }
: "${DATABASE_URL:?DATABASE_URL is required}"
if [ "${CONFIRM:-}" != "restore" ]; then
  echo "restore: refusing — set CONFIRM=restore to confirm this destructive restore" >&2
  exit 1
fi
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

if [ -f "$ARCHIVE.sha256" ]; then
  (cd "$(dirname "$ARCHIVE")" && sha256sum -c "$(basename "$ARCHIVE").sha256")
else
  echo "restore: WARNING no .sha256 sidecar — integrity unverified" >&2
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT INT TERM

PLAIN="$ARCHIVE"
case "$ARCHIVE" in
  *.enc)
    : "${BACKUP_ENCRYPTION_KEY:?BACKUP_ENCRYPTION_KEY is required for .enc archives}"
    PLAIN="$WORK/archive.tar.gz"
    node "$SCRIPT_DIR/backup-crypto.mjs" decrypt "$ARCHIVE" "$PLAIN"
    ;;
esac

tar -xzf "$PLAIN" -C "$WORK"
[ -f "$WORK/backup-manifest.json" ] || {
  echo "restore: archive has no backup-manifest.json — refusing" >&2; exit 1;
}
echo "restore: manifest:"
cat "$WORK/backup-manifest.json"

restore_db() {
  # $1 = file, $2 = env var name, $3 = label
  [ -f "$WORK/$1" ] || { echo "restore: no $1 in archive — $3 skipped"; return 0; }
  eval "url=\${$2:-}"
  if [ -z "$url" ]; then
    echo "restore: $1 present but $2 not set — refusing to skip silently" >&2
    exit 1
  fi
  echo "restore: replaying $1 into $3 database"
  psql --no-psqlrc --quiet --set=ON_ERROR_STOP=1 --single-transaction \
    --dbname="$url" --file="$WORK/$1"
}

# Secondary databases first, tenant last (same order as in-app restore).
restore_db platform.sql PLATFORM_DATABASE_URL platform
restore_db auth.sql AUTH_DATABASE_URL auth
restore_db dump.sql DATABASE_URL tenant

echo "restore: done. Restart services and run the smoke checks in docs/dr-runbook.md."
