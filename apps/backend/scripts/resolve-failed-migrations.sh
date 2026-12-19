#!/bin/sh
# resolve-failed-migrations.sh
#
# Self-healing pre-flight for `prisma migrate deploy`.
#
# Problem: a single failed migration row in `_prisma_migrations` (started_at set,
# finished_at NULL, rolled_back_at NULL) makes `migrate deploy` refuse to run
# anything (P3009) until a human runs `prisma migrate resolve`. In containers
# that auto-migrate on boot this bricks every redeploy until it is fixed by hand.
#
# This script detects those rows and resolves the KNOWN one(s) safely:
#   - First runs fix-p2039.sql (P2039 FK repair — must happen before reconciliation)
#   - Then reconciles the HR-domain base schema (see reconcile-hr-base.sql) so a
#     rolled-back migration can actually re-apply after drift (P3018 fix).
#   - If the migration's DDL verifiably landed  -> `resolve --applied`
#   - If the migration's DDL verifiably did NOT -> `resolve --rolled-back`
#   - Any migration we cannot classify         -> ABORT (fail safe, never guess)
#
# The DDL-present probe per migration lives in probe_ddl(). Add entries there.
# Unknown migrations stop startup with a clear message instead of risking a
# corrupt/incomplete schema from an automated --applied.
#
# v2: Added probes for ALL HR-domain migrations (not just payslip_lifecycle_groundwork).
#     Added deduplication for multiple failed rows with the same migration name.
#     Added fix-p2039.sql execution before reconciliation.
# v3: Added probes for all Courier Settlement migrations (20260927/28) so redeploy
#     self-heals settlement migration failures without manual intervention.
# v4: Startup ensures pgcrypto (gen_random_uuid defaults failed silently without it).
#     Smart UNKNOWN recovery for known type-conflict migrations: when a migration
#     failed with P3018 because a db-push-era enum type already exists while none
#     of its tables do, the orphan type is dropped ONLY if no existing table uses
#     it (or every dependent table is empty), then the probe re-runs and the
#     migration resolves as rolled back so deploy retries it. Anything unsafe or
#     unlisted still aborts (fail safe, never guess).
# v5: Probe for 20261204040000_external_order_channel_backfill (data-only,
#     idempotent). Leftover rows -> rolled back so the corrected migration
#     (tenant-guard-safe) re-applies; none left -> applied.
# v6: Probe for 20261208180000_trigram_like_leakproof + ensure_trgm_leakproof
#     boot re-assert (pg_dump/restore drops proleakproof on built-ins).
# v7: Probe for 20261209090000_sync_round3_indexes (six new indexes +
#     two prefix-superseded drops, one transaction).
# v8: Probe for 20261209100000_order_stock_write_indexes (5 write-path
#     indexes; all-or-none classification).
# v9: Probe for 20261209110000_drop_exact_duplicate_indexes (11 exact-
#     duplicate non-unique indexes dropped; all-or-none classification).
# v10: Probe for 20261209120000_marketing_product_assignment (one new
#     table + RLS; table presence classifies applied/not-applied).
# v11: Probe for 20261209230000_order_status_transition_writer (writer
#     function + 2 triggers + 2 partial uniques; all-or-none).
# v12: Probe for 20261210010000_tenant_scoped_identity_uniques (3 global
#     betterAuthUserId uniques -> tenant-scoped; BlockSettings +
#     AttendanceSettings PKs -> (tenant_id, id); all-or-none).
# v13: Probe for 20261210020000_multiple_courier_accounts (new
#     CourierChannelAssignment table + account columns; table presence
#     classifies applied/not-applied, one transaction).
# v15: Probe for 20261210120000_admin_activity_logs (new
#     AdminActivityLog table + RLS + backfill; table+indexes classify).
# v14: Probe for 20261210040000_courier_webhook_event (new
#     CourierWebhookEvent ledger table + RLS + 4 indexes; table +
#     index presence classifies applied/not-applied, one transaction).
# v16: Probe for 20261210130000_tenant_backup_fields (5 additive
#     BackupJob columns, idempotent ADD COLUMN IF NOT EXISTS; all 5
#     -> applied, fewer -> rolled back so re-apply fills the rest).
# v17: Probes for 20261210140000_order_sms_log (OrderSmsLog table +
#     4 indexes; all-or-none) and 20261210150000_landing_page_custom_js
#     (one additive LandingPage.customJs column, IF NOT EXISTS;
#     present -> applied, absent -> rolled back so re-apply fills it).
# v18: Probe for 20261210160000_inbox_messaging_features (4 additive
#     columns + InboxMessageReaction table/indexes, all IF NOT EXISTS;
#     everything present -> applied, anything missing -> rolled back
#     so re-apply fills only the missing pieces).
# v20: 20261211210000 ordering fix (drop global unique before backfill
#     insert). Fresh DBs (prod) applied the old file successfully, so
#     heal its recorded checksum old->new or migrate deploy refuses
#     (modified-after-applied). Staging failed/rolled back: no heal,
#     fixed file re-applies via v19 probe.
# v21: Probe for 20261220010000_audit_round2b_indexes (10 additive
#     indexes, all IF NOT EXISTS; all present -> applied, anything
#     missing -> rolled back so re-apply fills the rest).
# v19: Probe for 20261211210000_payment_option_tenant_scope
#     (PaymentOption tenant_id + per-tenant backfill + composite FKs +
#     RLS; all DDL idempotent, backfill guarded by NOT EXISTS and
#     global rows deleted only after copies exist. Tenant column +
#     unique index + 3 composite FKs + RLS policy -> applied;
#     anything missing -> rolled back so re-apply completes it).

set -e

: "${DATABASE_URL:?resolve-failed-migrations.sh requires DATABASE_URL}"

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"

# --- Step 0a: pgcrypto (idempotent; must precede every migration) -----------------
# Some client DBs lack the extension, so CREATE TABLE with a gen_random_uuid()
# default fails — previously a silent failure that left partial state behind.
ensure_pgcrypto() {
  echo "[Startup] Ensuring pgcrypto extension (gen_random_uuid() defaults)..."
  if psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q -c 'CREATE EXTENSION IF NOT EXISTS "pgcrypto";' 2>&1; then
    echo "[Startup] pgcrypto ready."
  else
    echo "[Startup] FATAL: could not ensure pgcrypto extension."
    exit 1
  fi
}

# --- Step 0b: trigram LIKE/ILIKE leakproof (idempotent; re-asserted per boot) ---
# Migration 20261208180000_trigram_like_leakproof marks
# pg_catalog.textlike/texticlike LEAKPROOF so the planner can use the
# gin_trgm_ops indexes under FORCE RLS for the ecomate_app runtime role.
# pg_dump/restore does NOT carry proleakproof for built-in functions, so a
# restored database silently loses the marking and search falls back to
# seq scans. Re-asserting on every boot (same pattern as ensure_pgcrypto)
# heals that. ALTER FUNCTION ... LEAKPROOF needs superuser: DATABASE_URL
# is the postgres bootstrap superuser, so this normally applies. If a
# deployment ever migrates as a non-superuser, warn loudly and continue —
# search still works (seq scan, as before this change); never brick boot
# over a performance marking.
ensure_trgm_leakproof() {
  echo "[Startup] Ensuring textlike/texticlike LEAKPROOF (trigram indexes under RLS)..."
  if psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q <<'SQL'
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND rolsuper) THEN
    ALTER FUNCTION pg_catalog.textlike(text, text) LEAKPROOF;
    ALTER FUNCTION pg_catalog.texticlike(text, text) LEAKPROOF;
  ELSE
    RAISE WARNING 'not superuser: textlike/texticlike left NOT LEAKPROOF; trigram indexes unused under RLS (seq scan)';
  END IF;
