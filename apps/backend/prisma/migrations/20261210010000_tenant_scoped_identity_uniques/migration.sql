-- Tenant-scope the identity uniques + singleton settings PKs.
--
-- Bug: UserProfile/CustomerProfile/Employee.betterAuthUserId carried a
-- GLOBAL @unique, and BlockSettings/AttendanceSettings used a global PK
-- on the fixed id ('singleton'/'global'). Under FORCE RLS the first
-- tenant's row is invisible to every other tenant, so the second
-- tenant's insert/upsert collided with the invisible row (P2002):
-- a central user could only ever hold a profile/employee/customer row
-- in ONE tenant, and only one tenant could ever save block/attendance
-- settings. UserPermissionOverride already had the correct
-- @@unique([tenantId, betterAuthUserId]) shape.
--
-- Safe direction: every replacement constraint is strictly weaker
-- (tenant-scoped), so no existing row can violate it; no data change.
-- Plain CREATE UNIQUE INDEX (not CONCURRENTLY) matches this repo's
-- migration convention; these are identity/settings tables, and the
-- build briefly locks writes on them during deploy.

-- UserProfile (table "User")
DROP INDEX "User_betterAuthUserId_key";
CREATE UNIQUE INDEX "User_tenant_id_betterAuthUserId_key"
  ON "User"("tenant_id", "betterAuthUserId");

-- CustomerProfile
DROP INDEX "CustomerProfile_betterAuthUserId_key";
CREATE UNIQUE INDEX "CustomerProfile_tenant_id_betterAuthUserId_key"
  ON "CustomerProfile"("tenant_id", "betterAuthUserId");

-- Employee
DROP INDEX "Employee_betterAuthUserId_key";
CREATE UNIQUE INDEX "Employee_tenant_id_betterAuthUserId_key"
  ON "Employee"("tenant_id", "betterAuthUserId");

-- BlockSettings: per-tenant singleton row.
ALTER TABLE "BlockSettings" DROP CONSTRAINT "BlockSettings_pkey";
ALTER TABLE "BlockSettings"
  ADD CONSTRAINT "BlockSettings_pkey" PRIMARY KEY ("tenant_id", "id");
DROP INDEX "BlockSettings_tenant_id_idx";

-- AttendanceSettings: per-tenant 'global' row.
ALTER TABLE "AttendanceSettings" DROP CONSTRAINT "AttendanceSettings_pkey";
ALTER TABLE "AttendanceSettings"
  ADD CONSTRAINT "AttendanceSettings_pkey" PRIMARY KEY ("tenant_id", "id");
DROP INDEX "AttendanceSettings_tenant_id_idx";
