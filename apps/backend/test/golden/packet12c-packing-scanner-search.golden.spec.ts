import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { PackingDrizzleRepository } from '../../src/packing/packing-drizzle.repository';
import { ScannerDrizzleRepository } from '../../src/scanner/scanner-drizzle.repository';
import { SearchDrizzleRepository } from '../../src/search/search-drizzle.repository';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation, packet12-C (DEC-22):
 * packing.reads + scanner.reads + search.reads on embedded PG.
 * New path = repositories on withTenant (tenant_id=$1 + RLS).
 * Old-shape = same SQL semantics with RLS GUC only, no explicit
 * tenant predicate (what Prisma/raw executed). Tenant B holds
 * matching-name trap rows for every surface. FKs omitted,
 * enums TEXT (repo casts ::text), money DECIMAL(10,2).
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const W = (d: string) => `${d} 10:00:00`;
const T = 'TEXT';
const TS = 'TIMESTAMP(3)';

const TABLES: Record<string, [string, string][]> = {
  OrderStatus: [['name', T], ['color', T], ['nextStatuses', 'JSONB']],
  User: [['firstName', T], ['lastName', T]],
  Order: [
    ['displayId', T], ['kind', T], ['customerId', T], ['statusId', T],
    ['total', 'DECIMAL(10,2)'], ['assignedToId', T], ['guestName', T],
    ['guestPhone', T], ['customerPhone', T], ['customerFirstName', T],
    ['customerLastName', T], ['trashedAt', TS], ['createdAt', TS],
    ['updatedAt', TS],
  ],
  OrderItem: [
    ['orderId', T], ['productId', T], ['variantId', T], ['quantity', 'INTEGER'],
    ['price', 'DECIMAL(10,2)'], ['isManual', 'BOOLEAN'], ['manualName', T],
    ['createdAt', TS],
  ],
  Product: [
    ['name', T], ['type', T], ['sku', T], ['images', 'JSONB'],
    ['basePrice', 'DECIMAL(10,2)'], ['salePrice', 'DECIMAL(10,2)'],
    ['isActive', 'BOOLEAN'],
  ],
  ProductVariant: [
    ['productId', T], ['sku', T], ['image', T], ['images', 'JSONB'],
    ['price', 'DECIMAL(10,2)'], ['salePrice', 'DECIMAL(10,2)'],
  ],
  ProductVariantAttributeValue: [['variantId', T], ['attributeValueId', T]],
  AttributeValue: [['value', T], ['hexCode', T], ['attributeId', T]],
  Attribute: [['name', T]],
  PackingLock: [
    ['orderId', T], ['packerId', T], ['startedAt', TS], ['expiresAt', TS],
  ],
  PackingEvent: [
    ['orderId', T], ['packerId', T], ['type', T], ['createdAt', TS],
  ],
  Dispatch: [
    ['orderId', T], ['courier', T], ['consignmentId', T], ['trackingCode', T],
    ['status', T], ['createdAt', TS],
  ],
  CustomerProfile: [['name', T], ['phone', T], ['email', T]],
};

function schemaSql(): string {
  const tables = Object.entries(TABLES)
    .map(([name, cols]) => {
      const defs = cols.map(([c, ty]) => `"${c}" ${ty}`).join(', ');
      return (
        `CREATE TABLE "${name}" ("tenant_id" UUID NOT NULL DEFAULT ` +
        `(NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, ` +
        `"id" TEXT NOT NULL, ${defs}, CONSTRAINT "${name}_pkey" PRIMARY KEY ("id"));`
      );
    })
    .join('\n');
  const names = Object.keys(TABLES).map((n) => `'${n}'`).join(',');
  return `
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
${tables}
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[${names}] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;
}

let golden: GoldenDb;
let db: DatabaseService;
let oldPool: Pool;
let packing: PackingDrizzleRepository;
let scanner: ScannerDrizzleRepository;
let search: SearchDrizzleRepository;

function serviceConfig(connectionString: string): DatabaseConfig {
  return {
    enabled: true,
    connectionString,
    poolMax: 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000,
    lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-golden-packet12c',
  };
}

async function seed(
  tenantId: string,
  table: string,
  rows: Record<string, unknown>[],
): Promise<void> {
  await db.withTenant(tenantId, async (tx) => {
    for (const row of rows) {
      const cols = Object.keys(row);
      await tx.query(
        `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) ` +
          `VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
        cols.map((c) =>
          c === 'images' || c === 'nextStatuses'
            ? JSON.stringify(row[c])
            : row[c],
        ),
      );
    }
  });
}