END $$;
SQL
  then
    echo "[Startup] Trigram leakproof marking ensured."
  else
    echo "[Startup] WARN: could not ensure trigram leakproof marking (non-fatal; search uses seq scan under RLS)."
  fi
}

# --- Step 0: Fix P2039 (FK constraint repair) -----------------------------------
# Must run BEFORE reconciliation so the FK exists when reconcile checks for it.
fix_p2039() {
  FIX_SQL="${SCRIPT_DIR}/fix-p2039.sql"
  if [ -f "$FIX_SQL" ]; then
    echo "[Startup] Running P2039 FK fix (Employee.betterAuthUser relation)..."
    if PGOPTIONS='-c client_min_messages=warning' psql "$DATABASE_URL" -v ON_ERROR_STOP=0 -q -f "$FIX_SQL" 2>&1; then
      echo "[Startup] P2039 FK fix applied."
    else
      echo "[Startup] WARN: P2039 fix had errors (non-fatal, continuing)."
    fi
  fi
}

# --- Step 1: Reconcile HR base schema -------------------------------------------
apply_reconcile() {
  RECONCILE_SQL="${SCRIPT_DIR}/reconcile-hr-base.sql"
  if [ -f "$RECONCILE_SQL" ]; then
    echo "[Startup] Applying HR base reconciliation (heals missing base objects)..."
    if PGOPTIONS='-c client_min_messages=warning' psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q -f "$RECONCILE_SQL" 2>&1; then
      echo "[Startup] HR base reconciliation applied (no-op when everything exists)."
    else
      echo "[Startup] FATAL: HR base reconciliation failed."
      exit 1
    fi
  else
    echo "[Startup] WARN: reconciliation file not found at $RECONCILE_SQL — skipping."
  fi
}

# --- Failed migration detection -------------------------------------------------
# Returns unique migration names (deduplicates if same name appears multiple times).
# Fresh database: `_prisma_migrations` does not exist yet (migrate deploy
# creates it on its first run). No failed migration can exist, so return
# empty instead of failing — otherwise the backend cannot boot on a fresh
# database at all (the query errors, `set -e` aborts startup before migrate
# deploy ever runs). Proven live on the SaaS first-deploy path, 2026-11-17.
failed_migrations() {
  if ! psql "$DATABASE_URL" -tAc \
    "SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = '_prisma_migrations';" \
    | grep -q 1; then
    return 0
  fi
  psql "$DATABASE_URL" -tAc \
    'SELECT DISTINCT migration_name FROM "_prisma_migrations"
     WHERE "started_at" IS NOT NULL AND "finished_at" IS NULL
       AND "rolled_back_at" IS NULL
     ORDER BY migration_name;'
}

