import * as fs from 'node:fs';
import * as path from 'node:path';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import {
  ImportOwningDrizzleRepository,
  importMoney,
  selectImportOrderCreate,
  selectImportProductGroup,
} from '../import-owning-drizzle.repository';

/**
 * Packet29-B unit tests ('import.product-group' +
 * 'import.order-create', flag OFF default): selection matrix,
 * exact-money boundary, SQL claim shapes on a fake tx. Real-DB
 * exactly-once/isolation proof is the golden spec (DEC-22).
 */
const TENANT = '11111111-1111-4111-8111-111111111111';
const REGISTERED = {
  'import.product-group': { owner: 't', description: 't', expiry: 't' },
  'import.order-create': { owner: 't', description: 't', expiry: 't' },
};
const flags = (env: Record<string, string>) =>
  new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT, slug: 't' }, fn);

function fakeDb(rowsFor: (sql: string) => Record<string, unknown>[]) {
  const query = jest.fn(async (sql: string, _p?: unknown[]) => rowsFor(sql));
  const withTenant = jest.fn(
    async (_t: string, fn: (tx: { query: typeof query }) => Promise<unknown>) =>
      fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}

describe('packet29-B selection', () => {
  it('default off / master off -> null (Prisma)', async () => {
    const repo = new ImportOwningDrizzleRepository(
      fakeDb(() => []).database as never,
    );
    await inTenant(async () => {
      expect(selectImportProductGroup(flags({}), repo)).toBeNull();
      expect(
        selectImportOrderCreate(
          flags({ DRIZZLE_CLOSURES: 'import.order-create' }),
          repo,
        ),
      ).toBeNull();
    });
  });

  it('enabled -> selection with tenant; unwired repo throws', async () => {
    const repo = new ImportOwningDrizzleRepository(
      fakeDb(() => []).database as never,
    );
    const on = flags({
      DRIZZLE_DATABASE_ENABLED: 'true',
      DRIZZLE_CLOSURES: 'import.product-group,import.order-create',
    });
    await inTenant(async () => {
      expect(selectImportProductGroup(on, repo)?.tenantId).toBe(TENANT);
      expect(selectImportOrderCreate(on, repo)?.tenantId).toBe(TENANT);
      expect(() => selectImportProductGroup(on, undefined)).toThrow(
        /refusing to silently fall back/,
      );
    });
  });
});

describe('packet29-B exact money', () => {
  it('HALF_UP 2dp once, exact string', () => {
    expect(importMoney(100.005)).toBe('100.01');
    expect(importMoney(2.675)).toBe('2.68');
    expect(importMoney(0)).toBe('0.00');
    expect(importMoney('1234567.891')).toBe('1234567.89');
  });
});

describe('packet29-B SQL claims (fake tx)', () => {
  it('order create: ON CONFLICT displayId claim, items only for winner', async () => {
    const { database, query } = fakeDb((sql) =>
      sql.includes('INSERT INTO "Order"') ? [{ id: 'o1' }] : [],
    );
    const repo = new ImportOwningDrizzleRepository(database as never);
    const out = await repo.createOrder(TENANT, {
      displayId: 'WC-1',
      customerId: null,
      statusId: 's1',
      subtotal: 10.005,
      shippingCharge: 0,
      discount: 0,
      total: 10.005,
      shippingAddress: {},
      customerNotes: null,
      guestName: 'G',
      guestPhone: null,
      customerEmail: null,
      customerPhone: null,
      customerFirstName: null,
      customerLastName: null,
      customerCity: null,
      customerState: null,
      customerZip: null,
      customerCountry: 'BD',
      paymentOptionType: 'CASH_ON_DELIVERY',
      paymentStatus: 'UNPAID',
      viewToken: 'tok',
      timeline: [],
      recognition: {},
      createdAtIso: new Date().toISOString(),
      items: [{ productId: null, variantId: null, quantity: 1, price: 10.005 }],
    });
    expect(out).toEqual({ created: true, orderId: 'o1' });
    const orderSql = query.mock.calls[0][0] as string;
    expect(orderSql).toContain(
      'ON CONFLICT (tenant_id, "displayId") DO NOTHING',
    );
    expect(query.mock.calls[0][1]).toContain('10.01');
    expect(query.mock.calls[1][0]).toContain('INSERT INTO "OrderItem"');
    for (const [sql, params] of query.mock.calls) {
      expect(sql).toContain('tenant_id');
      expect((params as unknown[])[0]).toBe(TENANT);
      expect(sql).not.toContain('sql.raw');
    }
  });

  it('order conflict loser inserts no items', async () => {
    const { database, query } = fakeDb(() => []);
    const repo = new ImportOwningDrizzleRepository(database as never);
    const out = await repo.createOrder(TENANT, {
      displayId: 'WC-1',
      customerId: null,
      statusId: 's1',
      subtotal: 1,
      shippingCharge: 0,
      discount: 0,
      total: 1,
      shippingAddress: {},
      customerNotes: null,
      guestName: null,
      guestPhone: null,
      customerEmail: null,
      customerPhone: null,
      customerFirstName: null,
      customerLastName: null,
      customerCity: null,
      customerState: null,
      customerZip: null,
      customerCountry: 'BD',
      paymentOptionType: null,
      paymentStatus: 'UNPAID',
      viewToken: 'tok2',
      timeline: [],
      recognition: {},
      createdAtIso: new Date().toISOString(),
      items: [{ productId: null, variantId: null, quantity: 1, price: 1 }],
    });
    expect(out.created).toBe(false);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('product group: advisory xact lock first, tenant-scoped', async () => {
    const { database, query } = fakeDb(() => []);
    const repo = new ImportOwningDrizzleRepository(database as never);
    await repo.runProductGroup(TENANT, 'SKU-1', async () => 'done');
    expect(query.mock.calls[0][0]).toContain('pg_advisory_xact_lock');
    expect(query.mock.calls[0][1]).toEqual([TENANT, 'import-product:SKU-1']);
  });

  it('source pin: no raw-unsafe / platform / session GUC', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '../import-owning-drizzle.repository.ts'),
      'utf8',
    );
    expect(src).not.toContain('$queryRawUnsafe');
    expect(src).not.toContain('sql.raw');
    expect(src).not.toContain('withPlatform');
    expect(src).not.toContain('set_config');
  });
});
