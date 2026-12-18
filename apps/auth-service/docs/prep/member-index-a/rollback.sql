-- Packet 38 batch F PREP ONLY -- rollback companion for migration.sql
-- in this folder. DO NOT APPLY without Boss/coordinator approval.
-- Dropping the composite returns the exact pre-A catalog
-- (member_pkey + member_organizationId_idx + member_userId_idx);
-- proven verbatim in scratch by
-- tests/auth-member-index-a-prep-golden.test.ts (both TZ).
-- If A landed as a Prisma migration, rollback is a NEW forward
-- migration containing this statement (never edit/delete the applied
-- migration), plus restoring the drift allowlist entry and the
-- schema.ts/golden pins listed in README.md.

-- DropIndex
DROP INDEX "member_organizationId_userId_idx";