# --- DDL probes per migration ---------------------------------------------------
# probe_ddl <migration_name> -> prints "APPLIED" | "NOT_APPLIED" | "UNKNOWN"
probe_ddl() {
  case "$1" in
    20260823120001_add_payslip_lifecycle_groundwork)
      # DDL: enum PayslipStatus + 'reviewed' + 'partially_paid';
      #      Payslip table + reviewedAt/approvedAt/periodKey columns.
      enum_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
           WHERE t.typname = 'PayslipStatus'
             AND e.enumlabel IN ('reviewed','partially_paid');"
      )"
      col_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM information_schema.columns
           WHERE table_name = 'Payslip'
             AND column_name IN ('reviewedAt','approvedAt','periodKey');"
      )"
      if [ "$enum_count" = "2" ] && [ "$col_count" = "3" ]; then
        echo "APPLIED"
      elif [ "$enum_count" = "0" ] && [ "$col_count" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20260823130000_add_employment_domain)
      # DDL: enum EmployeeStatus + 'on_leave','suspended';
      #      Employee.reportingToId + EmploymentHistory + WeeklyOff tables.
      emp_status="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
           WHERE t.typname = 'EmployeeStatus'
             AND e.enumlabel IN ('on_leave','suspended');"
      )"
      col_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM information_schema.columns
           WHERE table_name = 'Employee' AND column_name = 'reportingToId';"
      )"
      tbl_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_tables WHERE schemaname='public'
           AND tablename IN ('EmploymentHistory','WeeklyOff');"
      )"
      if [ "$emp_status" = "2" ] && [ "$col_count" = "1" ] && [ "$tbl_count" = "2" ]; then
        echo "APPLIED"
      elif [ "$emp_status" = "0" ] && [ "$col_count" = "0" ] && [ "$tbl_count" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20260824000000_add_hr_ledgers)
      # DDL: enums EarningType/DeductionType/LedgerStatus;
      #      EmployeeEarning + EmployeeDeduction tables; SalaryStructure.effectiveTo.
      enum_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_type t WHERE t.typname IN ('EarningType','DeductionType','LedgerStatus');"
      )"
      tbl_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_tables WHERE schemaname='public'
           AND tablename IN ('EmployeeEarning','EmployeeDeduction');"
      )"
      eff_col="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM information_schema.columns
           WHERE table_name = 'SalaryStructure' AND column_name = 'effectiveTo';"
      )"
      if [ "$enum_count" = "3" ] && [ "$tbl_count" = "2" ] && [ "$eff_col" = "1" ]; then
        echo "APPLIED"
      elif [ "$enum_count" = "0" ] && [ "$tbl_count" = "0" ] && [ "$eff_col" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20260825000000_payroll_lifecycle_and_payments)
      # DDL: PayrollPayment table + Payslip.employeeId_periodKey unique index.
      tbl="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_tables WHERE schemaname='public' AND tablename='PayrollPayment';"
      )"
      idx="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_indexes WHERE indexname='Payslip_employeeId_periodKey_key';"
      )"
      if [ "$tbl" = "1" ] && [ "$idx" = "1" ]; then
        echo "APPLIED"
      elif [ "$tbl" = "0" ] && [ "$idx" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20260826000000_add_commissions)
      # DDL: CommissionAmountType enum + CommissionRule + CommissionEarning tables.
      enum="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_type t WHERE t.typname = 'CommissionAmountType';"
      )"
      tbl="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_tables WHERE schemaname='public'
           AND tablename IN ('CommissionRule','CommissionEarning');"
      )"
      if [ "$enum" = "1" ] && [ "$tbl" = "2" ]; then
        echo "APPLIED"
      elif [ "$enum" = "0" ] && [ "$tbl" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20260827000000_add_hr_leave)
      # DDL: LeaveStatus enum + LeaveType + LeaveRequest tables.
      enum="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_type t WHERE t.typname = 'LeaveStatus';"
      )"
      tbl="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_tables WHERE schemaname='public'
           AND tablename IN ('LeaveType','LeaveRequest');"
      )"
      if [ "$enum" = "1" ] && [ "$tbl" = "2" ]; then
        echo "APPLIED"
      elif [ "$enum" = "0" ] && [ "$tbl" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20260827000001_seed_hr_leave_types)
      # DDL: rows in LeaveType table.
      count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM \"LeaveType\";"
      )"
      if [ "$count" -gt 0 ] 2>/dev/null; then
        echo "APPLIED"
      else
        echo "NOT_APPLIED"
      fi
      ;;

    20260828000000_add_attendance)
      # DDL: AttendanceStatus enum + AttendanceRecord table.
      enum="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_type t WHERE t.typname = 'AttendanceStatus';"
      )"
      tbl="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_tables WHERE schemaname='public' AND tablename='AttendanceRecord';"
      )"
      if [ "$enum" = "1" ] && [ "$tbl" = "1" ]; then
        echo "APPLIED"
      elif [ "$enum" = "0" ] && [ "$tbl" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20260829000000_add_hr_domain_enums)
      # DDL: EmployeeGender, AttendanceMethod, AttendanceModeSetting, etc. enums.
      enum_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_type t WHERE t.typname IN (
            'EmployeeGender','AttendanceMethod','AttendanceModeSetting',
            'AttendanceSessionSource','BankAccountType','BankVerificationStatus',
            'AttendanceDeviceSyncStatus','AttendanceEventType','AttendanceEventStatus'
          );"
      )"
      if [ "$enum_count" = "9" ]; then
        echo "APPLIED"
      elif [ "$enum_count" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20260829000001_add_employee_hr_profile_fields)
      # DDL: Employee.dateOfBirth, gender, nationality, nidNumber, etc. columns.
      col_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM information_schema.columns
           WHERE table_name = 'Employee' AND column_name IN (
             'dateOfBirth','gender','nationality','nidNumber',
             'presentAddress','permanentAddress','emergencyContactName',
             'emergencyContactPhone','emergencyContactRelation',
             'confirmationDate','exitReason','attendanceMethod'
           );"
      )"
      if [ "$col_count" = "12" ]; then
        echo "APPLIED"
      elif [ "$col_count" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20260829000002_add_employee_bank_account)
      # DDL: EmployeeBankAccount table.
      tbl="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_tables WHERE schemaname='public' AND tablename='EmployeeBankAccount';"
      )"
      if [ "$tbl" = "1" ]; then
        echo "APPLIED"
      elif [ "$tbl" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20260829000003_add_attendance_settings)
      # DDL: AttendanceSettings table.
      tbl="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_tables WHERE schemaname='public' AND tablename='AttendanceSettings';"
      )"
      if [ "$tbl" = "1" ]; then
        echo "APPLIED"
      elif [ "$tbl" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20260829000004_attendance_day_session_break)
      # DDL: AttendanceDay, AttendanceSession, AttendanceBreak tables.
      tbl="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_tables WHERE schemaname='public'
           AND tablename IN ('AttendanceDay','AttendanceSession','AttendanceBreak');"
      )"
      if [ "$tbl" = "3" ]; then
        echo "APPLIED"
      elif [ "$tbl" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20260829000005_add_attendance_adjustment)
      # DDL: AttendanceAdjustment table.
      tbl="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_tables WHERE schemaname='public' AND tablename='AttendanceAdjustment';"
      )"
      if [ "$tbl" = "1" ]; then
        echo "APPLIED"
      elif [ "$tbl" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20260829000006_add_attendance_device_tables)
      # DDL: AttendanceDevice, DeviceEmployeeMapping, RawAttendanceEvent tables.
      tbl="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_tables WHERE schemaname='public'
           AND tablename IN ('AttendanceDevice','DeviceEmployeeMapping','RawAttendanceEvent');"
      )"
      if [ "$tbl" = "3" ]; then
        echo "APPLIED"
      elif [ "$tbl" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20260830000000_hr_hardening_actors)
      # DDL: Payslip.reviewedById, approvedById; SalaryStructure.createdById, updatedById.
      col_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM information_schema.columns
           WHERE (table_name = 'Payslip' AND column_name IN ('reviewedById','approvedById'))
              OR (table_name = 'SalaryStructure' AND column_name IN ('createdById','updatedById'));"
      )"
      if [ "$col_count" = "4" ]; then
        echo "APPLIED"
      elif [ "$col_count" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20260830000001_hr_commission_reversal)
      # DDL: CommissionReversal table.
      tbl="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_tables WHERE schemaname='public' AND tablename='CommissionReversal';"
      )"
      if [ "$tbl" = "1" ]; then
        echo "APPLIED"
      elif [ "$tbl" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20260830000002_hr_payment_void)
      # DDL: PayrollPayment.voidedAt, voidedById, voidReason columns.
      col_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM information_schema.columns
           WHERE table_name = 'PayrollPayment'
             AND column_name IN ('voidedAt','voidedById','voidReason');"
      )"
      if [ "$col_count" = "3" ]; then
        echo "APPLIED"
      elif [ "$col_count" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20260831000000_add_hr_phase2_audit_fields)
      # DDL: EmploymentHistoryField enum + personalInformation/employmentInformation/bankAccount;
      #      EmployeeBankAccount.verificationNote.
      enum_vals="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
           WHERE t.typname = 'EmploymentHistoryField'
             AND e.enumlabel IN ('personalInformation','employmentInformation','bankAccount');"
      )"
      col="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM information_schema.columns
           WHERE table_name = 'EmployeeBankAccount' AND column_name = 'verificationNote';"
      )"
      if [ "$enum_vals" = "3" ] && [ "$col" = "1" ]; then
        echo "APPLIED"
      elif [ "$enum_vals" = "0" ] && [ "$col" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20260927000100_courier_settlement_core)
      # DDL: CourierSettlementInvoiceState enum + CourierSettlementInvoice table.
      enum_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_type t WHERE t.typname = 'CourierSettlementInvoiceState';"
      )"
      tbl_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_tables WHERE schemaname='public' AND tablename='CourierSettlementInvoice';"
      )"
      if [ "$enum_count" = "1" ] && [ "$tbl_count" = "1" ]; then
        echo "APPLIED"
      elif [ "$enum_count" = "0" ] && [ "$tbl_count" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20260927000200_courier_settlement_revision_activity)
      # DDL: CourierSettlementActivityAction gains 'ACKNOWLEDGED' enum value.
      enum_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
           WHERE t.typname = 'CourierSettlementActivityAction' AND e.enumlabel = 'ACKNOWLEDGED';"
      )"
      if [ "$enum_count" = "1" ]; then
        echo "APPLIED"
      elif [ "$enum_count" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20260927000300_courier_settlement_adjusted_state)
      # DDL: CourierSettlementInvoiceState gains 'ADJUSTED' + 'RECONCILED' enum values.
      enum_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
           WHERE t.typname = 'CourierSettlementInvoiceState' AND e.enumlabel IN ('ADJUSTED','RECONCILED');"
      )"
      if [ "$enum_count" = "2" ]; then
        echo "APPLIED"
      elif [ "$enum_count" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20260928000100_fix_ledger_funding_type_enum)
      # DDL: MarketingFundingLedger.fundingType cast from TEXT to MarketingFundingType enum.
      col_type="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT udt_name FROM information_schema.columns
           WHERE table_name = 'MarketingFundingLedger' AND column_name = 'fundingType';"
      )"
      if [ "$col_type" = "MarketingFundingType" ]; then
        echo "APPLIED"
      elif [ "$col_type" = "text" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20260928000110_align_schema_db_drift)
      # DDL: JournalEntry.marketingPaymentId column dropped.
      col_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM information_schema.columns
           WHERE table_name = 'JournalEntry' AND column_name = 'marketingPaymentId';"
      )"
      if [ "$col_count" = "0" ]; then
        echo "APPLIED"
      elif [ "$col_count" = "1" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20260928000200_courier_settlement_scalability)
      # DDL: CourierSettlementFinanceRuleVersion table created.
      tbl_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_tables WHERE schemaname='public' AND tablename='CourierSettlementFinanceRuleVersion';"
      )"
      if [ "$tbl_count" = "1" ]; then
        echo "APPLIED"
      elif [ "$tbl_count" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20260928000300_invoice_source_headers)
      # DDL: CourierSettlementInvoice.sourceHeaders column added.
      col_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM information_schema.columns
           WHERE table_name = 'CourierSettlementInvoice' AND column_name = 'sourceHeaders';"
      )"
      if [ "$col_count" = "1" ]; then
        echo "APPLIED"
      elif [ "$col_count" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20261001000100_hr_shift_preset_and_overtime)
      table_count="$(
        psql "$DATABASE_URL" -t -A -c \
          "SELECT count(*) FROM information_schema.tables
           WHERE table_schema = 'public' AND table_name = 'ShiftPreset';"
      )"
      if [ "$table_count" = "1" ]; then
        echo "APPLIED"
      elif [ "$table_count" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20261002000100_hr_tasks_and_order_staff_performance)
      table_count="$(
        psql "$DATABASE_URL" -t -A -c \
          "SELECT count(*) FROM information_schema.tables
           WHERE table_schema = 'public' AND table_name = 'TaskTimeEntry';"
      )"
      if [ "$table_count" = "1" ]; then
        echo "APPLIED"
      elif [ "$table_count" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20261014000200_void_placeholder_payments)
      # DDL+data: PaymentStatus gains 'VOID'; legacy cash/UNPAID rows are
      # VOID-marked (never deleted); blank order snapshots backfilled.
      # All writes are idempotent (guarded ADD VALUE + WHERE-clause UPDATEs),
      # so a retry after resolve --rolled-back is safe.
      # APPLIED iff the value exists AND no placeholder is left behind.
      # Value present + placeholders left = ambiguous (partial failure vs new
      # placeholders written post-migration) -> UNKNOWN, human investigates.
      enum_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
           WHERE t.typname = 'PaymentStatus' AND e.enumlabel = 'VOID';"
      )"
      leftover_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM \"Payment\"
           WHERE \"gatewayCode\" = 'cash' AND \"status\" = 'UNPAID';"
      )"
      if [ "$enum_count" = "1" ] && [ "$leftover_count" = "0" ]; then
        echo "APPLIED"
      elif [ "$enum_count" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20261031140000_access_preset_permissions_repair)
      # DDL: AccessPreset.permissions retyped to TEXT[] (Prisma String[]).
      # The migration is conditional and idempotent; its end state is
      # exactly "the column is _text". Any other existing shape means the
      # repair did NOT land (or stopped in a safely re-runnable state) ->
      # rolled back, and the corrected migration re-applies on this boot.
      col_type="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT udt_name FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = 'AccessPreset'
             AND column_name = 'permissions';"
      )"
      if [ "$col_type" = "_text" ]; then
        echo "APPLIED"
      elif [ -n "$col_type" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20261113160000_storefront_fully_dynamic)
      # DDL: JobPosting/JobApplication/StoreLocation/SupportEnquiry tables +
      # CmsPage.metaDescription/ogImage/effectiveDate/version columns.
      # The SystemSetting backfill is conditional on existing User rows, so
      # it is not part of the probe.
      tbl_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_tables WHERE schemaname='public'
           AND tablename IN ('JobPosting','JobApplication','StoreLocation','SupportEnquiry');"
      )"
      col_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM information_schema.columns
           WHERE table_name = 'CmsPage'
             AND column_name IN ('metaDescription','ogImage','effectiveDate','version');"
      )"
      if [ "$tbl_count" = "4" ] && [ "$col_count" = "4" ]; then
        echo "APPLIED"
      elif [ "$tbl_count" = "0" ] && [ "$col_count" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20261113233000_order_counter_per_family)
      # DDL: OrderCounter.family column + PK widened (date) -> (date, family);
      # seed fans each shared YYMMDD date out to all six families.
      # NOTE: the fan-out check references the "family" column, so it may
      # only run once the column exists — otherwise psql errors and the
      # probe cannot classify (fail safe -> UNKNOWN).
      fam_col="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM information_schema.columns
           WHERE table_name = 'OrderCounter' AND column_name = 'family';"
      )"
      pk_cols="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM information_schema.key_column_usage
           WHERE table_schema = 'public' AND table_name = 'OrderCounter'
             AND constraint_name = 'OrderCounter_pkey';"
      )"
      if [ "$fam_col" = "0" ]; then
        echo "NOT_APPLIED"
      elif [ "$fam_col" = "1" ] && [ "$pk_cols" = "2" ]; then
        bad_dates="$(
          psql "$DATABASE_URL" -tAc \
            "SELECT count(*) AS missing_families FROM (
               SELECT \"date\" FROM \"OrderCounter\"
               WHERE \"family\" = 'ORD' AND \"date\" ~ '^[0-9]{6}$'
               GROUP BY \"date\" HAVING count(*) < 6
             ) AS bad;"
        )"
        if [ "$bad_dates" = "0" ]; then
          echo "APPLIED"
        else
          echo "UNKNOWN"
        fi
      else
        echo "UNKNOWN"
      fi
      ;;

    20261122150000_central_commerce_enums)
      # DDL-only (central-commerce Phase 9, SaaS): 14 enums, no tables.
      enum_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_type t WHERE t.typname IN ('StoreKind','StoreStatus','StoreHealthState','StoreAssignmentSource','FieldOwnership','OwnershipEvidence','SyncRunScope','SyncRunStatus','SyncTriggerType','SyncItemStatus','SyncObjectType','SyncIssueStatus','SalesChannelType','MarketingChannel');"
      )"
      if [ "$enum_count" = "14" ]; then
        echo "APPLIED"
      elif [ "$enum_count" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20261122150100_central_commerce_stores)
      # DDL (central-commerce Phase 9, SaaS): Store + StoreCredential +
      # StoreHealthCheck tables (+ RLS policies/triggers).
      tbl_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_tables WHERE schemaname='public'
           AND tablename IN ('Store','StoreCredential','StoreHealthCheck');"
      )"
      if [ "$tbl_count" = "3" ]; then
        echo "APPLIED"
      elif [ "$tbl_count" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20261122150200_central_commerce_assignments)
      # DDL (central-commerce Phase 9, SaaS): ProductStoreAssignment +
      # StoreAvailabilityRule + ProductStoreFieldState tables.
      tbl_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_tables WHERE schemaname='public'
           AND tablename IN ('ProductStoreAssignment','StoreAvailabilityRule','ProductStoreFieldState');"
      )"
      if [ "$tbl_count" = "3" ]; then
        echo "APPLIED"
      elif [ "$tbl_count" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20261122150300_central_commerce_sync)
      # DDL (central-commerce Phase 9, SaaS): SyncRun + SyncRunItem +
      # SyncAttempt + StoreSyncIssue + StoreWebhookDelivery tables.
      tbl_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_tables WHERE schemaname='public'
           AND tablename IN ('SyncRun','SyncRunItem','SyncAttempt','StoreSyncIssue','StoreWebhookDelivery');"
      )"
      if [ "$tbl_count" = "5" ]; then
        echo "APPLIED"
      elif [ "$tbl_count" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20261122150400_central_commerce_mappings)
      # DDL (central-commerce Phase 9, SaaS): 7 mapping tables.
      tbl_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_tables WHERE schemaname='public'
           AND tablename IN ('StoreProductMapping','StoreVariantMapping','StoreCategoryMapping','StoreSkuMapping','StoreMediaMapping','StoreOrderMapping','StoreOrderStatusMap');"
      )"
      if [ "$tbl_count" = "7" ]; then
        echo "APPLIED"
      elif [ "$tbl_count" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20261122150500_central_commerce_order_fields)
      # DDL (central-commerce Phase 9, SaaS): 7 Order columns (P6
      # provenance + P8 canonical) + FKs + tenant-first indexes.
      col_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM information_schema.columns
           WHERE table_name = 'Order'
             AND column_name IN ('storeId','externalOrderId','ingestFlags','storeMetadata','salesChannelType','showroomId','marketingChannel');"
      )"
      if [ "$col_count" = "7" ]; then
        echo "APPLIED"
      elif [ "$col_count" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20261204040000_external_order_channel_backfill)
      # Data-only, idempotent backfill (no DDL). Its end state is exactly
      # "no external-store order still has a NULL canonical channel".
      # Leftover rows mean the update did not land (the original version
      # tripped the tenant_id_guard trigger: a cross-tenant migrator update
      # has no app.tenant_id) -> NOT_APPLIED, so the corrected migration
      # re-applies on this boot. No leftovers -> APPLIED. Re-running is
      # harmless either way: the WHERE clause only touches NULL rows.
      # Order has FORCE RLS: only a superuser/BYPASSRLS migrator can see
      # every tenant's rows. Without that, a 0 count would prove nothing,
      # so refuse to classify instead of guessing APPLIED.
      can_see_all="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT CASE WHEN rolsuper OR rolbypassrls THEN 1 ELSE 0 END
           FROM pg_roles WHERE rolname = current_user;"
      )"
      leftover_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM \"Order\"
           WHERE \"channel\" IS NULL
             AND \"sourcePlatform\" = 'EXTERNAL_STORE';"
      )"
      if [ "$can_see_all" != "1" ]; then
        echo "UNKNOWN"
      elif [ "$leftover_count" = "0" ]; then
        echo "APPLIED"
      elif [ -n "$leftover_count" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20261207150000_media_folders)
      # DDL: Media.folder column + tenant-first index; MediaFolder table
      # (tenant_id/id/path/createdAt/updatedAt) + unique (tenant_id, path)
      # + tenant index. RLS/policy/trigger are part of the same migration
      # but are not probed: they only exist once the table does, and the
      # column+table+index triple already separates applied from absent.
      # NOTE: the backfill UPDATEs (products/branding folders) are data,
      # not DDL — if the DDL landed but the backfill did not run, this
      # still probes APPLIED and rows stay at the library root ('');
      # re-run the backfill by hand in that case, it is cosmetic only.
      col="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM information_schema.columns
           WHERE table_name = 'Media' AND column_name = 'folder';"
      )"
      tbl="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_tables WHERE schemaname='public' AND tablename='MediaFolder';"
      )"
      idx="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_indexes WHERE indexname IN ('Media_tenant_id_folder_idx','MediaFolder_tenant_id_path_key','MediaFolder_tenant_id_idx');"
      )"
      if [ "$col" = "1" ] && [ "$tbl" = "1" ] && [ "$idx" = "3" ]; then
        echo "APPLIED"
      elif [ "$col" = "0" ] && [ "$tbl" = "0" ] && [ "$idx" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20261208180000_trigram_like_leakproof)
      # No DDL: flips proleakproof on pg_catalog.textlike/texticlike so
      # gin_trgm_ops indexes are usable under FORCE RLS. The migration is
      # a single transactional DO block, so partial state (exactly one
      # marked) cannot come from it -> UNKNOWN (manual). Both marked ->
      # APPLIED. Neither -> NOT_APPLIED (re-applies; if the migration
      # role lacks superuser it warns and succeeds without marking, and
      # ensure_trgm_leakproof re-asserts on boot — never a boot FATAL).
      leakproof_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_proc p
           JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'pg_catalog'
             AND p.proname IN ('textlike', 'texticlike')
             AND p.proargtypes = '25 25'::oidvector
             AND p.proleakproof;"
      )"
      if [ "$leakproof_count" = "2" ]; then
        echo "APPLIED"
      elif [ "$leakproof_count" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20261220010000_audit_round2b_indexes)
      # DDL: 10 CREATE INDEX IF NOT EXISTS only. All present ->
      # APPLIED; anything missing -> NOT_APPLIED (idempotent
      # re-apply creates only the missing indexes).
      idx="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_indexes WHERE indexname IN ('Category_tenant_id_parentId_sortOrder_idx','OrderItemComboComponent_tenant_id_productId_variantId_idx','GoodsReceiptNoteItem_tenant_id_grnId_idx','GoodsReceiptNoteItem_tenant_id_purchaseItemId_idx','BlockedIp_tenant_id_blockedAt_idx','BlockedPhone_tenant_id_blockedAt_idx','PhysicalReservation_tenant_id_productId_status_idx','ComboComponentPhysicalReservation_tenant_id_productId_status_idx','UserProfile_phoneNumber_trgm_idx','CustomerPhone_phone_trgm_idx');"
      )"
      if [ "$idx" = "10" ]; then
        echo "APPLIED"
      else
        echo "NOT_APPLIED"
      fi
      ;;

    20261209090000_sync_round3_indexes)
      # Six CREATE INDEX + two DROP INDEX in one transaction: all six
      # new present and both old absent -> APPLIED; no new present and
      # both old present -> NOT_APPLIED (re-applies). Anything else is
      # partial state this migration cannot produce -> UNKNOWN.
      new_idx="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_indexes WHERE indexname IN ('SyncRunItem_tenant_id_runId_createdAt_idx','SyncRunItem_tenant_id_storeId_productId_createdAt_idx','SyncRunItem_tenant_id_storeId_createdAt_idx','StoreWebhookDelivery_tenant_id_lastSeenAt_idx','Media_tenant_id_sourceUrl_idx','Media_tenant_id_createdAt_idx');"
      )"
      old_idx="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_indexes WHERE indexname IN ('SyncRunItem_tenant_id_runId_idx','SyncRunItem_tenant_id_storeId_productId_idx');"
      )"
      if [ "$new_idx" = "6" ] && [ "$old_idx" = "0" ]; then
        echo "APPLIED"
      elif [ "$new_idx" = "0" ] && [ "$old_idx" = "2" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20261209100000_order_stock_write_indexes)
      # DDL: 5 indexes only (FIFO partial, physical-availability,
      # payment/refund outstanding-balance, order-stock-cycle). The
      # migration is transactional, so partial index sets cannot come
      # from it -> UNKNOWN (manual) rather than guessing.
      idx="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_indexes WHERE indexname IN ('CostingLot_fifo_idx','PhysicalInventory_availability_idx','Payment_tenant_order_status_amount_idx','Refund_tenant_order_status_amount_idx','OrderStockCycle_tenant_order_status_idx');"
      )"
      if [ "$idx" = "5" ]; then
        echo "APPLIED"
      elif [ "$idx" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20261209110000_drop_exact_duplicate_indexes)
      # DDL: DROP INDEX x11 only (each an exact duplicate of a unique
      # index on the same columns, same order). Transactional, so a
      # partial drop set cannot come from this migration -> UNKNOWN.
      # All 11 absent -> APPLIED; all 11 present -> NOT_APPLIED.
      idx="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_indexes WHERE indexname IN ('BlockedPhone_tenant_id_phone_idx','Referral_tenant_id_code_idx','MarketingPlatform_slug_idx','MarketingCampaign_tenant_id_providerCampaignId_idx','MarketingAdSet_tenant_id_providerAdSetId_idx','MarketingAd_tenant_id_providerAdId_idx','MarketingPayment_tenant_id_providerPaymentId_idx','CourierSettlementInvoice_tenant_id_displayId_idx','UsageCounter_tenant_id_metric_periodStart_idx','StorageDailyGauge_tenant_id_date_idx','SwuDailyCounter_tenant_id_date_idx');"
      )"
      if [ "$idx" = "0" ]; then
        echo "APPLIED"
      elif [ "$idx" = "11" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20261209120000_marketing_product_assignment)
      # DDL: single CREATE TABLE (transactional with its indexes, FKs,
      # RLS policy + tenant guard trigger). Table present -> applied;
      # absent -> not applied. No partial state is possible from this
      # migration alone.
      tbl="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_tables WHERE tablename = 'MarketingProductAssignment';"
      )"
      if [ "$tbl" = "1" ]; then
        echo "APPLIED"
      elif [ "$tbl" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20261209230000_order_status_transition_writer)
      # DDL: writer function + 2 triggers on "Order" + 2 partial unique
      # indexes on "OrderStatusTransition" (one transaction; dedupe
      # UPDATEs are data-only and idempotent). All 5 objects -> applied;
      # none -> not applied; anything partial -> UNKNOWN (fail safe).
      obj_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT (SELECT count(*) FROM pg_proc WHERE proname = 'order_status_transition_writer')
                + (SELECT count(*) FROM pg_trigger WHERE tgname IN ('order_status_transition_writer_insert','order_status_transition_writer_update') AND NOT tgisinternal)
                + (SELECT count(*) FROM pg_indexes WHERE indexname IN ('OrderStatusTransition_first_for_status_key','OrderStatusTransition_idempotency_key'));"
      )"
      if [ "$obj_count" = "5" ]; then
        echo "APPLIED"
      elif [ "$obj_count" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20261210010000_tenant_scoped_identity_uniques)
      # DDL (one transaction): 3 new tenant-scoped unique indexes, 3 old
      # global unique indexes dropped, 2 singleton PKs rebuilt as
      # (tenant_id, id). All markers -> applied; the exact inverse ->
      # not applied; anything partial -> UNKNOWN (fail safe).
      new_idx="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_indexes WHERE indexname IN ('User_tenant_id_betterAuthUserId_key','CustomerProfile_tenant_id_betterAuthUserId_key','Employee_tenant_id_betterAuthUserId_key');"
      )"
      old_idx="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_indexes WHERE indexname IN ('User_betterAuthUserId_key','CustomerProfile_betterAuthUserId_key','Employee_betterAuthUserId_key');"
      )"
      pk_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_indexes WHERE indexname IN ('BlockSettings_pkey','AttendanceSettings_pkey') AND indexdef LIKE '%(tenant_id, id)%';"
      )"
      if [ "$new_idx" = "3" ] && [ "$old_idx" = "0" ] && [ "$pk_count" = "2" ]; then
        echo "APPLIED"
      elif [ "$new_idx" = "0" ] && [ "$old_idx" = "3" ] && [ "$pk_count" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20261210020000_multiple_courier_accounts)
      # DDL (one transaction): CourierChannelAssignment table + RLS, account
      # columns on CourierCredentialSet/Dispatch/CourierAuthToken. Table
      # presence classifies applied/not-applied (v10 pattern).
      tbl="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM information_schema.tables WHERE table_name = 'CourierChannelAssignment';"
      )"
      cols="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM information_schema.columns WHERE (table_name = 'CourierCredentialSet' AND column_name = 'credentialsEnc') OR (table_name = 'Dispatch' AND column_name = 'courierStoreShopId') OR (table_name = 'CourierAuthToken' AND column_name = 'accountId');"
      )"
      if [ "$tbl" = "1" ] && [ "$cols" = "3" ]; then
        echo "APPLIED"
      elif [ "$tbl" = "0" ] && [ "$cols" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20261210040000_courier_webhook_event)
      # DDL (one transaction): CourierWebhookEvent ledger table + RLS +
      # dedupe/claim/ordering/retention indexes. Table + all 4 indexes
      # -> applied; neither -> not applied; anything partial -> UNKNOWN.
      tbl="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM information_schema.tables WHERE table_name = 'CourierWebhookEvent';"
      )"
      idx="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_indexes WHERE indexname IN ('CourierWebhookEvent_tenant_id_courier_dedupeKey_key','CourierWebhookEvent_tenant_id_status_nextAttemptAt_idx','CourierWebhookEvent_tenant_id_courier_consignmentId_receivedAt_idx','CourierWebhookEvent_tenant_id_receivedAt_idx');"
      )"
      if [ "$tbl" = "1" ] && [ "$idx" = "4" ]; then
        echo "APPLIED"
      elif [ "$tbl" = "0" ] && [ "$idx" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;


    20261210120000_admin_activity_logs)
      tbl="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM information_schema.tables WHERE table_name = 'AdminActivityLog';"
      )"
      idx="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_indexes WHERE indexname IN ('AdminActivityLog_tenant_id_createdAt_idx','AdminActivityLog_tenant_id_actorUserId_createdAt_idx','AdminActivityLog_tenant_id_category_createdAt_idx','AdminActivityLog_tenant_id_entityType_entityId_idx','AdminActivityLog_summary_trgm_idx','AdminActivityLog_actorName_trgm_idx');"
      )"
      if [ "$tbl" = "1" ] && [ "$idx" = "6" ]; then
        echo "APPLIED"
      elif [ "$tbl" = "0" ] && [ "$idx" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20261210140000_order_sms_log)
      # DDL (one transaction): OrderSmsLog table + RLS + dedupe/claim/
      # ordering/retention indexes. Table + all 4 indexes -> applied;
      # neither -> not applied; anything partial -> UNKNOWN.
      tbl="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM information_schema.tables WHERE table_name = 'OrderSmsLog';"
      )"
      idx="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_indexes WHERE indexname IN ('OrderSmsLog_tenant_id_dedupeKey_key','OrderSmsLog_tenant_id_orderId_createdAt_idx','OrderSmsLog_tenant_id_status_createdAt_idx','OrderSmsLog_tenant_id_createdAt_idx');"
      )"
      if [ "$tbl" = "1" ] && [ "$idx" = "4" ]; then
        echo "APPLIED"
      elif [ "$tbl" = "0" ] && [ "$idx" = "0" ]; then
        echo "NOT_APPLIED"
      else
        echo "UNKNOWN"
      fi
      ;;

    20261210150000_landing_page_custom_js)
      # DDL: LandingPage.customJs, added with IF NOT EXISTS. Present
      # -> applied; absent -> NOT_APPLIED (resolve --rolled-back, then
      # migrate deploy re-applies and adds it).
      col_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM information_schema.columns
           WHERE table_name = 'LandingPage'
             AND column_name = 'customJs';"
      )"
      if [ "$col_count" = "1" ]; then
        echo "APPLIED"
      else
        echo "NOT_APPLIED"
      fi
      ;;

    20261210130000_tenant_backup_fields)
      # DDL: BackupJob progress/stage/manifest/createdBy/expiresAt,
      # added with IF NOT EXISTS. All 5 present -> applied; any
      # missing -> NOT_APPLIED (resolve --rolled-back, then
      # migrate deploy re-applies and fills only the missing ones).
      col_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM information_schema.columns
           WHERE table_name = 'BackupJob'
             AND column_name IN ('progress','stage','manifest','createdBy','expiresAt');"
      )"
      if [ "$col_count" = "5" ]; then
        echo "APPLIED"
      else
        echo "NOT_APPLIED"
      fi
      ;;


    20261210160000_inbox_messaging_features)
      # DDL, all idempotent: InboxMessage.editedAt/deletedAt,
      # InboxConversation.customerReadThroughAt/staffReadThroughAt,
      # InboxMessageReaction table + unique + index. All present ->
      # applied; anything missing -> NOT_APPLIED (resolve
      # --rolled-back, then migrate deploy re-applies and fills only
      # the missing pieces).
      col_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM information_schema.columns
           WHERE (table_name = 'InboxMessage'
                    AND column_name IN ('editedAt','deletedAt'))
              OR (table_name = 'InboxConversation'
                    AND column_name IN ('customerReadThroughAt','staffReadThroughAt'));"
      )"
      tbl="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM information_schema.tables WHERE table_name = 'InboxMessageReaction';"
      )"
      idx="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_indexes WHERE indexname IN ('InboxMessageReaction_tenant_id_messageId_actorKey_key','InboxMessageReaction_tenant_id_messageId_idx');"
      )"
      if [ "$col_count" = "4" ] && [ "$tbl" = "1" ] && [ "$idx" = "2" ]; then
        echo "APPLIED"
      else
        echo "NOT_APPLIED"
      fi
      ;;

    20261211210000_payment_option_tenant_scope)
      # DDL, all idempotent: PaymentOption.tenant_id (NOT NULL),
      # UNIQUE(tenant_id,type), 3 composite FKs, RLS policy+trigger.
      # All markers -> applied; anything missing -> NOT_APPLIED
      # (resolve --rolled-back, re-apply fills only missing pieces;
      # backfill NOT EXISTS guard prevents duplicate copies).
      col_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM information_schema.columns
           WHERE table_name = 'PaymentOption' AND column_name = 'tenant_id'
             AND is_nullable = 'NO';"
      )"
      idx="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_indexes WHERE indexname = 'PaymentOption_tenant_id_type_key';"
      )"
      fk_count="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_constraint WHERE conname IN ('Order_tenantId_paymentOptionType_fkey','PaymentGateway_tenantId_paymentOptionType_fkey','ProductPaymentOption_tenantId_paymentOptionType_fkey');"
      )"
      rls="$(
        psql "$DATABASE_URL" -tAc \
          "SELECT count(*) FROM pg_policies WHERE tablename = 'PaymentOption' AND policyname = 'tenant_isolation';"
      )"
      if [ "$col_count" = "1" ] && [ "$idx" = "1" ] && [ "$fk_count" = "3" ] && [ "$rls" = "1" ]; then
        echo "APPLIED"
      else
        echo "NOT_APPLIED"
      fi
      ;;

    *)
      echo "UNKNOWN"
      ;;
  esac
}