async function oldQuery(
  tenantId: string,
  sql: string,
  params: unknown[] = [],
): Promise<Record<string, unknown>[]> {
  const client = await oldPool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [
      tenantId,
    ]);
    const res = await client.query(sql, params as never[]);
    await client.query('COMMIT');
    return res.rows;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

const status = (id: string, name: string) => ({
  id, name, color: '#111111', nextStatuses: [],
});
const order = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  displayId: `ORD-260101-${id.slice(-4)}`,
  kind: 'SALE',
  customerId: null,
  statusId: 'st-conf-a',
  total: '1500.50',
  assignedToId: null,
  guestName: 'Guest A',
  guestPhone: '01700000001',
  customerPhone: null,
  customerFirstName: 'Karim',
  customerLastName: 'Uddin',
  trashedAt: null,
  createdAt: W('2026-12-01'),
  updatedAt: W('2026-12-02'),
  ...over,
});

async function seedAll(): Promise<void> {
  for (const [tenant, sfx] of [
    [TENANT_A, 'a'],
    [TENANT_B, 'b'],
  ] as const) {
    await seed(tenant, 'OrderStatus', [
      status(`st-conf-${sfx}`, 'Confirmed'),
      status(`st-hold-${sfx}`, 'Packing Hold'),
      status(`st-packed-${sfx}`, 'Packed'),
    ]);
    await seed(tenant, 'User', [
      { id: `user-${sfx}`, firstName: 'Packer', lastName: sfx.toUpperCase() },
    ]);
    await seed(tenant, 'Product', [
      {
        id: `prod-${sfx}`, name: 'Panjabi Classic', type: 'variable',
        sku: 'PAN-1', images: ['p.jpg'], basePrice: '2000.00',
        salePrice: null, isActive: true,
      },
    ]);
    await seed(tenant, 'ProductVariant', [
      {
        id: `var-${sfx}`, productId: `prod-${sfx}`, sku: 'PAN-RED-M',
        image: 'v.jpg', images: [], price: '1800.00', salePrice: '1500.50',
      },
    ]);
    await seed(tenant, 'Attribute', [{ id: `attr-${sfx}`, name: 'Color' }]);
    await seed(tenant, 'AttributeValue', [
      {
        id: `av-${sfx}`, value: 'Red', hexCode: '#ff0000',
        attributeId: `attr-${sfx}`,
      },
    ]);
    await seed(tenant, 'ProductVariantAttributeValue', [
      { id: `pvav-${sfx}`, variantId: `var-${sfx}`, attributeValueId: `av-${sfx}` },
    ]);
    await seed(tenant, 'CustomerProfile', [
      {
        id: `cust-${sfx}`, name: 'Karim Uddin', phone: '01700000001',
        email: 'karim@example.com',
      },
    ]);
  }
  await seed(TENANT_A, 'Order', [
    order('ord-a001', { customerId: 'cust-a' }),
    order('ord-a002', {
      statusId: 'st-packed-a', assignedToId: 'user-a',
      updatedAt: W('2026-12-03'),
    }),
    order('ord-a003', { trashedAt: W('2026-12-02') }),
  ]);
  await seed(TENANT_B, 'Order', [
    order('ord-b001', { statusId: 'st-conf-b', customerId: 'cust-b' }),
  ]);
  await seed(TENANT_A, 'OrderItem', [
    {
      id: 'item-a1', orderId: 'ord-a001', productId: 'prod-a',
      variantId: 'var-a', quantity: 2, price: '750.25', isManual: false,
      manualName: null, createdAt: W('2026-12-01'),
    },
    {
      id: 'item-a2', orderId: 'ord-a001', productId: null, variantId: null,
      quantity: 1, price: '10.00', isManual: true, manualName: 'Gift wrap',
      createdAt: W('2026-12-01'),
    },
  ]);
  await seed(TENANT_A, 'PackingLock', [
    {
      id: 'lock-a', orderId: 'ord-a001', packerId: 'user-a',
      startedAt: W('2026-12-02'), expiresAt: null,
    },
  ]);
  await seed(TENANT_A, 'PackingEvent', [
    {
      id: 'ev-a1', orderId: 'ord-a002', packerId: 'user-a', type: 'PACKED',
      createdAt: W('2026-12-03'),
    },
  ]);
  await seed(TENANT_A, 'Dispatch', [
    {
      id: 'dsp-a', orderId: 'ord-a001', courier: 'STEADFAST',
      consignmentId: 'SF123456', trackingCode: null, status: 'DISPATCHED',
      createdAt: W('2026-12-02'),
    },
  ]);
  await seed(TENANT_B, 'Dispatch', [
    {
      id: 'dsp-b', orderId: 'ord-b001', courier: 'STEADFAST',
      consignmentId: 'SF123456', trackingCode: null, status: 'DISPATCHED',
      createdAt: W('2026-12-02'),
    },
  ]);
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(
    `[golden-packet12c] mode=${golden.mode} server=${golden.serverVersion}`,
  );
  const owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  try {
    await owner.query(schemaSql());
  } finally {
    await owner.end();
  }
  db = new DatabaseService({ config: serviceConfig(golden.appUrl) });
  oldPool = new Pool({ connectionString: golden.appUrl, max: 2 });
  packing = new PackingDrizzleRepository(db);
  scanner = new ScannerDrizzleRepository(db);
  search = new SearchDrizzleRepository(db);
  await seedAll();
}, 120_000);

