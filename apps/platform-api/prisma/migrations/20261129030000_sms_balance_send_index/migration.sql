-- Partial unique index: the idempotency guard for retried OTP sends.
-- One SEND ledger row per (tenant, OTP request id); a retry finds the
-- existing row instead of double-charging. Prisma has no partial-index
-- support, so this lives in raw SQL (same pattern as the email-balance
-- migration 20261118175200). NULL references never collide (Postgres
-- treats NULLs as distinct in unique indexes).
-- Separate file from 20261129024924_sms_balance: that migration is
-- already applied to the scratch DB, and editing an applied migration
-- would break its checksum.
CREATE UNIQUE INDEX "SmsBalanceLedger_tenantId_reference_send_key" ON "SmsBalanceLedger"("tenantId", "reference") WHERE "kind" = 'SEND';
