-- Platform P1 pilot schema (PLATFORM-INFRA-DESIGN §8) — PILOT ONLY.
-- Hand-written DDL for the four tables the leads.reads pilot touches,
-- mirroring apps/platform-api/prisma/schema.prisma exactly for scalar
-- columns: names, order, types (String=TEXT, DateTime=TIMESTAMP(3),
-- Json=JSONB, String[]=TEXT[]), nullability, enum values and defaults.
-- Prisma client-side defaults have NO database default, as in the real
-- migrations: @default(uuid()) ids are plain TEXT, @updatedAt is a plain
-- TIMESTAMP(3) NOT NULL, @default(now()) is DEFAULT CURRENT_TIMESTAMP.
--
-- Deliberate omissions (backend golden pattern): Tenant."planVersionId"
-- keeps its column but its FK to "PlanVersion" is omitted — that table
-- is not in the pilot, and the dangling-reference shape is a trap the
-- read paths must survive. Every other FK among the four pilot tables
-- is real (Lead.assignedToId / convertedTenantId, AuditLog.actorId /
-- tenantId, all ON DELETE SET NULL), because the audit-rollback proof
-- depends on the AuditLog actor FK actually firing.
--
-- Roles (platform_owner / platform_app / platform_public) are created
-- by embedded-pg.ts; this file only grants. Grants are the design §7
-- END state, proven here while live runtime is still superuser during
-- coexistence (§7B) — a green run proves grant shape, not live posture.
-- No RLS: platform tables have no tenant predicate (§7); isolation is
-- grants + purpose checks + audit, stated honestly.

CREATE TYPE "PlatformUserRole" AS ENUM ('SUPERADMIN', 'BILLING', 'SUPPORT', 'READONLY');
CREATE TYPE "PlatformUserStatus" AS ENUM ('ACTIVE', 'DISABLED');
CREATE TYPE "TenantStatus" AS ENUM (
  'PENDING_VERIFICATION', 'PROVISIONING', 'TRIAL', 'ACTIVE', 'PAST_DUE',
  'PAYMENT_PENDING', 'SUSPENDED', 'CANCELLED', 'DELETED'
);
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM', 'TENANT', 'SYSTEM');
-- LeadContactType values are lowercase in Prisma — do not "fix" them.
CREATE TYPE "LeadContactType" AS ENUM ('email', 'phone');
CREATE TYPE "LeadStatus" AS ENUM (
  'NEW', 'CONTACTED', 'QUALIFIED', 'DEMO_SCHEDULED', 'WON', 'LOST', 'CLOSED'
);

CREATE TABLE "PlatformUser" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "role" "PlatformUserRole" NOT NULL DEFAULT 'READONLY',
    "status" "PlatformUserStatus" NOT NULL DEFAULT 'ACTIVE',
    "avatarKey" TEXT,
    "mfaSecret" TEXT,
    "mfaPendingSecret" TEXT,
    "mfaEnabledAt" TIMESTAMP(3),
    "mfaRecoveryCodes" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "failedLoginCount" INTEGER NOT NULL DEFAULT 0,
    "lockedUntil" TIMESTAMP(3),
    "lastLoginAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlatformUser_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PlatformUser_email_key" ON "PlatformUser"("email");
CREATE INDEX "PlatformUser_role_status_idx" ON "PlatformUser"("role", "status");
CREATE INDEX "PlatformUser_avatarKey_idx" ON "PlatformUser"("avatarKey");

CREATE TABLE "Tenant" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" "TenantStatus" NOT NULL DEFAULT 'PENDING_VERIFICATION',
    "isSystem" BOOLEAN NOT NULL DEFAULT false,
    "ownerEmail" TEXT NOT NULL,
    "ownerPhone" TEXT,
    "mediaRetentionDays" INTEGER,
    -- FK to "PlanVersion" omitted (not a pilot table; see header).
    "planVersionId" TEXT,
    "trialEndsAt" TIMESTAMP(3),
    "currentPeriodStart" TIMESTAMP(3),
    "currentPeriodEnd" TIMESTAMP(3),
    "graceEndsAt" TIMESTAMP(3),
    "suspendedAt" TIMESTAMP(3),
    "deletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Tenant_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Tenant_slug_key" ON "Tenant"("slug");
CREATE INDEX "Tenant_status_createdAt_idx" ON "Tenant"("status", "createdAt");
CREATE INDEX "Tenant_status_graceEndsAt_idx" ON "Tenant"("status", "graceEndsAt");
CREATE INDEX "Tenant_ownerEmail_idx" ON "Tenant"("ownerEmail");
CREATE INDEX "Tenant_planVersionId_idx" ON "Tenant"("planVersionId");

