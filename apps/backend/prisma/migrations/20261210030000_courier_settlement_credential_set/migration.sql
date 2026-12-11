-- Multiple Courier Accounts — settlement per account.
--
-- Tag settlement invoices/rows with the booking courier account
-- (CourierCredentialSet.id, the same id Dispatch.credentialSetId
-- carries). NULL = legacy/default account, mixed-account invoice, or
-- unknown — every pre-existing row stays valid untouched except the
-- deterministic backfill below (a row whose matched dispatch already
-- knows its account inherits it; nothing is guessed).

ALTER TABLE "CourierSettlementInvoice" ADD COLUMN "credentialSetId" TEXT;
ALTER TABLE "CourierSettlementRow" ADD COLUMN "credentialSetId" TEXT;

ALTER TABLE "CourierSettlementInvoice"
    ADD CONSTRAINT "CourierSettlementInvoice_credentialSetId_fkey"
    FOREIGN KEY ("credentialSetId") REFERENCES "CourierCredentialSet"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "CourierSettlementRow"
    ADD CONSTRAINT "CourierSettlementRow_credentialSetId_fkey"
    FOREIGN KEY ("credentialSetId") REFERENCES "CourierCredentialSet"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "CourierSettlementInvoice_tenant_id_credentialSetId_idx"
    ON "CourierSettlementInvoice"("tenant_id", "credentialSetId");
CREATE INDEX "CourierSettlementRow_tenant_id_credentialSetId_idx"
    ON "CourierSettlementRow"("tenant_id", "credentialSetId");

-- Backfill rows from their matched dispatch (same tenant only).
UPDATE "CourierSettlementRow" r
SET "credentialSetId" = d."credentialSetId"
FROM "Dispatch" d
WHERE r."dispatchId" = d."id"
  AND r."tenant_id" = d."tenant_id"
  AND d."credentialSetId" IS NOT NULL
  AND r."credentialSetId" IS NULL;

-- Backfill an invoice only when its tagged rows agree on ONE account
-- (mixed-account files stay NULL at invoice level; rows stay precise).
UPDATE "CourierSettlementInvoice" i
SET "credentialSetId" = agg."credentialSetId"
FROM (
    SELECT "invoiceId", MIN("credentialSetId") AS "credentialSetId"
    FROM "CourierSettlementRow"
    WHERE "credentialSetId" IS NOT NULL
    GROUP BY "invoiceId"
    HAVING COUNT(DISTINCT "credentialSetId") = 1
) agg
WHERE i."id" = agg."invoiceId"
  AND i."credentialSetId" IS NULL;
