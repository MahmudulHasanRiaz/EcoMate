#!/bin/sh
# EcoMate scratch-only restore wrapper (slice-D packet, new).
# scripts/restore.sh is destructive and its only guard is
# CONFIRM=restore — nothing stops it replaying over production DSNs.
# This wrapper is the drill path: it verifies the archive first, then
# refuses unless EVERY target database is explicitly scratch-labelled.
# There is deliberately NO flag to restore production from here; a real
# production restore stays a Boss-approved manual operation per
# docs/saas/runbooks/06-db-restore.md (scratch first, then cut over).
#
# Usage:
#   CONFIRM=restore-scratch RESTORE_TARGET_ENV=scratch \
#   DATABASE_URL=postgresql://.../ecomate_scratch \
#   PLATFORM_DATABASE_URL=postgresql://.../ecomate_platform_scratch \
#   AUTH_DATABASE_URL=postgresql://.../ecomate_auth_scratch \
#   BACKUP_ENCRYPTION_KEY=... \
#     sh scripts/restore-scratch.sh <archive.tar.gz.enc>
#
# Target rules (all must hold):
#   - RESTORE_TARGET_ENV is exactly "scratch" or "staging-drill"
#   - all three DSNs set, naming three distinct databases
#   - each database name contains scratch|drill|restore (any case)
#   - no DSN contains "prod" (rename the scratch DB/host alias instead)
#   - archive passes backup-verify.sh with REQUIRE_ALL_DBS=1
set -eu
umask 077
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

ARCHIVE="${1:?usage: restore-scratch.sh <archive.tar.gz[.enc]>}"
[ "${CONFIRM:-}" = "restore-scratch" ] || {
  echo "restore-scratch: refusing — set CONFIRM=restore-scratch" >&2; exit 1; }
case "${RESTORE_TARGET_ENV:-}" in
  scratch|staging-drill) ;;
  *) echo "restore-scratch: refusing — RESTORE_TARGET_ENV must be scratch or staging-drill (never production)" >&2
     exit 1 ;;
esac

db_name() { printf '%s' "$1" | sed -e 's/[?].*$//' -e 's:.*/::'; }

check_target() {
  # $1 = env name, $2 = label
  eval "dsn=\${$1:-}"
  [ -n "$dsn" ] || {
    echo "restore-scratch: FAIL $1 is not set — refusing partial restore" >&2; exit 1; }
  case "$dsn" in
    *prod*|*Prod*|*PROD*)
      echo "restore-scratch: FAIL $1 looks like production — refusing" >&2; exit 1 ;;
  esac
  name="$(db_name "$dsn")"
  case "$name" in
    ecomate|ecomate_platform|ecomate_auth)
      echo "restore-scratch: FAIL $1 names live database '$name' — refusing" >&2; exit 1 ;;
  esac
  lower="$(printf '%s' "$name" | tr '[:upper:]' '[:lower:]')"
  case "$lower" in
    *scratch*|*drill*|*restore*) ;;
    *) echo "restore-scratch: FAIL $2 target '$name' is not scratch/drill/restore-labelled — refusing" >&2
       exit 1 ;;
  esac
  printf '%s' "$name"
}

TENANT_DB="$(check_target DATABASE_URL tenant)"
PLATFORM_DB="$(check_target PLATFORM_DATABASE_URL platform)"
AUTH_DB="$(check_target AUTH_DATABASE_URL auth)"
if [ "$TENANT_DB" = "$PLATFORM_DB" ] || [ "$TENANT_DB" = "$AUTH_DB" ] \
   || [ "$PLATFORM_DB" = "$AUTH_DB" ]; then
  echo "restore-scratch: FAIL targets are not 3 distinct databases" >&2; exit 1
fi

echo "restore-scratch: targets tenant=$TENANT_DB platform=$PLATFORM_DB auth=$AUTH_DB"
echo "RESULT restore_started_utc=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
REQUIRE_ALL_DBS=1 sh "$SCRIPT_DIR/backup-verify.sh" "$ARCHIVE"

# Guards passed: hand over to the existing replay (platform -> auth ->
# tenant, single-transaction each). CONFIRM is translated here so the
# operator never sets the unguarded value themselves.
CONFIRM=restore sh "$SCRIPT_DIR/restore.sh" "$ARCHIVE"
echo "RESULT restore_finished_utc=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "restore-scratch: replay done — run restore-verify.sh + smoke checks;"
echo "restore-scratch: a replay without verification is not a drill PASS."
