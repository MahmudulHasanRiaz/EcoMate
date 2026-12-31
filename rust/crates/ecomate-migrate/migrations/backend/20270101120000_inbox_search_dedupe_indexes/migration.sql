-- Advanced customer search + message dedupe (Boss 2027-01-01).
-- Search by phone/email/name/platform ID must find the customer
-- and ALL linked conversations fast; one provider message /
-- one client send must never persist twice (like double,
-- pending+sent duplicate). Idempotent, partial-schema safe.
DO $$
BEGIN
  -- Dedupe existing provider duplicates before the unique index:
  -- keep the earliest row per tenant+externalMessageId.
  IF to_regclass('"InboxMessage"') IS NOT NULL THEN
    DELETE FROM "InboxMessage" m USING "InboxMessage" keep
     WHERE m.tenant_id = keep.tenant_id
       AND m."externalMessageId" IS NOT NULL
       AND m."externalMessageId" = keep."externalMessageId"
       AND (keep."createdAt", keep.id) < (m."createdAt", m.id);
    CREATE UNIQUE INDEX IF NOT EXISTS "InboxMessage_tenant_external_uidx"
      ON "InboxMessage" (tenant_id, "externalMessageId")
      WHERE "externalMessageId" IS NOT NULL;
    -- Dedupe staff sends by clientMessageId, keep furthest-settled.
    DELETE FROM "InboxMessage" m USING "InboxMessage" keep
     WHERE m.tenant_id = keep.tenant_id
       AND m."conversationId" = keep."conversationId"
       AND m.metadata->>'clientMessageId' IS NOT NULL
       AND m.metadata->>'clientMessageId' = keep.metadata->>'clientMessageId'
       AND (CASE keep.status::text WHEN 'READ' THEN 4 WHEN 'DELIVERED' THEN 3
              WHEN 'SENT' THEN 2 WHEN 'FAILED' THEN 1 ELSE 0 END,
            keep."createdAt", keep.id)
         > (CASE m.status::text WHEN 'READ' THEN 4 WHEN 'DELIVERED' THEN 3
              WHEN 'SENT' THEN 2 WHEN 'FAILED' THEN 1 ELSE 0 END,
            m."createdAt", m.id);
    CREATE UNIQUE INDEX IF NOT EXISTS "InboxMessage_tenant_conv_client_uidx"
      ON "InboxMessage" (tenant_id, "conversationId", (metadata->>'clientMessageId'))
      WHERE metadata->>'clientMessageId' IS NOT NULL;
  END IF;
  IF to_regclass('"InboxConversation"') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS "InboxConversation_tenant_customer_idx"
      ON "InboxConversation" (tenant_id, "customerId");
    CREATE INDEX IF NOT EXISTS "InboxConversation_tenant_external_thread_idx"
      ON "InboxConversation" (tenant_id, "externalThreadId");
  END IF;
  IF to_regclass('"CustomerPhone"') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS "CustomerPhone_tenant_phone_idx"
      ON "CustomerPhone" (tenant_id, phone);
    CREATE INDEX IF NOT EXISTS "CustomerPhone_tenant_profile_idx"
      ON "CustomerPhone" (tenant_id, "customerProfileId");
  END IF;
  IF to_regclass('"CustomerProfile"') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS "CustomerProfile_tenant_phone_idx"
      ON "CustomerProfile" (tenant_id, phone);
    CREATE INDEX IF NOT EXISTS "CustomerProfile_tenant_email_lower_idx"
      ON "CustomerProfile" (tenant_id, lower(email));
  END IF;
END $$;
-- Trigram substring search (name/email/phone/platform id).
DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'pg_trgm unavailable, substring search stays seq-scan: %', SQLERRM;
END $$;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
    IF to_regclass('"CustomerProfile"') IS NOT NULL THEN
      CREATE INDEX IF NOT EXISTS "CustomerProfile_name_trgm_idx"
        ON "CustomerProfile" USING gin (name gin_trgm_ops);
      CREATE INDEX IF NOT EXISTS "CustomerProfile_email_trgm_idx"
        ON "CustomerProfile" USING gin (email gin_trgm_ops);
    END IF;
    IF to_regclass('"InboxConversation"') IS NOT NULL THEN
      CREATE INDEX IF NOT EXISTS "InboxConversation_customer_name_trgm_idx"
        ON "InboxConversation" USING gin ("customerName" gin_trgm_ops);
      CREATE INDEX IF NOT EXISTS "InboxConversation_external_thread_trgm_idx"
        ON "InboxConversation" USING gin ("externalThreadId" gin_trgm_ops);
    END IF;
  END IF;
END $$;
