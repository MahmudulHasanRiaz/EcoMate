import { attachSqlFake, installTenantContext } from '../testing/sql-fake';
installTenantContext();
import { runWithTenant, tenantStorage } from '../tenancy/tenant-context';
import { CourierSettlementSettingsService } from '../courier-settlement/courier-settlement-settings.service';
import { CourierSettlementCostService } from '../courier-settlement/cost-projection.service';
import { MediaQueueService } from '../media/media-queue/media-queue.service';
import { OrderOthersService } from '../orders/order-others.service';

/**
 * Packet36-A residue unit proof (flags OFF in prod): selectors
 * fail to Prisma when OFF / context-less / unwired-off, and route
 * to parameterized SQL when ON. Golden twin-path proof lives in
 * packet36a-residue.golden.spec.ts (PACKET36A_GOLDEN=1).
 */
const TENANT = '22222222-2222-4222-8222-222222222222';
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT, slug: 't' }, fn);

function fakeDb(handler: (sql: string, params: unknown[]) => unknown[]) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const db = {
    withTenant: async (
      _tenantId: string,
      fn: (tx: unknown) => Promise<unknown>,
    ) =>
      fn({
        query: async (sql: string, params: unknown[] = []) => {
          calls.push({ sql, params });
          return handler(sql, params);
        },
      }),
  };
  return { db: db as never, calls };
}
const flagsOn = { isClosureEnabled: () => true } as never;
const flagsOff = { isClosureEnabled: () => false } as never;
const prismaBoom = new Proxy(
  {},
  {
    get: () => () => {
      throw new Error('Prisma must not be touched on the Drizzle path');
    },
  },
) as never;

describe('packet36-A residue selectors', () => {
  it('settings: flag irrelevant (SQL), context-less throws', async () => {
    const prisma = {
      systemSetting: {
        findFirst: jest.fn(async () => ({ value: 'true' })),
      },
    } as never;
    const off = new CourierSettlementSettingsService(attachSqlFake(prisma), attachSqlFake(prisma) as never, flagsOff);
    await expect(inTenant(() => off.isAccountingEnabled())).resolves.toBe(true);
    const { db, calls } = fakeDb(() => [{ value: 'false' }]);
    const on = new CourierSettlementSettingsService(prisma, db, flagsOn);
    // No tenant context -> selector throws, caught as disabled;
    // no SQL, no Prisma fallback.
    await tenantStorage.exit(async () => {
      await expect(on.isAccountingEnabled()).resolves.toBe(false);
    });
    expect(calls).toHaveLength(0);
    await expect(inTenant(() => on.isAccountingEnabled())).resolves.toBe(false);
    expect(calls[0].params).toEqual([TENANT, 'accounting_enabled']);
    expect(calls[0].sql).toContain('tenant_id = $1');
  });

  it('settings ensureAccount adopts conflict winner, created=false', async () => {
    let selects = 0;
    const account = {
      tenantId: TENANT,
      id: 'acc-1',
      code: 'courier-cash',
      name: 'Cash & Bank',
      type: 'asset',
      parentId: null,
      description: null,
      isActive: true,
      isGroup: false,
      isSystem: false,
      createdBy: null,
      updatedBy: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const { db, calls } = fakeDb((sql) => {
      if (sql.includes('"SystemSetting"')) return [];
      if (sql.startsWith('SELECT')) return ++selects === 1 ? [] : [account];
      return []; // INSERT ... ON CONFLICT DO NOTHING lost the race
    });
    const svc = new CourierSettlementSettingsService(prismaBoom, db, flagsOn);
    await expect(inTenant(() => svc.cashAccountId())).resolves.toBe('acc-1');
    // raw setting read + insert + winner re-select (no accountById:
    // no configured cash account)
    expect(
      calls.some((c) => c.sql.includes('ON CONFLICT (tenant_id, code)')),
    ).toBe(true);
  });

  it('cost project: exact decimal rows feed shared projection', async () => {
    const { db } = fakeDb(() => [
      {
        invoiceState: 'ACCOUNTING_POSTED',
        rowClass: 'DATA',
        orderId: 'ord-1',
        supersededByRowId: null,
        effectiveCharges: '100.10',
        declaredCharges: '100.10',
      },
      {
        invoiceState: 'ACCOUNTING_POSTED',
        rowClass: 'DATA',
        orderId: 'ord-1',
        supersededByRowId: null,
        effectiveCharges: '0.20',
        declaredCharges: '0.00',
      },
      {
        invoiceState: 'READY_FOR_REVIEW',
        rowClass: 'DATA',
        orderId: 'ord-1',
        supersededByRowId: null,
        effectiveCharges: '999.99',
        declaredCharges: '999.99',
      },
    ]);
    const svc = new CourierSettlementCostService(prismaBoom, db, flagsOn);
    await expect(inTenant(() => svc.project('ord-1'))).resolves.toEqual({
      hasContributingRows: true,
      projection: 100.3,
      zeroDeclaredChargeRows: 1,
      zeroCostReview: false,
    });
  });

  it('media scans: cursor page + stuck scan route to SQL', async () => {
    const { db, calls } = fakeDb((sql) =>
      sql.includes("'UPLOADED'") && sql.includes('id >')
        ? [{ id: 'm-2' }]
        : [{ id: 'm-1' }],
    );
    const queue = { add: jest.fn(async () => ({})) } as never;
    const svc = new MediaQueueService(
      queue,
      prismaBoom,
      {} as never,
      {} as never,
      undefined,
      db,
      flagsOn,
    );
    await expect(inTenant(() => svc.recoverStuck(5))).resolves.toEqual({
      recovered: 1,
    });
    await expect(
      inTenant(() => svc.backfill({ batchSize: 1, max: 1 })),
    ).resolves.toEqual({ queued: 1 });
    expect(calls.every((c) => c.sql.includes('tenant_id = $1'))).toBe(true);
  });

  it('order-others: missing order throws NotFound on Drizzle path', async () => {
    const { db } = fakeDb(() => []);
    const svc = new OrderOthersService(db, flagsOn);
    await expect(inTenant(() => svc.getForOrder('nope'))).rejects.toThrow(
      'Order not found',
    );
  });

  it('enabled but unwired throws instead of silent Prisma', async () => {
    const svc = new CourierSettlementCostService(prismaBoom, undefined as never, flagsOn);
    await expect(inTenant(() => svc.project('ord-1'))).rejects.toThrow(
      'not wired',
    );
  });
});