# --- Smart UNKNOWN recovery: known type-conflict migrations ----------------------
# A failed migration whose enum type already exists (db-push era leftovers)
# while NONE of its tables exist probes as UNKNOWN (type=1, tables=0) and used
# to crash-loop the container. The allowlist below is the ONLY set eligible
# for automatic recovery — anything else still aborts.
#
# NOTE: the directive names the courier row `20260928000000_add_courier_settlement`,
# but no such migration directory exists; the real migration creating
# CourierSettlementInvoiceState + CourierSettlementInvoice is
# `20260927000100_courier_settlement_core`. Both names map to the same entry
# (the nonexistent one can never match a real failed row).
conflict_types_for_migration() {
  case "$1" in
    20260826000000_add_commissions) echo "CommissionAmountType" ;;
    20260827000000_add_hr_leave) echo "LeaveStatus" ;;
    20260828000000_add_attendance) echo "AttendanceStatus" ;;
    20260829000000_add_hr_domain_enums) echo "EmployeeGender AttendanceMethod AttendanceModeSetting AttendanceSessionSource BankAccountType BankVerificationStatus AttendanceDeviceSyncStatus AttendanceEventType AttendanceEventStatus" ;;
    20260928000000_add_courier_settlement|20260927000100_courier_settlement_core) echo "CourierSettlementInvoiceState" ;;
    *) echo "" ;;
  esac
}

