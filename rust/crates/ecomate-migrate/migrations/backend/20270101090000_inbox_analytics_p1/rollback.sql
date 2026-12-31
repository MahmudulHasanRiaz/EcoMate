-- Rollback: drop P1 business-seconds function + providerAt.
DROP FUNCTION IF EXISTS inbox_business_seconds(timestamp, timestamp, jsonb);
DROP INDEX IF EXISTS "InboxMessage_tenant_conv_provider_idx";
ALTER TABLE "InboxMessage" DROP COLUMN IF EXISTS "providerAt";