afterAll(async () => {
  await db?.onModuleDestroy();
  await oldPool?.end();
  await golden?.stop();
}, 60_000);

describe('packing.reads golden', () => {
  it('queue deep shape + isolation (B trap excluded, trashed excluded)', async () => {
    const result = await packing.queue(TENANT_A, undefined, 100);
    expect(result?.total).toBe(1);
    const o = result!.orders[0];
    expect(o.id).toBe('ord-a001');
    expect(o.status.name).toBe('Confirmed');
    expect(o.packingLock.packer.firstName).toBe('Packer');
    expect(o.items).toHaveLength(2);
    expect(o.items[0].product.variants[0].attributeValues[0].attributeValue)
      .toEqual({
        value: 'Red', hexCode: '#ff0000', attribute: { name: 'Color' },
      });
    expect(o.items[1].isManual).toBe(true);
    expect(o.items[1].product).toBeNull();
  });

  it('queue search ILIKE escaped: % matches nothing literally', async () => {
    const result = await packing.queue(TENANT_A, '%', 100);
    expect(result?.total).toBe(0);
    const hit = await packing.queue(TENANT_A, 'guest a', 100);
    expect(hit?.total).toBe(1);
  });

  it('orderDetail + activeLocks + checkOrderStatus', async () => {
    const detail = await packing.orderDetail(TENANT_A, 'ord-a001');
    expect(detail.statusesFound).toBe(true);
    expect(detail.order?.items).toHaveLength(2);
    const locks = await packing.activeLocks(TENANT_A);
    expect(locks).toHaveLength(1);
    expect(locks[0].order.displayId).toContain('a001');
    await expect(
      packing.checkOrderStatus(TENANT_A, 'ord-260101-a001'),
    ).resolves.toMatchObject({ id: 'ord-a001', status: { name: 'Confirmed' } });
    await expect(
      packing.checkOrderStatus(TENANT_A, 'ord-b001'),
    ).resolves.toBeNull();
  });

  it('stats zero-diff vs old-shape counts + history events', async () => {
    const today = new Date('2026-12-01T00:00:00.000Z');
    const got = await packing.stats(TENANT_A, undefined, today);
    const [old] = await oldQuery(
      TENANT_A,
      `SELECT
        (SELECT count(*)::int FROM "Order" WHERE "trashedAt" IS NULL
          AND "statusId" = 'st-packed-a'
          AND "updatedAt" >= '2026-12-01 00:00:00') AS packed,
        (SELECT count(*)::int FROM "Order" WHERE "trashedAt" IS NULL
          AND "statusId" = 'st-hold-a'
          AND "updatedAt" >= '2026-12-01 00:00:00') AS held,
        (SELECT count(*)::int FROM "Order" WHERE "trashedAt" IS NULL
          AND "statusId" = 'st-conf-a') AS pending`,
    );
    assertZeroDiff('packing stats', old, got);
    const history = await packing.history(TENANT_A, 'user-a');
    expect(history?.orders.map((o: any) => o.id)).toEqual(['ord-a002']);
    expect(history?.events).toHaveLength(1);
    expect(history?.events[0].type).toBe('PACKED');
  });
});

