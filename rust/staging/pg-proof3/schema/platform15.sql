-- Wave 15 platform additions: billing proof-approve money cascade.
-- "tenantId" is uuid (wave-9 platform convention: Tenant.id uuid,
-- registry binds Uuid, subscriptions repo.rs casts $n::uuid).
-- Status columns are real enums (Rust casts ::"PaymentProofStatus" etc).
CREATE TYPE "PaymentProofStatus" AS ENUM ('PENDING','APPROVED','REJECTED');
CREATE TYPE "InvoiceStatus" AS ENUM ('OPEN','PAID','VOID','OVERDUE');
CREATE TYPE "PurchaseStatus" AS ENUM ('PENDING','APPLIED','REJECTED');
CREATE TYPE "SubscriptionStatus" AS ENUM ('ACTIVE','PAST_DUE','PAYMENT_PENDING','SUSPENDED','TRIAL','CANCELED');
CREATE TYPE "TenantStatus" AS ENUM ('ACTIVE','PAST_DUE','PAYMENT_PENDING','SUSPENDED','TRIAL','DELETED');

-- Extend wave-9 minimal Invoice/Subscription/Tenant/PlanVersion/
-- TenantPurchase/PostpaidGrant to billing-cascade shape.
ALTER TABLE "Invoice" ADD COLUMN number text;
ALTER TABLE "Invoice" ADD COLUMN kind text;
ALTER TABLE "Invoice" ADD COLUMN "subscriptionId" text;
ALTER TABLE "Invoice" ADD COLUMN currency text;
ALTER TABLE "Invoice" ADD COLUMN "periodStart" timestamp;
ALTER TABLE "Invoice" ADD COLUMN "periodEnd" timestamp;
ALTER TABLE "Invoice" ADD COLUMN total numeric;
ALTER TABLE "Invoice" ADD COLUMN "paidAt" timestamp;
ALTER TABLE "Invoice" ADD COLUMN "updatedAt" timestamp NOT NULL DEFAULT (now() AT TIME ZONE 'UTC');
ALTER TABLE "Invoice" ALTER COLUMN status DROP DEFAULT;
ALTER TABLE "Invoice" ALTER COLUMN status TYPE "InvoiceStatus" USING status::"InvoiceStatus";
ALTER TABLE "TenantPurchase" ADD COLUMN "invoiceId" text;
ALTER TABLE "TenantPurchase" ADD COLUMN "subscriptionId" text;
ALTER TABLE "TenantPurchase" ADD COLUMN "updatedAt" timestamp NOT NULL DEFAULT (now() AT TIME ZONE 'UTC');
ALTER TABLE "TenantPurchase" ALTER COLUMN status DROP DEFAULT;
ALTER TABLE "TenantPurchase" ALTER COLUMN status TYPE "PurchaseStatus" USING status::"PurchaseStatus";
ALTER TABLE "Subscription" ADD COLUMN "planVersionId" text;
ALTER TABLE "Subscription" ADD COLUMN "cancelAtPeriodEnd" boolean NOT NULL DEFAULT false;
ALTER TABLE "Subscription" ADD COLUMN "canceledAt" timestamp;
ALTER TABLE "Subscription" ADD COLUMN "endedAt" timestamp;
ALTER TABLE "Subscription" ADD COLUMN "entitlementsSnapshot" jsonb;
ALTER TABLE "Subscription" ADD COLUMN "updatedAt" timestamp NOT NULL DEFAULT (now() AT TIME ZONE 'UTC');
ALTER TABLE "Subscription" ALTER COLUMN status DROP DEFAULT;
ALTER TABLE "Subscription" ALTER COLUMN status TYPE "SubscriptionStatus" USING status::"SubscriptionStatus";
ALTER TABLE "PlanVersion" ADD COLUMN interval text;
ALTER TABLE "PlanVersion" ADD COLUMN "intervalDays" bigint;
ALTER TABLE "Tenant" ADD COLUMN "suspendedAt" timestamp;
ALTER TABLE "Tenant" ADD COLUMN "currentPeriodStart" timestamp;
ALTER TABLE "Tenant" ADD COLUMN "currentPeriodEnd" timestamp;
ALTER TABLE "Tenant" ADD COLUMN "updatedAt" timestamp NOT NULL DEFAULT (now() AT TIME ZONE 'UTC');
ALTER TABLE "PostpaidGrant" ADD COLUMN "grantedById" text;
ALTER TABLE "PostpaidGrant" ADD COLUMN "revokedById" text;
ALTER TABLE "PostpaidGrant" ADD COLUMN "updatedAt" timestamp NOT NULL DEFAULT (now() AT TIME ZONE 'UTC');

CREATE TABLE "PaymentProof" (
  id text PRIMARY KEY, "invoiceId" text, "tenantId" uuid NOT NULL,
  "methodId" text, amount numeric NOT NULL, "transactionId" text,
  status "PaymentProofStatus" NOT NULL DEFAULT 'PENDING',
  "reviewedBy" text, "reviewedAt" timestamp, "rejectionReason" text,
  "createdAt" timestamp NOT NULL DEFAULT (now() AT TIME ZONE 'UTC'),
  "updatedAt" timestamp NOT NULL DEFAULT (now() AT TIME ZONE 'UTC'));
CREATE TABLE "Payment" (
  id text PRIMARY KEY, "invoiceId" text, "tenantId" uuid NOT NULL,
  "methodId" text, "proofId" text, amount numeric NOT NULL,
  currency text, reference text, "receivedAt" timestamp,
  "recordedBy" text,
  "createdAt" timestamp NOT NULL DEFAULT (now() AT TIME ZONE 'UTC'));
CREATE TABLE "CreditNote" (
  id text PRIMARY KEY, "tenantId" uuid NOT NULL, amount numeric NOT NULL,
  currency text, reason text, "appliedInvoiceId" text,
  "createdAt" timestamp NOT NULL DEFAULT (now() AT TIME ZONE 'UTC'));
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ecomate_app;

-- Billing seed: invoice 1000, prior payment 250, applied credit 50
-- => due 700. Proof 800.25 => payment 700, overpayment credit 100.25.
INSERT INTO "Invoice" (id,"tenantId",status,number,kind,"subscriptionId",currency,"periodStart","periodEnd",total,metadata)
VALUES ('inv-1','11111111-1111-4111-8111-111111111111','OPEN','INV-1','SUBSCRIPTION',NULL,'BDT','2026-12-01 00:00:00','2027-01-01 00:00:00',1000.00,'{}'::jsonb);
INSERT INTO "Payment" (id,"invoiceId","tenantId",amount,currency,"recordedBy")
VALUES ('pay-prior','inv-1','11111111-1111-4111-8111-111111111111',250.00,'BDT','op-0');
INSERT INTO "CreditNote" (id,"tenantId",amount,currency,reason,"appliedInvoiceId")
VALUES ('cn-prior','11111111-1111-4111-8111-111111111111',50.00,'BDT','prior','inv-1');
INSERT INTO "PaymentProof" (id,"invoiceId","tenantId","methodId",amount,"transactionId",status)
VALUES ('proof-1','inv-1','11111111-1111-4111-8111-111111111111','pm-1',800.25,'TXN-1','PENDING');
