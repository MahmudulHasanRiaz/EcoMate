#!/bin/sh
# EcoMate backup dead-man check (slice-D packet, new).
# A failed backup alerts (OpsAlerts email); a backup that never runs —
# dead worker, dead scheduler, disabled schedule — alerts nobody.
# Run this from cron/monitoring OUTSIDE the app (host cron, uptime
# check, Alertmanager blackbox): exit 0 = newest archive is fresh,
# exit 2 = stale or missing (page), exit 1 = misconfiguration.
#
# Env: BACKUP_DIR     directory holding archives (required)
#      MAX_AGE_HOURS  default 26 (daily 02:00 Dhaka + 2h slack;
#                     PITR base backups use the same 26h bound)
#      PATTERN        default ecomate-backup-*.tar.gz*
#      VERIFY=1       also run backup-verify.sh on the newest archive
#                     (needs BACKUP_ENCRYPTION_KEY for .enc)
set -eu
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

: "${BACKUP_DIR:?BACKUP_DIR is required}"
[ -d "$BACKUP_DIR" ] || {
  echo "freshness: FAIL BACKUP_DIR not a directory: $BACKUP_DIR" >&2; exit 1; }
MAX_AGE_HOURS="${MAX_AGE_HOURS:-26}"
PATTERN="${PATTERN:-ecomate-backup-*.tar.gz*}"

mtime() {
  stat -c %Y "$1" 2>/dev/null || stat -f %m "$1"
}

newest=""
newest_mtime=0
for f in "$BACKUP_DIR"/$PATTERN; do
  [ -f "$f" ] || continue
  case "$f" in *.sha256) continue ;; esac
  m="$(mtime "$f")"
  if [ "$m" -gt "$newest_mtime" ]; then
    newest_mtime="$m"; newest="$f"
  fi
done

if [ -z "$newest" ]; then
  echo "freshness: STALE no archive matching $PATTERN in $BACKUP_DIR" >&2
  exit 2
fi

now="$(date -u +%s)"
age_hours=$(( (now - newest_mtime) / 3600 ))
echo "freshness: newest=$newest age_hours=$age_hours max_age_hours=$MAX_AGE_HOURS"
if [ "$age_hours" -gt "$MAX_AGE_HOURS" ]; then
  echo "freshness: STALE newest backup is ${age_hours}h old (bound ${MAX_AGE_HOURS}h)" >&2
  exit 2
fi

if [ "${VERIFY:-0}" = "1" ]; then
  sh "$SCRIPT_DIR/backup-verify.sh" "$newest"
fi
echo "freshness: OK"
