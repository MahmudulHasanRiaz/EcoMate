-- Inbox media retention (Slice 3, 2026-12-07): expiry state for message
-- attachments. The delivery `status` column is untouched by expiry;
-- `mediaStatus` carries ACTIVE -> EXPIRED and `mediaExpiredAt` the moment
-- the cleanup job nulled `metadata.attachment`. The message row, its text
-- body, quotes and catalog payloads are never deleted by retention.
ALTER TABLE "InboxMessage" ADD COLUMN "mediaStatus" TEXT NOT NULL DEFAULT 'ACTIVE';
ALTER TABLE "InboxMessage" ADD COLUMN "mediaExpiredAt" TIMESTAMP(3);
CREATE INDEX "InboxMessage_tenant_id_mediaStatus_createdAt_idx" ON "InboxMessage"("tenant_id", "mediaStatus", "createdAt");
