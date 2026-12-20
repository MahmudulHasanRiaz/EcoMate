#!/bin/sh
# WAL/PITR prep (Packet34 Batch C) — verify tenant/platform/auth are
# 3 databases in ONE postgres cluster, and collect size/WAL inputs.
# Design: ../WAL-PITR-DESIGN-DEC27.md section 9. UNWIRED prep only.
#
# DRY-RUN BY DEFAULT: prints the read-only SQL it would run.
# --execute runs it via psql against $PITR_VERIFY_DSN_* (staging or
# throwaway). Refuses targets labelled production. Read-only SELECTs
# only; no DSN or secret is printed.
set -eu

MODE="${1:-dry-run}"
case "$MODE" in
  dry-run|--execute) ;;
  *) echo "usage: $0 [dry-run|--execute]" >&2; exit 1 ;;
esac

SQL="SELECT current_database() AS db,
  (pg_control_system()).system_identifier AS system_identifier,
  current_setting('server_version') AS server_version,
  current_setting('data_directory') AS data_directory,
  current_setting('wal_level') AS wal_level,
  current_setting('archive_mode') AS archive_mode,
  current_setting('archive_timeout') AS archive_timeout,
  current_setting('max_connections') AS max_connections,
  current_setting('max_wal_senders') AS max_wal_senders,
  pg_size_pretty(pg_database_size(current_database())) AS db_size;"
ARCHIVER_SQL="SELECT archived_count, failed_count, last_archived_wal,
  last_archived_time,
  COALESCE(EXTRACT(EPOCH FROM now()-last_archived_time)::int::text,'never')
    AS archiver_age_seconds
  FROM pg_stat_archiver;"
WAL_SQL="SELECT pg_current_wal_lsn() AS current_wal_lsn,
  (SELECT wal_records FROM pg_stat_wal) AS wal_records,
  (SELECT pg_size_pretty(wal_bytes) FROM pg_stat_wal) AS wal_bytes_total;"

if [ "$MODE" = "dry-run" ]; then
  echo "verify-cluster: DRY-RUN. Would run these read-only queries"
  echo "against tenant, platform and auth DSNs (in that order):"
  echo "$SQL"
  echo "$ARCHIVER_SQL"
  echo "$WAL_SQL"
  echo "PASS requires: identical system_identifier on all three DSNs."
  echo "Re-run with --execute + PITR_TARGET_ENV=staging|throwaway and"
  echo "PITR_VERIFY_DSN_TENANT / _PLATFORM / _AUTH set (never production)."
  exit 0
fi

case "${PITR_TARGET_ENV:-}" in
  staging|throwaway) ;;
  *) echo "verify-cluster: refusing — set PITR_TARGET_ENV=staging or throwaway" >&2; exit 1 ;;
esac

for name in TENANT PLATFORM AUTH; do
  eval "dsn=\${PITR_VERIFY_DSN_${name}:-}"
  if [ -z "$dsn" ]; then
    echo "verify-cluster: PITR_VERIFY_DSN_${name} is not set" >&2
    exit 1
  fi
  case "$dsn" in
    *prod*|*production*)
      echo "verify-cluster: refusing — ${name} DSN looks like production" >&2
      exit 1 ;;
  esac
done

for name in TENANT PLATFORM AUTH; do
  eval "dsn=\${PITR_VERIFY_DSN_${name}}"
  echo "verify-cluster: ${name} (read-only)..."
  psql --no-psqlrc --set=ON_ERROR_STOP=1 --dbname="$dsn" -c "$SQL"
done
echo "verify-cluster: archiver + WAL (tenant DSN)..."
psql --no-psqlrc --set=ON_ERROR_STOP=1 \
  --dbname="$PITR_VERIFY_DSN_TENANT" -c "$ARCHIVER_SQL" -c "$WAL_SQL"
echo "verify-cluster: compare system_identifier across the three rows;"
echo "identical = one cluster, one WAL stream. Different = stop, re-plan."