# Tables that must ALL be absent for the drop to be considered. Any partial
# table presence means real migration progress -> manual resolution.
conflict_tables_for_migration() {
  case "$1" in
    20260826000000_add_commissions) echo "CommissionRule CommissionEarning" ;;
    20260827000000_add_hr_leave) echo "LeaveType LeaveRequest" ;;
    20260828000000_add_attendance) echo "AttendanceRecord" ;;
    20260928000000_add_courier_settlement|20260927000100_courier_settlement_core) echo "CourierSettlementInvoice" ;;
    *) echo "" ;;
  esac
}

# safe_drop_conflicting_type <type_name> -> 0 if dropped (or already absent
# handling is done by the caller), 1 if unsafe. NEVER drops a type that backs
# data: zero dependents -> drop; otherwise every dependent table must be empty.
# Postgres itself is the backstop — DROP fails if a view/default still needs
# the type, and ON_ERROR_STOP propagates that failure.
safe_drop_conflicting_type() {
  drop_type="$1"
  case "$drop_type" in
    ''|*[!A-Za-z0-9_]*)
      echo "[Startup] FATAL: refusing to handle suspicious type name '$drop_type'."
      return 1
      ;;
  esac
  dep_count="$(psql "$DATABASE_URL" -tAc \
    "SELECT count(*) FROM pg_attribute a
     JOIN pg_class c ON a.attrelid = c.oid
     JOIN pg_type t ON a.atttypid = t.oid
     WHERE t.typname = '$drop_type'
     AND c.relkind = 'r' AND c.relnamespace = 'public'::regnamespace;")"
  dep_count="$(printf '%s' "$dep_count" | tr -d '[:space:]')"
  if [ "$dep_count" = "0" ]; then
    echo "[Startup] Type \"$drop_type\" is used by no existing table -> safe to drop."
    psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q -c "DROP TYPE IF EXISTS \"$drop_type\";"
    return $?
  fi
  echo "[Startup] Type \"$drop_type\" backs $dep_count column(s); checking row counts..."
  dep_tables="$(psql "$DATABASE_URL" -tAc \
    "SELECT DISTINCT c.relname FROM pg_attribute a
     JOIN pg_class c ON a.attrelid = c.oid
     JOIN pg_type t ON a.atttypid = t.oid
     WHERE t.typname = '$drop_type'
     AND c.relkind = 'r' AND c.relnamespace = 'public'::regnamespace;")"
  for dep_tbl in $dep_tables; do
    case "$dep_tbl" in
      ''|*[!A-Za-z0-9_]*)
        echo "[Startup] FATAL: refusing to inspect suspicious table name '$dep_tbl'."
        return 1
        ;;
    esac
    dep_rows="$(psql "$DATABASE_URL" -tAc "SELECT count(*) FROM \"$dep_tbl\";")"
    dep_rows="$(printf '%s' "$dep_rows" | tr -d '[:space:]')"
    if [ "$dep_rows" != "0" ]; then
      echo "[Startup] UNSAFE: table \"$dep_tbl\" uses type \"$drop_type\" and holds $dep_rows row(s) -> will not drop."
      return 1
    fi
    echo "[Startup] Table \"$dep_tbl\" uses type \"$drop_type\" but is empty (0 rows)."
  done
  echo "[Startup] All dependents of \"$drop_type\" are empty -> safe to drop."
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q -c "DROP TYPE IF EXISTS \"$drop_type\";"
  return $?
}

