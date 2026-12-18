#!/bin/sh
# EcoMate volume backup (slice-D packet, new).
# The DB backups do not cover the non-DB volumes compose marks
# must-persist: license-data (APP_ENCRYPTION_KEY material),
# platform-exports-data (only copy of a purged tenant), platform-media-
# data (landing/branding bytes), caddy-data/caddy-config (ACME state).
# This script tars explicitly named directories into one encrypted
# archive + sha256 sidecar + manifest.
#
# Usage:
#   VOLUMES="license:/mnt/license-data exports:/mnt/platform-exports-data" \
#   BACKUP_DIR=/path/to/backups BACKUP_ENCRYPTION_KEY=... \
#     sh scripts/volume-backup.sh
#
# Safety:
#   - every source must be named explicitly (label:/abs/path)
#   - refuses "/" and any directory containing PG_VERSION (a live
#     Postgres datadir tar is corrupt-by-construction; DBs are covered
#     by backup-full.sh / PITR, never by file copy)
#   - encryption required unless ALLOW_PLAINTEXT=1 (license-data must
#     never be plaintext; the override exists for throwaway tests)
# Consistency: quiesce writers or accept file-level fuzziness for
# append-mostly volumes (exports/media/caddy). license-data changes
# rarely; back it up after any key rotation, not just on schedule.
set -eu
umask 077
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

: "${VOLUMES:?VOLUMES is required (label:/abs/path ...)}"
BACKUP_DIR="${BACKUP_DIR:-./backups}"
mkdir -p "$BACKUP_DIR"
BACKUP_DIR="$(cd "$BACKUP_DIR" && pwd)"

if [ -z "${BACKUP_ENCRYPTION_KEY:-}" ] && [ "${ALLOW_PLAINTEXT:-0}" != "1" ]; then
  echo "volume-backup: FAIL BACKUP_ENCRYPTION_KEY not set — refusing plaintext volume archive" >&2
  exit 1
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT INT TERM
mkdir "$WORK/stage"

MANIFEST="$WORK/stage/volume-manifest.json"
{
  echo '{'
  echo '  "format": "ecomate-volume-backup",'
  echo '  "version": 1,'
  echo "  \"createdAt\": \"$(date -u +%Y-%m-%dT%H:%M:%SZ)\","
  echo '  "volumes": ['
} > "$MANIFEST"

first=1
for spec in $VOLUMES; do
  label="${spec%%:*}"
  path="${spec#*:}"
  case "$label" in
    ''|*[!A-Za-z0-9._-]*)
      echo "volume-backup: FAIL unsafe label: $label" >&2; exit 1 ;;
  esac
  case "$path" in
    /*) ;;
    *) echo "volume-backup: FAIL $label path must be absolute: $path" >&2; exit 1 ;;
  esac
  [ "$path" != "/" ] || { echo "volume-backup: FAIL refusing to archive /" >&2; exit 1; }
  [ -d "$path" ] || { echo "volume-backup: FAIL $label not a directory: $path" >&2; exit 1; }
  if [ -e "$path/PG_VERSION" ]; then
    echo "volume-backup: FAIL $label ($path) is a Postgres datadir — use backup-full.sh/PITR, never file copy" >&2
    exit 1
  fi
  [ ! -e "$WORK/stage/$label" ] || {
    echo "volume-backup: FAIL duplicate label: $label" >&2; exit 1; }
  echo "volume-backup: archiving $label from $path"
  mkdir "$WORK/stage/$label"
  # Copy contents (not the mountpoint itself) so restore is a plain
  # unpack into a fresh volume. cp -a preserves modes/times/symlinks.
  (cd "$path" && tar -cf - .) | (cd "$WORK/stage/$label" && tar -xf -)
  files="$(find "$WORK/stage/$label" -type f | wc -l | tr -d ' ')"
  bytes="$(du -sk "$WORK/stage/$label" | awk '{print $1 * 1024}')"
  [ "$first" -eq 1 ] || echo ',' >> "$MANIFEST"
  first=0
  printf '    {"label": "%s", "files": %s, "bytesApprox": %s}' \
    "$label" "$files" "$bytes" >> "$MANIFEST"
done
{
  echo ''
  echo '  ]'
  echo '}'
} >> "$MANIFEST"

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
ARCHIVE="$BACKUP_DIR/ecomate-volumes-$STAMP.tar.gz"
tar -czf "$ARCHIVE" -C "$WORK/stage" .
if [ -n "${BACKUP_ENCRYPTION_KEY:-}" ]; then
  node "$SCRIPT_DIR/backup-crypto.mjs" encrypt "$ARCHIVE" "$ARCHIVE.enc"
  rm -f "$ARCHIVE"
  ARCHIVE="$ARCHIVE.enc"
  echo "volume-backup: archive encrypted (AES-256-GCM)"
else
  echo "volume-backup: WARNING plaintext archive (ALLOW_PLAINTEXT=1)" >&2
fi
sha256sum "$ARCHIVE" > "$ARCHIVE.sha256"
echo "RESULT volume_backup_finished_utc=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "RESULT archive=$ARCHIVE"
echo "volume-backup: PASS — copy offsite; store the key separately."
