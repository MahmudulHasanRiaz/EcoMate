#!/bin/sh
# EcoMate offline database backup (batch2) — no network, no app needed.
# Dumps the tenant, platform and central-auth databases with pg_dump
# into one tar.gz + manifest. Complements (does not replace) the
# in-app db_files backup, which also carries uploads.
#
# Required env:
#   DATABASE_URL           tenant DB DSN
# Optional env:
#   PLATFORM_DATABASE_URL  platform DB DSN (ecomate_platform)
#   AUTH_DATABASE_URL      central auth DB DSN (ecomate_auth)
#   BACKUP_DIR             output dir (default ./backups)
#   BACKUP_ENCRYPTION_KEY  32-byte key (64 hex or base64). When set the
#                          archive is AES-256-GCM encrypted
#                          (scripts/backup-crypto.mjs) and gets a .enc
#                          suffix. Store the key OUTSIDE the backup.
#
# Output: $BACKUP_DIR/ecomate-backup-<UTC timestamp>.tar.gz[.enc]
#         + .sha256 sidecar. Manifest inside lists databases, sizes
#         and sha256 of each dump (never DSNs or secrets).
set -eu
umask 077

: "${DATABASE_URL:?DATABASE_URL is required}"
BACKUP_DIR="${BACKUP_DIR:-./backups}"
mkdir -p "$BACKUP_DIR"
BACKUP_DIR="$(cd "$BACKUP_DIR" && pwd)"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT INT TERM

dump_db() {
  # $1 = env var name, $2 = file name, $3 = label
  eval "url=\${$1:-}"
  if [ -z "$url" ]; then
    echo "backup: $1 not set — $3 database NOT included" >&2
    return 0
  fi
  echo "backup: dumping $3 -> $2"
  pg_dump --format=plain --no-owner --no-acl --clean --if-exists \
    --exclude-schema=ecomate_control --file="$WORK/$2" "$url"
  [ -s "$WORK/$2" ] || { echo "backup: $3 dump is empty" >&2; exit 1; }
}

dump_db DATABASE_URL dump.sql tenant
dump_db PLATFORM_DATABASE_URL platform.sql platform
dump_db AUTH_DATABASE_URL auth.sql auth

# Manifest (names/sizes/hashes only — no credentials).
{
  echo '{'
  echo '  "format": "ecomate-offline-backup",'
  echo '  "version": 1,'
  echo "  \"createdAt\": \"$(date -u +%Y-%m-%dT%H:%M:%SZ)\","
  echo '  "databases": ['
  first=1
  for f in dump.sql platform.sql auth.sql; do
    [ -f "$WORK/$f" ] || continue
    size="$(wc -c < "$WORK/$f" | tr -d ' ')"
    hash="$(sha256sum "$WORK/$f" | awk '{print $1}')"
    [ "$first" -eq 1 ] || echo ','
    first=0
    printf '    {"file": "%s", "sizeBytes": %s, "sha256": "%s"}' "$f" "$size" "$hash"
  done
  echo ''
  echo '  ]'
  echo '}'
} > "$WORK/backup-manifest.json"

ARCHIVE="$BACKUP_DIR/ecomate-backup-$STAMP.tar.gz"
tar -czf "$ARCHIVE" -C "$WORK" .

if [ -n "${BACKUP_ENCRYPTION_KEY:-}" ]; then
  node "$SCRIPT_DIR/backup-crypto.mjs" encrypt "$ARCHIVE" "$ARCHIVE.enc"
  rm -f "$ARCHIVE"
  ARCHIVE="$ARCHIVE.enc"
  echo "backup: archive encrypted (AES-256-GCM)"
fi

sha256sum "$ARCHIVE" > "$ARCHIVE.sha256"
echo "backup: wrote $ARCHIVE"
echo "backup: verify with: sha256sum -c $ARCHIVE.sha256"
