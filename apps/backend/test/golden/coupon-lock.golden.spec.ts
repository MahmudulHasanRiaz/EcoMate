import { Client } from 'pg';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Coupon lock tenant predicate (2026-12-17, Boss staging-first fix).
 * Live Prisma path SQL in coupons.service apply() + orders.service
 * create(): code is unique only per tenant, so WHERE must carry
 * tenant_id explicitly, not rely on RLS alone. Proof: same code in
 * two tenants, NO RLS policy on the table (worst case) — old SQL
 * returns an arbitrary/both rows, new SQL returns exactly the
 * caller's tenant row and locks only it.
 */
const OLD_SQL =
  'SELECT id FROM "Coupon" WHERE code = $1 FOR UPDATE';
const NEW_COUPONS_SQL =
  'SELECT id, "isActive", "maxUses", "usedCount", "maxUsesPerCustomer", "expiresAt", "startsAt", "minOrderValue", type, value, "percentageCap" FROM "Coupon" WHERE tenant_id = $1 AND code = $2 FOR UPDATE';
const NEW_ORDERS_SQL =
  'SELECT id, "isActive", type, value, "minOrderValue", "percentageCap", "maxUses", "usedCount", "maxUsesPerCustomer", "expiresAt", "startsAt" FROM "Coupon" WHERE tenant_id = $1 AND code = $2 FOR UPDATE';
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

describe('coupon lock tenant predicate golden', () => {
  let db: GoldenDb;
  let client: Client;
  beforeAll(async () => {
    db = await bootGoldenDb();
    client = new Client({ connectionString: db.ownerUrl });
    await client.connect();
    await client.query(`CREATE TABLE "Coupon" (
      tenant_id uuid NOT NULL, id text PRIMARY KEY, code text NOT NULL,
      "isActive" boolean NOT NULL DEFAULT true, "maxUses" int,
      "usedCount" int NOT NULL DEFAULT 0, "maxUsesPerCustomer" int,
      "expiresAt" timestamptz, "startsAt" timestamptz,
      "minOrderValue" numeric, type text NOT NULL DEFAULT 'flat',
      value numeric NOT NULL DEFAULT 10, "percentageCap" numeric,
      UNIQUE (tenant_id, code))`);
    await client.query(
      `INSERT INTO "Coupon" (tenant_id,id,code,value) VALUES ($1,'coupon-a','EID10',10),($2,'coupon-b','EID10',99)`,
      [A, B],
    );
  }, 60000);
  afterAll(async () => { await client?.end(); await db?.stop(); });

  it('old SQL without predicate sees both tenants (hazard repro)', async () => {
    await client.query('BEGIN');
    const r = await client.query(OLD_SQL, ['EID10']);
    expect(r.rows.map((x: any) => x.id).sort()).toEqual(['coupon-a', 'coupon-b']);
    await client.query('ROLLBACK');
  });

  it.each([
    ['coupons.apply', NEW_COUPONS_SQL],
    ['orders.create', NEW_ORDERS_SQL],
  ])('%s SQL returns only caller tenant row', async (_n, sql) => {
    await client.query('BEGIN');
    const ra = await client.query(sql, [A, 'EID10']);
    expect(ra.rows).toHaveLength(1);
    expect(ra.rows[0].id).toBe('coupon-a');
    expect(Number(ra.rows[0].value)).toBe(10);
    await client.query('ROLLBACK');
    await client.query('BEGIN');
    const rb = await client.query(sql, [B, 'EID10']);
    expect(rb.rows).toHaveLength(1);
    expect(rb.rows[0].id).toBe('coupon-b');
    await client.query('ROLLBACK');
    // Unknown tenant: not found, never another tenant's coupon.
    const rn = await client.query(sql, ['33333333-3333-4333-8333-333333333333', 'EID10']);
    expect(rn.rows).toHaveLength(0);
  });
});