CREATE TABLE "Lead" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "contact" TEXT NOT NULL,
    "contactType" "LeadContactType" NOT NULL,
    "message" TEXT,
    "monthlyOrders" TEXT,
    "source" TEXT NOT NULL DEFAULT 'landing_page_lead_form',
    "status" "LeadStatus" NOT NULL DEFAULT 'NEW',
    "consentGiven" BOOLEAN NOT NULL DEFAULT false,
    "consentText" TEXT,
    "utmSource" TEXT,
    "utmCampaign" TEXT,
    "assignedToId" TEXT,
    "claimedById" TEXT,
    "claimedAt" TIMESTAMP(3),
    "claimExpiresAt" TIMESTAMP(3),
    "followUpAt" TIMESTAMP(3),
    "internalNotes" TEXT,
    "convertedTenantId" TEXT,
    "ip" TEXT,
    "userAgent" TEXT,
    "fbp" TEXT,
    "fbc" TEXT,
    "eventId" TEXT,
    "ttclid" TEXT,
    "tiktokEventId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Lead_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Lead_assignedToId_fkey"
        FOREIGN KEY ("assignedToId") REFERENCES "PlatformUser"("id")
        ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Lead_claimedById_fkey"
        FOREIGN KEY ("claimedById") REFERENCES "PlatformUser"("id")
        ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Lead_convertedTenantId_fkey"
        FOREIGN KEY ("convertedTenantId") REFERENCES "Tenant"("id")
        ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE INDEX "Lead_status_createdAt_idx" ON "Lead"("status", "createdAt");
CREATE INDEX "Lead_convertedTenantId_idx" ON "Lead"("convertedTenantId");
CREATE INDEX "Lead_assignedToId_idx" ON "Lead"("assignedToId");
CREATE INDEX "Lead_followUpAt_idx" ON "Lead"("followUpAt");

CREATE TABLE "AuditLog" (
    "id" TEXT NOT NULL,
    "actorType" "AuditActorType" NOT NULL,
    "actorId" TEXT,
    "tenantId" TEXT,
    "action" TEXT NOT NULL,
    "entity" TEXT NOT NULL,
    "entityId" TEXT,
    "before" JSONB,
    "after" JSONB,
    "ip" TEXT,
    "userAgent" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "AuditLog_actorId_fkey"
        FOREIGN KEY ("actorId") REFERENCES "PlatformUser"("id")
        ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "AuditLog_tenantId_fkey"
        FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id")
        ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE INDEX "AuditLog_tenantId_createdAt_idx" ON "AuditLog"("tenantId", "createdAt");
CREATE INDEX "AuditLog_actorId_createdAt_idx" ON "AuditLog"("actorId", "createdAt");
CREATE INDEX "AuditLog_action_createdAt_idx" ON "AuditLog"("action", "createdAt");

-- Grants (design §3/§7 end state). Start from nothing so a reused
-- external-mode role cannot carry wider table privileges into the proof.
REVOKE ALL ON "PlatformUser", "Tenant", "Lead", "AuditLog" FROM PUBLIC;
REVOKE ALL ON "PlatformUser", "Tenant", "Lead", "AuditLog" FROM platform_app;
REVOKE ALL ON "PlatformUser", "Tenant", "Lead", "AuditLog" FROM platform_public;

GRANT USAGE ON SCHEMA public TO platform_app;
GRANT USAGE ON SCHEMA public TO platform_public;

-- platform_app: runtime DML on the lead/operator tables it operates,
-- read-only on Tenant (leads only joins it for the converted link),
-- append-only AuditLog (INSERT + SELECT, never UPDATE/DELETE — §4B).
GRANT SELECT, INSERT, UPDATE, DELETE ON "Lead" TO platform_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "PlatformUser" TO platform_app;
GRANT SELECT ON "Tenant" TO platform_app;
GRANT INSERT, SELECT ON "AuditLog" TO platform_app;

-- platform_public: pre-auth capture (§3) may insert a lead and its
-- audit row and read NOTHING back. Note INSERT ... RETURNING would
-- need SELECT on the returned columns, so the public insert must use
-- a client-generated id and no RETURNING — that is the point.
GRANT INSERT ON "Lead" TO platform_public;
GRANT INSERT ON "AuditLog" TO platform_public;
