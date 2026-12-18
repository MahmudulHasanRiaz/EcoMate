#!/bin/sh
# EcoMate fail-closed full backup wrapper (slice-D packet, new).
# scripts/backup.sh treats PLATFORM_DATABASE_URL / AUTH_DATABASE_URL /
# BACKUP_ENCRYPTION_KEY as optional: a missing env silently produces a
# tenant-only and/or plaintext archive that still looks like a backup.
# This wrapper refuses to run unless all three databases AND encryption
# are configured, then verifies the archive it just wrote. Use this —
# not backup.sh directly — for scheduled/offline backups and drills.
#
# Required env: DATABASE_URL PLATFORM_DATABASE_URL AUTH_DATABASE_URL
#               BACKUP_ENCRYPTION_KEY (32 bytes, 64 hex or base64)
# Optional env: BACKUP_DIR (default ./backups)
# Prints machine-readable RESULT lines (UTC) for RPO measurement.
# It does NOT copy offsite: the caller/scheduler must ship the archive
# to object storage and confirm; a same-host copy is not a backup.
set -eu
umask 077
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

for name in DATABASE_URL PLATFORM_DATABASE_URL AUTH_DATABASE_URL BACKUP_ENCRYPTION_KEY; do
  eval "val=\${$name:-}"
  [ -n "$val" ] || {
    echo "backup-full: FAIL $name is not set — refusing partial/plaintext backup" >&2
    exit 1; }
done

# The three DSNs must name three different databases; dumping the same
# DB three times under three labels is a silent coverage hole.
db_name() {
  # postgresql://user:pass@host:5432/dbname?params -> dbname
  printf '%s' "$1" | sed -e 's/[?].*$//' -e 's:.*/::'
}
TENANT_DB="$(db_name "$DATABASE_URL")"
PLATFORM_DB="$(db_name "$PLATFORM_DATABASE_URL")"
AUTH_DB="$(db_name "$AUTH_DATABASE_URL")"
for pair in "$TENANT_DB:$PLATFORM_DB" "$TENANT_DB:$AUTH_DB" "$PLATFORM_DB:$AUTH_DB"; do
  a="${pair%%:*}"; b="${pair##*:}"
  if [ -z "$a" ] || [ "$a" = "$b" ]; then
    echo "backup-full: FAIL DSNs do not name 3 distinct databases (tenant=$TENANT_DB platform=$PLATFORM_DB auth=$AUTH_DB)" >&2
    exit 1
  fi
done
echo "backup-full: databases tenant=$TENANT_DB platform=$PLATFORM_DB auth=$AUTH_DB"
echo "RESULT backup_started_utc=$(date -u +%Y-%m-%dT%H:%M:%SZ)"

OUT="$(sh "$SCRIPT_DIR/backup.sh")"
printf '%s\n' "$OUT"
ARCHIVE="$(printf '%s\n' "$OUT" | sed -n 's/^backup: wrote //p' | tail -n 1)"
[ -n "$ARCHIVE" ] && [ -f "$ARCHIVE" ] || {
  echo "backup-full: FAIL could not locate written archive" >&2; exit 1; }
case "$ARCHIVE" in
  *.enc) ;;
  *) echo "backup-full: FAIL archive is not encrypted: $ARCHIVE" >&2; exit 1 ;;
esac

REQUIRE_ALL_DBS=1 sh "$SCRIPT_DIR/backup-verify.sh" "$ARCHIVE"
echo "RESULT backup_finished_utc=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "RESULT archive=$ARCHIVE"
echo "backup-full: PASS — now copy offsite and confirm the object exists;"
echo "backup-full: until then RPO is not improved."
