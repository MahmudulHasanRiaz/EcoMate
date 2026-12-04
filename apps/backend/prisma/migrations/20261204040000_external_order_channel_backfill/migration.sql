-- External-store orders were ingested without canonical channel (NULL),
-- so Website orders-today counted 0. Backfill deliberately bypassing
-- channelMappedAt (mapper already stamped it).
UPDATE "Order" SET "channel" = 'WEBSITE', "channelEntity" = "sourceEntity"
WHERE "channel" IS NULL AND "sourcePlatform" = 'EXTERNAL_STORE';
