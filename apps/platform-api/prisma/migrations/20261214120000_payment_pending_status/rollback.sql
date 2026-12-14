-- Enum values cannot be dropped in Postgres; rollback only moves
-- rows back to the previous PAST_DUE representation.
UPDATE "Subscription" SET "status" = 'PAST_DUE' WHERE "status" = 'PAYMENT_PENDING';
UPDATE "Tenant" SET "status" = 'PAST_DUE' WHERE "status" = 'PAYMENT_PENDING';
