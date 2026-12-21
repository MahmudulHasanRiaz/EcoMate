-- Rollback recreates the legacy structures EMPTY. Credential/MFA/session
-- data dropped by migration.sql is not recoverable from this file;
-- Better Auth remains the identity source. passwordHash is recreated
-- nullable-with-default-empty only so old code can boot for inspection;
-- it must not be treated as a working legacy login.
ALTER TABLE "PlatformUser"
  ADD COLUMN IF NOT EXISTS "passwordHash" text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS "mfaSecret" text,
  ADD COLUMN IF NOT EXISTS "mfaPendingSecret" text,
  ADD COLUMN IF NOT EXISTS "mfaEnabledAt" timestamp(3),
  ADD COLUMN IF NOT EXISTS "mfaRecoveryCodes" text[] DEFAULT ARRAY[]::text[],
  ADD COLUMN IF NOT EXISTS "failedLoginCount" integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "lockedUntil" timestamp(3);
CREATE TABLE IF NOT EXISTS "PlatformRefreshToken" (
  "id" text NOT NULL,
  "userId" text NOT NULL,
  "tokenHash" text NOT NULL,
  "expiresAt" timestamp(3) NOT NULL,
  "revokedAt" timestamp(3),
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "familyId" text NOT NULL,
  "userAgent" text,
  "ipAddress" text,
  "lastUsedAt" timestamp(3),
  CONSTRAINT "PlatformRefreshToken_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "PlatformRefreshToken_tokenHash_key" ON "PlatformRefreshToken"("tokenHash");
CREATE INDEX IF NOT EXISTS "PlatformRefreshToken_familyId_idx" ON "PlatformRefreshToken"("familyId");
CREATE INDEX IF NOT EXISTS "PlatformRefreshToken_userId_expiresAt_idx" ON "PlatformRefreshToken"("userId", "expiresAt");
CREATE INDEX IF NOT EXISTS "PlatformRefreshToken_userId_lastUsedAt_idx" ON "PlatformRefreshToken"("userId", "lastUsedAt");
