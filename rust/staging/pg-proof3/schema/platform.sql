-- Wave 9 disposable platform DB schema: exactly the tables/columns
-- crates/ecomate-platform/src/internal/repo.rs registry_payload +
-- tenant_by_slug/domain touch. "tenantId" camelCase uuid (platform
-- convention, distinct from tenant DB tenant_id).
-- role ecomate_app created cluster-wide in tenant.sql

CREATE TABLE "PlatformSetting" (key text PRIMARY KEY, value jsonb);
CREATE TABLE "Plan" (id text PRIMARY KEY, name text);
CREATE TABLE "PlanVersion" (
  id text PRIMARY KEY, "planId" text, features jsonb, limits jsonb,
  pricing jsonb, price numeric, currency text);
CREATE TABLE "Tenant" (
  id uuid PRIMARY KEY, slug text NOT NULL, "isSystem" boolean NOT NULL DEFAULT false,
  name text, status text NOT NULL DEFAULT 'ACTIVE',
  "trialEndsAt" timestamp, "graceEndsAt" timestamp,
  "planVersionId" text, "createdAt" timestamp NOT NULL DEFAULT (now() AT TIME ZONE 'UTC'));
CREATE TABLE "Subscription" (
  id text PRIMARY KEY, "tenantId" uuid NOT NULL, status text,
  "trialEndsAt" timestamp, "currentPeriodStart" timestamp, "currentPeriodEnd" timestamp);
CREATE TABLE "TenantBlockingOverride" (
  id text PRIMARY KEY, "tenantId" uuid NOT NULL, mode text, "blockedAreas" jsonb);
CREATE TABLE "TenantDomain" (
  id text PRIMARY KEY, "tenantId" uuid NOT NULL, host text NOT NULL,
  status text NOT NULL, "isPrimary" boolean NOT NULL DEFAULT false,
  role text NOT NULL DEFAULT 'PRIMARY', type text NOT NULL DEFAULT 'SUBDOMAIN');
CREATE TABLE "AddOn" (id text PRIMARY KEY, features jsonb, limits jsonb);
CREATE TABLE "SubscriptionAddOn" (
  id text PRIMARY KEY, "subscriptionId" text NOT NULL, "addOnId" text NOT NULL,
  quantity bigint NOT NULL DEFAULT 1, "startedAt" timestamp NOT NULL, "endedAt" timestamp);
CREATE TABLE "TenantLimitOverride" (
  id text PRIMARY KEY, "tenantId" uuid NOT NULL, key text NOT NULL, value jsonb);
CREATE TABLE "TenantPricingOverride" (
  id text PRIMARY KEY, "tenantId" uuid NOT NULL, key text NOT NULL, value numeric);
CREATE TABLE "TenantPurchase" (
  id text PRIMARY KEY, "tenantId" uuid NOT NULL, type text NOT NULL,
  "feeKey" text, effect jsonb, status text NOT NULL DEFAULT 'APPLIED',
  "appliedAt" timestamp);
CREATE TABLE "PostpaidGrant" (
  id text PRIMARY KEY, "tenantId" uuid NOT NULL, metric text NOT NULL,
  "revokedAt" timestamp, "depositHeldAmount" numeric NOT NULL DEFAULT 0,
  "peakMonthlyAmount" numeric NOT NULL DEFAULT 0, reason text,
  "createdAt" timestamp NOT NULL DEFAULT (now() AT TIME ZONE 'UTC'));
CREATE TABLE "Invoice" (
  id text PRIMARY KEY, "tenantId" uuid NOT NULL, status text NOT NULL,
  metadata jsonb);

GRANT USAGE ON SCHEMA public TO ecomate_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ecomate_app;

INSERT INTO "Plan" VALUES ('plan-growth','Growth');
INSERT INTO "PlanVersion" VALUES ('pv-1','plan-growth',
  '["orders","inbox"]'::jsonb, '{"products":100}'::jsonb,
  '{"metering":{"includedOrders":500}}'::jsonb, 2499.00, 'BDT');
INSERT INTO "Tenant" (id,slug,name,status,"planVersionId") VALUES
 ('11111111-1111-4111-8111-111111111111','shop-a','Shop A','ACTIVE','pv-1'),
 ('22222222-2222-4222-8222-222222222222','shop-b','Shop B','ACTIVE','pv-1'),
 ('33333333-3333-4333-8333-333333333333','gone','Gone','DELETED','pv-1');
INSERT INTO "Subscription" VALUES
 ('sub-a','11111111-1111-4111-8111-111111111111','ACTIVE',NULL,
  '2026-12-01 00:00:00','2027-01-01 00:00:00'),
 ('sub-b','22222222-2222-4222-8222-222222222222','ACTIVE',NULL,
  '2026-12-01 00:00:00','2027-01-01 00:00:00');
INSERT INTO "TenantDomain" (id,"tenantId",host,status,"isPrimary",role,type) VALUES
 ('dom-a','11111111-1111-4111-8111-111111111111','shop-a.ecomate.bd','ACTIVE',true,'PRIMARY','SUBDOMAIN'),
 ('dom-b','22222222-2222-4222-8222-222222222222','shop-b.example.com','VERIFIED',true,'PRIMARY','CUSTOM');
INSERT INTO "PostpaidGrant" (id,"tenantId",metric,"depositHeldAmount","peakMonthlyAmount") VALUES
 ('grant-a','11111111-1111-4111-8111-111111111111','orders_per_month',0,0);
