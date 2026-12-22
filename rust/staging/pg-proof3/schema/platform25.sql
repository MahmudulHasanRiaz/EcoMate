-- Wave 25 platform additions: plans + operators proof.
CREATE TYPE "BillingInterval" AS ENUM ('MONTHLY','YEARLY','CUSTOM');
DELETE FROM "PlanVersion";
DELETE FROM "Plan";
ALTER TABLE "Plan" ALTER COLUMN id TYPE uuid USING gen_random_uuid();
ALTER TABLE "Plan" ADD COLUMN slug text;
ALTER TABLE "Plan" ADD COLUMN description text;
ALTER TABLE "Plan" ADD COLUMN "isActive" boolean DEFAULT true;
ALTER TABLE "Plan" ADD COLUMN "isPublic" boolean DEFAULT true;
ALTER TABLE "Plan" ADD COLUMN "isFree" boolean DEFAULT false;
ALTER TABLE "Plan" ADD COLUMN "sortOrder" int DEFAULT 0;
ALTER TABLE "Plan" ADD COLUMN badge text;
ALTER TABLE "Plan" ADD COLUMN "createdAt" timestamp DEFAULT (now() AT TIME ZONE 'UTC');
ALTER TABLE "Plan" ADD COLUMN "updatedAt" timestamp DEFAULT (now() AT TIME ZONE 'UTC');
CREATE UNIQUE INDEX plan_slug_uq ON "Plan"(slug);
ALTER TABLE "PlanVersion" ALTER COLUMN id TYPE uuid USING gen_random_uuid();
ALTER TABLE "PlanVersion" ALTER COLUMN "planId" TYPE uuid USING NULL;
ALTER TABLE "PlanVersion" ADD COLUMN version int DEFAULT 1;
ALTER TABLE "PlanVersion" ALTER COLUMN interval TYPE "BillingInterval" USING 'MONTHLY'::"BillingInterval";
ALTER TABLE "PlanVersion" ADD COLUMN "trialDays" int;
ALTER TABLE "PlanVersion" ALTER COLUMN features TYPE text[] USING NULL;
ALTER TABLE "PlanVersion" ADD COLUMN "graceDays" int;
ALTER TABLE "PlanVersion" ADD COLUMN "isDefault" boolean DEFAULT false;
ALTER TABLE "PlanVersion" ADD COLUMN "effectiveFrom" timestamp;
ALTER TABLE "PlanVersion" ADD COLUMN "archivedAt" timestamp;
ALTER TABLE "PlanVersion" ADD COLUMN "createdAt" timestamp DEFAULT (now() AT TIME ZONE 'UTC');
ALTER TABLE "PlanVersion" ADD COLUMN "updatedAt" timestamp DEFAULT (now() AT TIME ZONE 'UTC');
INSERT INTO "Plan" (id,slug,name,"sortOrder") VALUES
 ('44444444-4444-4444-8444-444444444444','growth','Growth',1);
INSERT INTO "PlanVersion" (id,"planId",version,price,currency,features,limits,pricing,"isDefault") VALUES
 ('55555555-5555-4555-8555-555555555555','44444444-4444-4444-8444-444444444444',1,
  2499.00,'BDT',ARRAY['orders','inbox'],'{"products":100}'::jsonb,
  '{"metering":{"includedOrders":500}}'::jsonb,true);
CREATE TABLE "PlatformUser" (
  id uuid PRIMARY KEY, email text, name text, role text, status text,
  "avatarKey" text, "lastLoginAt" timestamp,
  "createdAt" timestamp DEFAULT (now() AT TIME ZONE 'UTC'),
  "updatedAt" timestamp DEFAULT (now() AT TIME ZONE 'UTC'));
INSERT INTO "PlatformUser" (id,email,name,role,status) VALUES
 ('66666666-6666-4666-8666-666666666666','boss@proof.local','Proof Boss','SUPERADMIN','ACTIVE'),
 ('77777777-7777-4777-8777-777777777777','bill@proof.local','Proof Billing','BILLING','ACTIVE');
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ecomate_app;
