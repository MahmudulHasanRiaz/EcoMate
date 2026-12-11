-- POS terminal live status (heartbeat from POS app) + session terminal link.
-- Additive only. lastSeenAt NULL = terminal never paired (honest unknown).
ALTER TABLE "PosTerminal" ADD COLUMN "lastSeenAt" TIMESTAMP(3);
ALTER TABLE "PosTerminal" ADD COLUMN "offlineQueueCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "PosSession" ADD COLUMN "terminalId" TEXT;
