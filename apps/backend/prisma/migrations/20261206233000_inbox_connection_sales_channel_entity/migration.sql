-- Unified Inbox Boss correction: every connected Facebook Page /
-- Instagram / WhatsApp / TikTok account links to a Sales Channels
-- listed messaging entity (SalesChannelEntity channel=MESSAGING).
-- Nullable + ON DELETE SET NULL: website chat has no messaging
-- entity, and pre-existing rows that cannot be matched unambiguously
-- stay null for staff to link (never guessed). Tenant isolation is
-- the existing RLS policy on both tables plus explicit tenant_id
-- predicates in the backfill and in every service query.
ALTER TABLE "InboxChannelConnection" ADD COLUMN "salesChannelEntityId" TEXT;
ALTER TABLE "InboxChannelConnection"
  ADD CONSTRAINT "InboxChannelConnection_salesChannelEntityId_fkey"
  FOREIGN KEY ("salesChannelEntityId") REFERENCES "SalesChannelEntity"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "InboxChannelConnection_tenant_id_salesChannelEntityId_idx"
  ON "InboxChannelConnection"("tenant_id", "salesChannelEntityId");
CREATE INDEX "InboxConn_tenant_channel_entity_idx"
  ON "InboxChannelConnection"("tenant_id", "channel", "salesChannelEntityId");
CREATE INDEX "SalesChannelEntity_tenant_id_channel_platform_isActive_idx"
  ON "SalesChannelEntity"("tenant_id", "channel", "platform", "isActive");

-- Backfill only unambiguous 1:1 matches within the same tenant:
-- platform must agree (MESSENGER->facebook, INSTAGRAM->instagram,
-- WHATSAPP->whatsapp, TIKTOK->tiktok) and name/username/phone must
-- match exactly (case-insensitive). Ambiguous or unmatched rows
-- remain NULL.
WITH candidates AS (
  SELECT c."id" AS connection_id, e."id" AS entity_id,
         COUNT(*) OVER (PARTITION BY c."id") AS per_connection,
         COUNT(*) OVER (PARTITION BY e."id") AS per_entity
  FROM "InboxChannelConnection" c
  JOIN "SalesChannelEntity" e
    ON e."tenant_id" = c."tenant_id"
   AND e."channel" = 'MESSAGING'
   AND e."isActive" = true
   AND e."platform" = CASE c."channel"
         WHEN 'MESSENGER' THEN 'facebook'
         WHEN 'INSTAGRAM' THEN 'instagram'
         WHEN 'WHATSAPP' THEN 'whatsapp'
         WHEN 'TIKTOK' THEN 'tiktok'
       END
   AND (
     lower(btrim(e."name")) = lower(btrim(COALESCE(c."displayName", '')))
     OR (e."username" IS NOT NULL AND c."displayName" IS NOT NULL
         AND lower(btrim(e."username")) = lower(btrim(c."displayName")))
     OR (e."username" IS NOT NULL AND c."externalAccountId" IS NOT NULL
         AND e."username" = c."externalAccountId")
     OR (c."channel" = 'WHATSAPP' AND e."phone" IS NOT NULL
         AND c."displayName" IS NOT NULL
         AND length(regexp_replace(e."phone", '\D', '', 'g')) >= 7
         AND regexp_replace(e."phone", '\D', '', 'g')
             = regexp_replace(c."displayName", '\D', '', 'g'))
   )
  WHERE c."salesChannelEntityId" IS NULL
    AND c."channel" IN ('MESSENGER', 'INSTAGRAM', 'WHATSAPP', 'TIKTOK')
)
UPDATE "InboxChannelConnection" c
SET "salesChannelEntityId" = cand.entity_id
FROM candidates cand
WHERE cand.connection_id = c."id"
  AND cand.per_connection = 1
  AND cand.per_entity = 1;

-- Work-queue filter/sort indexes (per-account, unread/waiting, date).
CREATE INDEX "InboxConv_tenant_conn_status_last_idx"
  ON "InboxConversation"("tenant_id", "connectionId", "status", "lastMessageAt");
CREATE INDEX "InboxConv_tenant_status_unread_last_idx"
  ON "InboxConversation"("tenant_id", "status", "unreadCount", "lastMessageAt");
CREATE INDEX "InboxConversation_tenant_id_lastMessageAt_idx"
  ON "InboxConversation"("tenant_id", "lastMessageAt");
CREATE INDEX "InboxConversation_tenant_id_unreadCount_updatedAt_idx"
  ON "InboxConversation"("tenant_id", "unreadCount", "updatedAt");
