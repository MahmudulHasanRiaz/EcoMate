import { Client } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { CouponsDrizzleRepository } from '../coupons-drizzle.repository';
import { CheckoutLeadsDrizzleRepository } from '../../checkout-leads/checkout-leads-drizzle.repository';
import { CheckoutLeadsConvertDrizzleRepository } from '../../checkout-leads/checkout-leads-convert-drizzle.repository';

/**
 * Golden embedded-PG, packet30 batch E (DEC-22), all flag OFF:
 * coupons.validate-apply (6 legs), checkout-leads.lead-create
 * (atomic dedup/counter/insert + fireLeadEvent reads, 6 legs),
 * checkout-leads.convert pre/post legs (6 legs). Exactly-once
 * under parallelism + exact money + tenant isolation.
 *
 * Run: PACKET30E_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet30e-residue.golden --runInBand
 */
const describeGolden =
  process.env.PACKET30E_GOLDEN === '1' ? describe : describe.skip;

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const TC = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const ST = `"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP`;

const SCHEMA = `
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid; RETURN NEW;
END; $$ LANGUAGE plpgsql;
CREATE TABLE "Order" (${TC}, id TEXT NOT NULL, ${ST}, PRIMARY KEY (id));
CREATE TABLE "Coupon" (${TC}, id TEXT NOT NULL, code TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'flat', value DECIMAL(10,2) NOT NULL,
  "minOrderValue" DECIMAL(10,2), "maxUses" INTEGER,
  "usedCount" INTEGER NOT NULL DEFAULT 0, "maxUsesPerCustomer" INTEGER,
  "percentageCap" DECIMAL(5,2), "startsAt" TIMESTAMP(3),
  "expiresAt" TIMESTAMP(3), "isActive" BOOLEAN NOT NULL DEFAULT true,
  ${ST}, PRIMARY KEY (id), UNIQUE (tenant_id, code));
CREATE TABLE "CouponUsage" (${TC}, id TEXT NOT NULL,
  "couponId" TEXT NOT NULL REFERENCES "Coupon"(id),
  "orderId" TEXT NOT NULL REFERENCES "Order"(id), "userId" TEXT,
  discount DECIMAL(10,2) NOT NULL,
  "usedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id));
CREATE TABLE "CheckoutLead" (${TC}, id TEXT NOT NULL, "displayId" TEXT,
  phone TEXT, name TEXT, email TEXT, address JSONB, items JSONB,
  payload JSONB, "paymentMethod" TEXT, status TEXT NOT NULL DEFAULT 'PENDING',
  fingerprint TEXT, "ctxId" TEXT, occurrences INTEGER NOT NULL DEFAULT 1,
  "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "assignedToId" TEXT, "assignedById" TEXT, "assignedAt" TIMESTAMP(3),
  "convertedAt" TIMESTAMP(3), "convertedById" TEXT, "convertedOrderId" TEXT,
  ${ST}, PRIMARY KEY (id), UNIQUE (tenant_id, "displayId"));
CREATE TABLE "OrderCounter" (${TC}, date TEXT NOT NULL,
  family TEXT NOT NULL DEFAULT 'ORD', seq INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, date, family));
CREATE TABLE "TrackingSnapshot" (${TC}, id TEXT NOT NULL,
  "eventType" TEXT NOT NULL, payload JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id));
CREATE TABLE "Product" (${TC}, id TEXT NOT NULL, sku TEXT, ${ST},
  PRIMARY KEY (id));
CREATE TABLE "OrderStatus" (${TC}, id TEXT NOT NULL, name TEXT NOT NULL,
  "isInitial" BOOLEAN NOT NULL DEFAULT false,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id));
CREATE TABLE "User" (${TC}, id TEXT NOT NULL, "firstName" TEXT NOT NULL,
  "lastName" TEXT NOT NULL, ${ST}, PRIMARY KEY (id));
CREATE TABLE "MarketingSession" (${TC}, id TEXT NOT NULL,
  "sessionToken" TEXT NOT NULL, "utmSource" TEXT, "utmMedium" TEXT,
  "utmCampaign" TEXT, "utmContent" TEXT, "utmTerm" TEXT, referrer TEXT,
  "landingUrl" TEXT, "clickId" TEXT, fbclid TEXT, ip TEXT,
  "userAgent" TEXT,
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id));
CREATE TABLE "Payment" (${TC}, id TEXT NOT NULL, "orderId" TEXT NOT NULL,
  status TEXT NOT NULL, PRIMARY KEY (id));
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['Order','Coupon','CouponUsage','CheckoutLead',
    'OrderCounter','TrackingSnapshot','Product','OrderStatus','User',
    'MarketingSession','Payment'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

let golden: GoldenDb;
let db: DatabaseService;

describeGolden('packet30e residue golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    console.log(`[golden-packet30e] mode=${golden.mode} ${golden.serverVersion}`);
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(SCHEMA);
    } finally {
      await owner.end().catch(() => undefined);
    }
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 8,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 15_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet30e',
    };
    db = new DatabaseService({ config });
    for (const [tenant, sfx] of [[A, 'a'], [B, 'b']] as const) {
      await db.withTenant(tenant, async (tx) => {
        await tx.query(
          `INSERT INTO "Order" (id) VALUES ('ord-${sfx}')`,
        );
        await tx.query(
          `INSERT INTO "Coupon" (id, code, type, value, "minOrderValue",
             "maxUses", "maxUsesPerCustomer", "percentageCap")
           VALUES ('cpn-${sfx}', 'EID10', 'percentage', 10.50, 500.25, 1, 1, 99.99)`,
        );
        await tx.query(
          `INSERT INTO "Product" (id, sku) VALUES ('prod-${sfx}', 'SKU-${sfx}')`,
        );
        await tx.query(
          `INSERT INTO "OrderStatus" (id, name, "isInitial") VALUES ('st-${sfx}', 'Pending', true)`,
        );
        await tx.query(
          `INSERT INTO "User" (id, "firstName", "lastName") VALUES ('user-${sfx}', 'Staff', '${sfx}')`,
        );
        await tx.query(
          `INSERT INTO "MarketingSession" (id, "sessionToken", "utmSource") VALUES ('ms-${sfx}', 'ctx-${sfx}', 'facebook')`,
        );
        await tx.query(
          `INSERT INTO "Payment" (id, "orderId", status) VALUES ('pay-${sfx}', 'ord-${sfx}', 'PAID')`,
        );
      });
    }
  }, 120_000);

  afterAll(async () => {
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('coupons validate exact money + apply exactly-once (maxUses=1, 6 parallel)', async () => {
    const repo = new CouponsDrizzleRepository(db);
    const v = await repo.validateCoupon(B, 'EID10', 'guest:+8801700000000');
    expect(v.valid).toBe(true);
    if (v.valid) {
      expect(v.coupon.value.toString()).toBe('10.5');
      expect(v.coupon.minOrderValue?.toString()).toBe('500.25');
      expect(v.coupon.percentageCap?.toString()).toBe('99.99');
    }
    expect((await repo.validateCoupon(B, 'NOPE', null)).valid).toBe(false);
    // Cross-tenant code is invisible (same code exists in A too).
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () =>
        repo.applyCoupon(B, 'EID10', 'ord-b', 'guest:+8801700000000', 10.5),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rows = await db.withTenant(B, (tx) =>
      tx.query(
        `SELECT c."usedCount", u.discount::text AS discount FROM "Coupon" c
         JOIN "CouponUsage" u ON u."couponId" = c.id WHERE c.tenant_id = $1`,
        [B],
      ),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].usedCount).toBe(1);
    expect(rows[0].discount).toBe('10.50');
    // Per-customer cap now fires in validate.
    const capped = await repo.validateCoupon(B, 'EID10', 'guest:+8801700000000');
    expect(capped.valid).toBe(false);
  });

  it('lead-create: 6 parallel same fingerprint = 1 lead, occurrences 6', async () => {
    const repo = new CheckoutLeadsDrizzleRepository(db);
    const out = await Promise.all(
      Array.from({ length: 6 }, () =>
        repo.createLeadAtomic(B, {
          phone: '+8801700000000',
          fingerprint: 'fp-1',
          counterDateKey: 'LEAD-261217',
          mergePayload: (e) => (e as object) ?? { a: 1 },
        }),
      ),
    );
    expect(out.filter((o) => o.created)).toHaveLength(1);
    expect(new Set(out.map((o) => o.lead.id)).size).toBe(1);
    expect(out[0].lead.displayId).toBe('LEAD-261217-0001');
    const rows = await db.withTenant(B, (tx) =>
      tx.query(
        `SELECT occurrences FROM "CheckoutLead" WHERE tenant_id = $1 AND fingerprint = 'fp-1'`,
        [B],
      ),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].occurrences).toBe(6);
    // Distinct creates mint unique seqs in-tx.
    const many = await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        repo.createLeadAtomic(B, {
          fingerprint: `fp-x${i}`,
          counterDateKey: 'LEAD-261217',
          mergePayload: () => undefined,
        }),
      ),
    );
    expect(new Set(many.map((m) => m.lead.displayId)).size).toBe(4);
  });

  it('leadEventReads cooldown + SKU; convert pre/post reads + isolation', async () => {
    const leads = new CheckoutLeadsDrizzleRepository(db);
    await db.withTenant(B, (tx) =>
      tx.query(
        `INSERT INTO "TrackingSnapshot" (id, "eventType", payload)
         VALUES ('ts-b', 'Lead', '{"customer":{"phone":"+8801700000000"}}'::jsonb)`,
      ),
    );
    const since = new Date(Date.now() - 3600_000);
    expect(
      (await leads.leadEventReads(B, '+8801700000000', since, ['prod-b'])).recent,
    ).toBe(true);
    const fresh = await leads.leadEventReads(B, '+8801999999999', since, ['prod-b']);
    expect(fresh.recent).toBe(false);
    expect(fresh.products).toEqual([{ id: 'prod-b', sku: 'SKU-b' }]);

    const created = await leads.createLeadAtomic(B, {
      fingerprint: 'fp-convert',
      ctxId: 'ctx-b',
      counterDateKey: 'LEAD-261217',
      mergePayload: () => undefined,
    });
    const conv = new CheckoutLeadsConvertDrizzleRepository(db);
    const pre = await conv.convertPreReads(B, created.lead.id, 'user-b');
    expect(pre.lead?.id).toBe(created.lead.id);
    expect(pre.initialStatus).toEqual({ id: 'st-b', name: 'Pending' });
    expect(pre.userData).toEqual({ firstName: 'Staff', lastName: 'b' });
    expect(pre.sessionFallback?.utmSource).toBe('facebook');
    // Isolation: tenant A cannot pre-read B's lead.
    expect((await conv.convertPreReads(A, created.lead.id, 'user-a')).lead).toBeNull();
    expect(await conv.paymentsForJournal(B, 'ord-b')).toEqual([
      { id: 'pay-b', status: 'PAID' },
    ]);
    expect(await conv.paymentsForJournal(A, 'ord-b')).toEqual([]);
  });
});
