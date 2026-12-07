-- Reply-to-message (quote) on InboxMessage: FK to the quoted message plus a
-- denormalised snapshot so rendering never needs a join and history stays
-- stable even if the quoted message is later edited. No data rewrite:
-- existing messages simply have no quote.
ALTER TABLE "InboxMessage" ADD COLUMN "replyToMessageId" TEXT;
ALTER TABLE "InboxMessage" ADD COLUMN "quotedBody" TEXT;
ALTER TABLE "InboxMessage" ADD COLUMN "quotedDirection" TEXT;
ALTER TABLE "InboxMessage" ADD COLUMN "quotedSenderLabel" TEXT;

ALTER TABLE "InboxMessage" ADD CONSTRAINT "InboxMessage_replyToMessageId_fkey"
  FOREIGN KEY ("replyToMessageId") REFERENCES "InboxMessage"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "InboxMessage_tenantId_conversationId_replyToMessageId_idx"
  ON "InboxMessage"("tenantId", "conversationId", "replyToMessageId");
