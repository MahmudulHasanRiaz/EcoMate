#!/bin/sh
# WAL/PITR prep (Packet34 Batch C) — PITR restore drill harness.
# Design: ../WAL-PITR-DESIGN-DEC27.md section 8. UNWIRED prep only.
#
# DRY-RUN BY DEFAULT: prints the drill plan + timing template.
# --execute validates preconditions ONLY (throwaway target dir,
# non-production labels, required env present) and prints the exact
# manual commands. It never fetches, restores, or starts anything:
# the restore itself stays manual and Boss-approved per
# docs/saas/runbooks/06-db-restore.md (scratch first, always).
set -eu

MODE="${1:-dry-run}"
case "$MODE" in
  dry-run|--execute) ;;
  *) echo "usage: $0 [dry-run|--execute]" >&2; exit 1 ;;
esac

cat <<'EOF'
PITR drill checklist (record every timestamp, UTC):
[ ] 0. verify-cluster.sh passed: 1 system_identifier, 3 DBs.
[ ] 1. Sentinels written tenant+platform+auth, T0 noted (UTC).
[ ] 2. Wait >=1 archive cycle (archive_timeout=60s); record
       archiver age + last_archived_wal.   RPO evidence <=300s?
[ ] 3. Throwaway target only; archive_mode=off on the copy;
       separate/no archive prefix (never archive into real chain).
[ ] 4. wal-g backup-fetch <throwaway-datadir> <base-backup>  t_fetch=
[ ] 5. recovery config: restore_command wal-fetch,
       recovery_target_time=T0, recovery_target_action=promote,
       recovery.signal created.
[ ] 6. Start postgres 16 on throwaway datadir; WAL replay.  t_replay=
[ ] 7. Promoted; pg_is_in_recovery()=false.                 t_boot=
[ ] 8. Sentinel present in ALL 3 DBs at same PITR point.
[ ] 9. RLS coverage check + app-role grants + dr-runbook smoke
       (health 200, console+tenant login, storefront, test
       order, queue depths).
[ ] 10. RPO observed = T0 - last archived WAL time (<=5min?)
        RTO measured = t_boot - drill start        (<=2h?)
        Phase budget: fetch+extract <=60m, replay <=30m,
        boot+smoke <=30m.
[ ] 11. Record row in docs/dr-runbook.md drill table.
EOF

if [ "$MODE" = "dry-run" ]; then
  echo "pitr-drill: dry-run only. --execute validates preconditions"
  echo "and prints manual commands; it restores nothing."
  exit 0
fi

case "${PITR_TARGET_ENV:-}" in
  staging|throwaway) ;;
  *) echo "pitr-drill: refusing — set PITR_TARGET_ENV=staging or throwaway" >&2; exit 1 ;;
esac
: "${PITR_DRILL_DATADIR:?set PITR_DRILL_DATADIR to a throwaway directory}"
: "${PITR_DRILL_BASE_BACKUP:?set PITR_DRILL_BASE_BACKUP to a wal-g backup name}"
: "${PITR_DRILL_TARGET_TIME:?set PITR_DRILL_TARGET_TIME to T0 (UTC, ISO8601)}"
case "$PITR_DRILL_DATADIR" in
  *prod*|*production*|/var/lib/postgresql/data|/var/lib/postgresql/data/*)
    echo "pitr-drill: refusing — datadir looks like production/live" >&2
    exit 1 ;;
esac
if [ -e "$PITR_DRILL_DATADIR/PG_VERSION" ]; then
  echo "pitr-drill: refusing — $PITR_DRILL_DATADIR already holds a cluster" >&2
  exit 1
fi

echo "pitr-drill: preconditions OK. Manual commands (run by operator,"
echo "with wal-g env + libsodium key from stored custody, never printed):"
echo "  wal-g backup-fetch \"$PITR_DRILL_DATADIR\" \"$PITR_DRILL_BASE_BACKUP\""
echo "  # append to $PITR_DRILL_DATADIR/postgresql.auto.conf:"
echo "  #   restore_command = 'wal-g wal-fetch %f %p'"
echo "  #   recovery_target_time = '$PITR_DRILL_TARGET_TIME'"
echo "  #   recovery_target_action = 'promote'"
echo "  #   archive_mode = 'off'"
echo "  touch \"$PITR_DRILL_DATADIR/recovery.signal\""
echo "  # start postgres 16 against the throwaway datadir, then"
echo "  # checklist steps 6-11 above. This script restored nothing."
