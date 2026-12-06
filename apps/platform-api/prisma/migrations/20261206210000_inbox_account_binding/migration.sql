-- Unified Inbox channel-account binding: the global registry that
-- makes an external account (Messenger page / Instagram account /
-- WhatsApp number / TikTok account) claimable by exactly one tenant.
-- (channel, externalAccountId) is globally unique; the tenant backend
-- claims/resolves/releases through the internal inbox-bindings
-- endpoints. Release deletes the row.
CREATE TABLE "InboxAccountBinding" (
    "id" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "externalAccountId" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "InboxAccountBinding_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "InboxAccountBinding_channel_externalAccountId_key"
  ON "InboxAccountBinding" ("channel", "externalAccountId");

CREATE INDEX "InboxAccountBinding_tenantId_idx"
  ON "InboxAccountBinding" ("tenantId");
