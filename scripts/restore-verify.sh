#!/bin/sh
# EcoMate restored-DB verification (slice-D packet, new). Read-only.
# Run against the SCRATCH databases after restore-scratch.sh (or a PITR
# drill promotion) and before any smoke/login test. Refuses
# non-scratch-labelled targets: exact row counts are a load, and this
# script must never be pointed at production by habit.
#
# Required env: DATABASE_URL PLATFORM_DATABASE_URL AUTH_DATABASE_URL
#               (scratch-labelled, same rules as restore-scratch.sh)
# Optional env: COUNT_TABLES_TENANT / COUNT_TABLES_PLATFORM /
#               COUNT_TABLES_AUTH — space-separated table names for
#               exact counts (e.g. COUNT_TABLES_TENANT="Order Product").
#               Names are validated as plain identifiers and quoted;
#               a missing table fails the check loudly.
# Output: one line per fact, prefixed with the database label, so the
# drill record can diff backup-time vs restored values.
set -eu

db_name() { printf '%s' "$1" | sed -e 's/[?].*$//' -e 's:.*/::'; }

check_target() {
  eval "dsn=\${$1:-}"
  [ -n "$dsn" ] || { echo "restore-verify: FAIL $1 is not set" >&2; exit 1; }
  case "$dsn" in
    *prod*|*Prod*|*PROD*)
      echo "restore-verify: FAIL $1 looks like production — refusing" >&2; exit 1 ;;
  esac
  name="$(db_name "$dsn")"
  lower="$(printf '%s' "$name" | tr '[:upper:]' '[:lower:]')"
  case "$lower" in
    *scratch*|*drill*|*restore*) ;;
    *) echo "restore-verify: FAIL target '$name' is not scratch-labelled — refusing" >&2
       exit 1 ;;
  esac
  printf '%s' "$dsn"
}

TENANT_DSN="$(check_target DATABASE_URL)"
PLATFORM_DSN="$(check_target PLATFORM_DATABASE_URL)"
AUTH_DSN="$(check_target AUTH_DATABASE_URL)"

psql_ro() {
  # $1 = dsn, $2 = sql ; read-only session, fail on first error
  psql --no-psqlrc --quiet --tuples-only --no-align \
    --set=ON_ERROR_STOP=1 \
    --dbname="$1" \
    -c "SET default_transaction_read_only = on; $2"
}

verify_db() {
  # $1 = label, $2 = dsn, $3 = count-tables env value
  label="$1"; dsn="$2"; tables="$3"
  echo "restore-verify: [$label] database=$(db_name "$dsn")"
  psql_ro "$dsn" "SELECT 'in_recovery=' || pg_is_in_recovery();" \
    | sed "s/^/restore-verify: [$label] /"
  psql_ro "$dsn" "SELECT 'public_tables=' || count(*) FROM pg_tables WHERE schemaname='public';" \
    | sed "s/^/restore-verify: [$label] /"
  psql_ro "$dsn" "SELECT 'db_size=' || pg_size_pretty(pg_database_size(current_database()));" \
    | sed "s/^/restore-verify: [$label] /"
  # Extension presence (pg_trgm loss is the known pre-2026-11-17 trap).
  psql_ro "$dsn" "SELECT 'extensions=' || COALESCE(string_agg(extname, ',' ORDER BY extname), 'none') FROM pg_extension;" \
    | sed "s/^/restore-verify: [$label] /"
  for t in $tables; do
    case "$t" in
      ''|*[!A-Za-z0-9_]*)
        echo "restore-verify: FAIL unsafe table name: $t" >&2; exit 1 ;;
    esac
    psql_ro "$dsn" "SELECT 'count.$t=' || count(*) FROM \"$t\";" \
      | sed "s/^/restore-verify: [$label] /"
  done
}

verify_db tenant "$TENANT_DSN" "${COUNT_TABLES_TENANT:-}"
# Tenant DB only: RLS coverage — tables in public without RLS enabled
# are listed so the operator can diff against scripts/saas/check_rls.sql
# expectations (that script remains the authority; this is the summary).
echo "restore-verify: [tenant] tables_without_rls (review vs check_rls.sql):"
psql_ro "$TENANT_DSN" \
  "SELECT tablename FROM pg_tables t JOIN pg_class c ON c.relname = t.tablename
   WHERE t.schemaname='public' AND NOT c.relrowsecurity ORDER BY 1;" \
  | sed 's/^/restore-verify: [tenant] no_rls=/'
verify_db platform "$PLATFORM_DSN" "${COUNT_TABLES_PLATFORM:-}"
verify_db auth "$AUTH_DSN" "${COUNT_TABLES_AUTH:-}"
echo "restore-verify: PASS (structural) — sentinel/login/order smoke still required"
