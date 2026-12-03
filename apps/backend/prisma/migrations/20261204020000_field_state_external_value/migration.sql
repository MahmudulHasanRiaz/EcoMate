-- Overrides queue: capture the drifted external value alongside its hash.
-- Additive only. NULL = value not recorded (existing rows stay honest null).
ALTER TABLE "ProductStoreFieldState" ADD COLUMN "externalValue" JSONB;
