#!/usr/bin/env bash
# DEC-29 corrupt cross-tenant row scan runner (Packet 21, 2026-12-17).
# READ-ONLY: runs dec29-corrupt-row-scan.sql in one READ ONLY transaction.
# No DDL, no writes. See DEC29-STAGING-RUN.md for the full runbook.
#
# Connection (never printed by this script):
#   Preferred: libpq env vars  PGHOST PGPORT PGDATABASE PGUSER PGPASSWORD
#   Or:        DATABASE_URL=postgres://...   (passed to psql as an argument,
#              briefly visible in the local process list; prefer PG* vars)
# The role MUST see every tenant's rows: BYPASSRLS/superuser, or table owner
# where FORCE RLS is off. This script refuses the false-PASS case (RLS would
# hide rows) unless --allow-rls-risk is given explicitly.
#
# Usage:
#   dec29-corrupt-row-scan.sh [--full-detail] [--allow-rls-risk]
#                             [--statement-timeout 300s] [--log FILE]
# Exit codes: 0 = DEC29_VERDICT=PASS, 3 = FAIL (corrupt/dangling found),
#             2 = refused (RLS visibility risk), 1 = usage/connection/SQL error.
# DEC29_SOFT_VERDICT=REVIEW alone does not change the exit code (review-only).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
sql_file="$here/dec29-corrupt-row-scan.sql"
full_detail=0
allow_rls_risk=0
statement_timeout="${DEC29_STATEMENT_TIMEOUT:-300s}"
log_file=""

while [ $# -gt 0 ]; do
  case "$1" in
    --full-detail) full_detail=1; shift ;;
    --allow-rls-risk) allow_rls_risk=1; shift ;;
    --statement-timeout) statement_timeout="$2"; shift 2 ;;
    --log) log_file="$2"; shift 2 ;;
    -h|--help) sed -n '2,24p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 1 ;;
  esac
done

command -v psql >/dev/null 2>&1 || { echo "psql not found on PATH" >&2; exit 1; }
[ -f "$sql_file" ] || { echo "scan SQL not found: $sql_file" >&2; exit 1; }
if [ -z "${DATABASE_URL:-}" ] && [ -z "${PGDATABASE:-}" ]; then
  echo "Set PGDATABASE/PGHOST/PGUSER/PGPASSWORD (preferred) or DATABASE_URL first." >&2
  exit 1
fi

psql_args=(-X -v ON_ERROR_STOP=1 -v statement_timeout="$statement_timeout" -v full_detail="$full_detail")
if [ -n "${DATABASE_URL:-}" ]; then
  psql_args+=("$DATABASE_URL")
fi

# --- RLS visibility guard ---------------------------------------------------
# OK when the role bypasses RLS, or when no tenant table can hide rows from
# it (owner + RLS enabled-but-not-forced still sees everything; a non-owner
# role with RLS enabled, or anyone under FORCE RLS without BYPASSRLS, does
# not). Anything else is a false-PASS risk and is refused by default.
visibility="$(psql "${psql_args[@]}" -tA -c "
SELECT CASE
  WHEN (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user)
    THEN 'OK bypassrls/superuser'
  WHEN EXISTS (
    SELECT 1 FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute at ON at.attrelid = c.oid AND at.attname = 'tenant_id' AND at.attnum > 0
    WHERE n.nspname = 'public' AND c.relkind = 'r'
      AND (c.relforcerowsecurity
           OR (c.relrowsecurity AND c.relowner <> (SELECT oid FROM pg_roles WHERE rolname = current_user))))
    THEN 'RISK rls-may-hide-rows user=' || current_user
  ELSE 'OK owner-no-force-rls'
END;")"
echo "DEC29_VISIBILITY $visibility"
case "$visibility" in
  OK*) ;;
  *)
    if [ "$allow_rls_risk" -ne 1 ]; then
      echo "REFUSED: this role may not see all tenants' rows; a PASS would be meaningless." >&2
      echo "Re-run as a BYPASSRLS/superuser (or owner) role. See DEC29-STAGING-RUN.md." >&2
      exit 2
    fi
    echo "WARNING: --allow-rls-risk given; results may under-count." >&2
    ;;
esac

# --- Run the scan -----------------------------------------------------------
run_scan() {
  psql "${psql_args[@]}" -f "$sql_file"
}
if [ -n "$log_file" ]; then
  run_scan | tee "$log_file"
  output="$(cat "$log_file")"
else
  output="$(run_scan)"
  printf '%s\n' "$output"
fi

verdict="$(printf '%s\n' "$output" | grep -o 'DEC29_VERDICT=[A-Z]*' | head -n1 || true)"
soft="$(printf '%s\n' "$output" | grep -o 'DEC29_SOFT_VERDICT=[A-Z]*' | head -n1 || true)"
echo "DEC29_RESULT ${verdict:-DEC29_VERDICT=MISSING} ${soft:-DEC29_SOFT_VERDICT=MISSING}"
case "$verdict" in
  DEC29_VERDICT=PASS) exit 0 ;;
  DEC29_VERDICT=FAIL) exit 3 ;;
  *) echo "No verdict in scan output; treat as error, not as PASS." >&2; exit 1 ;;
esac