describe('scanner.reads golden', () => {
  it('orderByDisplayId + isolation', async () => {
    const got: any = await scanner.orderByDisplayId(
      TENANT_A,
      'ORD-260101-A001',
    );
    expect(got.id).toBe('ord-a001');
    expect(got.total).toBe('1500.50');
    expect(got.items).toHaveLength(2);
    expect(got.items[0].price).toBe('750.25');
    expect(got.dispatches.map((d: any) => d.id)).toEqual(['dsp-a']);
    expect(got.dispatches[0].order).toBeUndefined();
  });

  it('dispatchCandidates: B same consignment excluded', async () => {
    const rows = await scanner.dispatchCandidates(
      TENANT_A,
      'SF123456',
      'SF123456',
    );
    expect(rows.map((r: any) => r.id)).toEqual(['dsp-a']);
    expect(rows[0].order.displayId).toContain('a001');
    expect(rows[0].order.items).toHaveLength(2);
    const map = await scanner.statusMap(TENANT_A);
    expect(map.get('st-conf-a')).toBe('Confirmed');
    expect(map.has('st-conf-b')).toBe(false);
  });
});

describe('search.reads golden', () => {
  it('orders zero-diff vs old raw SQL (RLS only) + B excluded', async () => {
    const got = await search.orders(TENANT_A, 'karim', 5);
    const old = await oldQuery(
      TENANT_A,
      `SELECT o.id, o."displayId" AS "displayId", o.total::text AS total,
              os.name AS status,
              COALESCE(cp.name, o."guestName") AS "customerName",
              COALESCE(cp.phone, o."guestPhone") AS phone
       FROM "Order" o
       LEFT JOIN "OrderStatus" os ON os.id = o."statusId"
       LEFT JOIN "CustomerProfile" cp ON cp.id = o."customerId"
       WHERE o."displayId" ILIKE $1 OR o."guestName" ILIKE $1
          OR o."guestPhone" ILIKE $1 OR cp.phone ILIKE $1
          OR cp.name ILIKE $1
       ORDER BY (o."displayId" ILIKE $3 OR o."guestPhone" ILIKE $3
                 OR cp.phone ILIKE $3) DESC, o."createdAt" DESC, o.id ASC
       LIMIT $2::int`,
      ['%karim%', 5, 'karim%'],
    );
    assertZeroDiff('search orders', old, got);
    expect(got.every((r) => !r.id.includes('-b'))).toBe(true);
  });

  it('products variable min-variant price + customers isolation', async () => {
    const products = await search.products(TENANT_A, 'panjabi', 5);
    expect(products).toEqual([
      { id: 'prod-a', name: 'Panjabi Classic', sku: 'PAN-1', price: '1500.50' },
    ]);
    const byVariantSku = await search.products(TENANT_A, 'pan-red', 5);
    expect(byVariantSku.map((p) => p.id)).toEqual(['prod-a']);
    const customers = await search.customers(TENANT_A, 'karim', 5);
    expect(customers.map((c) => c.id)).toEqual(['cust-a']);
  });
});
