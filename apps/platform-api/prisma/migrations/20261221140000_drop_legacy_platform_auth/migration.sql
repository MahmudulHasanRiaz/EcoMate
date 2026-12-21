-- Legacy platform auth removal (Better Auth only): identity, password,
-- MFA and sessions live in the central auth service. Drop the local
-- credential/MFA/lockout columns and the refresh-token table.
-- Deploy order: ship code that no longer reads/writes these objects
-- together with this migration; old images must not run against the
-- migrated schema (no legacy rollback after this point).
DROP TABLE IF EXISTS "PlatformRefreshToken";
ALTER TABLE "PlatformUser"
  DROP COLUMN IF EXISTS "passwordHash",
  DROP COLUMN IF EXISTS "mfaSecret",
  DROP COLUMN IF EXISTS "mfaPendingSecret",
  DROP COLUMN IF EXISTS "mfaEnabledAt",
  DROP COLUMN IF EXISTS "mfaRecoveryCodes",
  DROP COLUMN IF EXISTS "failedLoginCount",
  DROP COLUMN IF EXISTS "lockedUntil";
