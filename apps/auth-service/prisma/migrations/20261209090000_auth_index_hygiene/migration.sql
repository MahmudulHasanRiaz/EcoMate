-- Round 7 schema/index hygiene (auth DB).
-- Create the replacement composites BEFORE dropping the single-column
-- prefixes they cover, so no lookup is ever unindexed mid-migration.
-- Session: per-user session lists filter/order by expiry; the global
-- [expiresAt] index serves expired-session sweeps.
-- Account: OAuth lookup is by (providerId, accountId); plain index, not
-- unique, until live duplicate rows are ruled out.
-- Verification: OTP lookup is identifier + expiry.

-- CreateIndex
CREATE INDEX "session_userId_expiresAt_idx" ON "session"("userId", "expiresAt");

-- CreateIndex
CREATE INDEX "session_expiresAt_idx" ON "session"("expiresAt");

-- CreateIndex
CREATE INDEX "account_providerId_accountId_idx" ON "account"("providerId", "accountId");

-- CreateIndex
CREATE INDEX "verification_identifier_expiresAt_idx" ON "verification"("identifier", "expiresAt");

-- DropIndex (prefix of session_userId_expiresAt_idx)
DROP INDEX "session_userId_idx";

-- DropIndex (prefix of verification_identifier_expiresAt_idx)
DROP INDEX "verification_identifier_idx";