# recover_type_conflict <migration> -> 0 if the migration is allowlisted AND
# all of its types were safely dropped (or already absent); 1 otherwise.
recover_type_conflict() {
  rc_migration="$1"
  rc_types="$(conflict_types_for_migration "$rc_migration")"
  if [ -z "$rc_types" ]; then
    return 1
  fi
  for rc_tbl in $(conflict_tables_for_migration "$rc_migration"); do
    case "$rc_tbl" in
      ''|*[!A-Za-z0-9_]*)
        echo "[Startup] FATAL: refusing to inspect suspicious table name '$rc_tbl'."
        return 1
        ;;
    esac
    rc_present="$(psql "$DATABASE_URL" -tAc \
      "SELECT count(*) FROM pg_tables WHERE schemaname='public' AND tablename='$rc_tbl';")"
    rc_present="$(printf '%s' "$rc_present" | tr -d '[:space:]')"
    if [ "$rc_present" != "0" ]; then
      echo "[Startup] UNSAFE: table \"$rc_tbl\" already exists for failed migration '$rc_migration' -> manual resolution required."
      return 1
    fi
  done
  for rc_type in $rc_types; do
    rc_exists="$(psql "$DATABASE_URL" -tAc \
      "SELECT count(*) FROM pg_type WHERE typname='$rc_type';")"
    rc_exists="$(printf '%s' "$rc_exists" | tr -d '[:space:]')"
    if [ "$rc_exists" = "0" ]; then
      echo "[Startup] Type \"$rc_type\" absent — nothing to drop."
      continue
    fi
    safe_drop_conflicting_type "$rc_type" || return 1
  done
  return 0
}


# --- Step 1b: checksum heal for ordering-fixed migration -----------------------
heal_payment_option_checksum() {
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q -c "
    UPDATE \"_prisma_migrations\"
    SET checksum = 'f4ecd8e30d95bfd5dafc24cf606b3c66c33d6bbb3d28c62cbf339b33e529731a'
    WHERE migration_name = '20261211210000_payment_option_tenant_scope'
      AND checksum = '73447bb7e4c0df8516e81b6d0411bea6aa1034cd2042313a0e62a8e5b109bb69'
      AND finished_at IS NOT NULL AND rolled_back_at IS NULL;"
}

# --- Main resolution logic ------------------------------------------------------
resolve_failed() {
  # Step 0a: pgcrypto must exist before any migration DDL runs.
  ensure_pgcrypto

  # Step 0b: re-assert trigram leakproof marking (lost on pg_dump/restore).
  ensure_trgm_leakproof

  # Fresh database (no migration history yet): there is nothing to heal —
  # `migrate deploy` builds the schema from the baseline migration. The
  # reconcile step CREATEs base tables, which would make the schema
  # non-empty and make migrate deploy refuse with P3005 ("database schema
  # is not empty"). Skip the self-heal entirely on a fresh DB.
  # Proven live on the SaaS first-deploy path, 2026-11-17.
  if ! psql "$DATABASE_URL" -tAc \
    "SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = '_prisma_migrations';" \
    | grep -q 1; then
    echo "[Startup] Fresh database (no migration history) — skipping self-heal; migrate deploy will build the schema."
    return 0
  fi

  # Step 0: Fix P2039 FK constraint (must happen before reconciliation)
  fix_p2039

  # Step 1: Reconcile HR base schema
  apply_reconcile

  heal_payment_option_checksum

  # Step 2: Detect and resolve failed migrations
  echo "[Startup] Detecting failed migrations..."
  failures="$(failed_migrations)"
  if [ -z "$failures" ]; then
    echo "[Startup] No failed migrations."
    return 0
  fi

  echo "[Startup] Failed migration(s) found:"
  echo "$failures"

  for m in $failures; do
    state="$(probe_ddl "$m")"
    case "$state" in
      APPLIED)
        echo "[Startup] Migration '$m': DDL is present -> marking as applied."
        npx prisma migrate resolve --applied "$m"
        ;;
      NOT_APPLIED)
        echo "[Startup] Migration '$m': DDL is absent -> marking as rolled back (re-applies on next deploy)."
        npx prisma migrate resolve --rolled-back "$m"
        ;;
      *)
        if recover_type_conflict "$m"; then
          echo "[Startup] Type-conflict recovery done for '$m' — re-probing..."
          state="$(probe_ddl "$m")"
          if [ "$state" = "NOT_APPLIED" ]; then
            echo "[Startup] Migration '$m': DDL is absent after recovery -> marking as rolled back (re-applies on next deploy)."
            npx prisma migrate resolve --rolled-back "$m"
          else
            echo "[Startup] FATAL: migration '$m' still '$state' after type recovery."
            echo "[Startup] Resolve manually: npx prisma migrate resolve --applied|--rolled-back '$m'"
            echo "[Startup] then redeploy."
            exit 1
          fi
        else
          echo "[Startup] FATAL: cannot safely auto-resolve failed migration '$m'."
          echo "[Startup] Resolve manually: npx prisma migrate resolve --applied|--rolled-back '$m'"
          echo "[Startup] then redeploy."
          exit 1
        fi
        ;;
    esac
  done

  echo "[Startup] Failed migrations resolved."
}

# Only auto-run when executed directly (not when sourced by tests, which stub
# `psql` and call individual functions).
if [ "${0##*/}" = "resolve-failed-migrations.sh" ]; then
  resolve_failed
fi
