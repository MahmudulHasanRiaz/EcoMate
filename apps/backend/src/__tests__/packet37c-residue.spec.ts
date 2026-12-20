import { attachSqlFake } from '../testing/sql-fake';
import { installTenantContext } from '../testing/sql-fake';
installTenantContext();
import { runWithTenant, tenantStorage } from '../tenancy/tenant-context';
import { ManagedStockLedgerService } from '../inventory/managed-stock-ledger.service';
import { MediaQueueProcessor } from '../media/media-queue/media-queue.processor';
import { OutboxRelayService } from '../tracking/outbox-relay.service';
import { scannerDrizzleLinkedReturnCandidates } from '../scanner/purposes/linked-return-candidates-drizzle.repository';
import { loadLinkedReturnCandidates } from '../scanner/purposes/linked-return-candidates';

/**
 * Packet37-C residue unit proof (flags OFF in prod): selectors
 * fail to Prisma when OFF / context-less, route to parameterized
 * SQL when ON, enabled-but-unwired throws. Golden twin-path
 * proof: packet37c-residue.golden.spec.ts (PACKET37C_GOLDEN=1).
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

describe('packet37-C residue selectors', () => {
  it('ledger: SQL regardless of flag, context-less throws, caller-tx stays caller', async () => {
    const prisma = {
      managedStockLedger: {
        findFirst: jest.fn(async () => ({ id: 'l1' })),
        create: jest.fn(async () => ({ id: 'l2' })),
      },
    } as never;
    const off = new ManagedStockLedgerService(attachSqlFake(prisma), attachSqlFake(prisma) as never, flagsOff);
    await expect(inTenant(() => off.hasExistingRestock('ord-1'))).resolves.toBe(true);
    const { db, calls } = fakeDb(() => []);
    const on = new ManagedStockLedgerService(prisma, db, flagsOn);
    await tenantStorage.exit(async () => {
      await expect(on.hasExistingRestock('ord-1')).rejects.toThrow(/Tenant context/);
    });
    expect(calls).toHaveLength(0);
    await expect(inTenant(() => on.hasExistingRestock('ord-1'))).resolves.toBe(false);
    expect(calls[0].params).toEqual([TENANT, 'ord-1']);
    expect(calls[0].sql).toContain('tenant_id = $1');
    // Caller tx leg never splits to Drizzle even when ON.
    const tx = {
      managedStockLedger: { create: jest.fn(async () => ({ id: 'tx1' })) },
    } as never;
    await expect(
      inTenant(() =>
        on.record(
          { quantity: 1, direction: 'IN' as never, type: 'RETURN' as never },
          tx,
        ),
      ),
    ).resolves.toEqual({ id: 'tx1' });
  });

  it('media processor: non-image READY via SQL, missing skips', async () => {
    const { db, calls } = fakeDb((sql) =>
      sql.startsWith('SELECT')
        ? [{ id: 'm1', mimeType: 'video/mp4', filename: 'f', url: 'u' }]
        : [{ id: 'm1' }],
    );
    const proc = new MediaQueueProcessor(
      prismaBoom,
      {} as never,
      {} as never,
      undefined,
      db,
      flagsOn,
    );
    await proc.process({
      name: 'process',
      data: { mediaId: 'm1', tenantId: TENANT },
    } as never);
    expect(calls).toHaveLength(2);
    expect(calls[1].sql).toContain(`'READY'::"MediaProcessingStatus"`);
    expect(calls.every((c) => c.sql.includes('tenant_id = $1'))).toBe(true);
  });

  it('outbox relay: claim+release via SQL, enqueue outside tx', async () => {
    const { db, calls } = fakeDb((sql) =>
      sql.startsWith('UPDATE "TrackingOutbox" SET status = \'CLAIMED\'')
        ? [{ id: 'o1', snapshotId: 's1', attemptCount: 0 }]
        : sql.startsWith('SELECT')
          ? [{ attemptCount: 0 }]
          : [],
    );
    const queue = {
      add: jest.fn(async () => {
        throw new Error('redis down');
      }),
    } as never;
    const relay = new OutboxRelayService(
      prismaBoom,
      queue,
      { get: async () => 'true' } as never,
      { list: () => [{ id: TENANT, slug: 't', status: 'ACTIVE' }] } as never,
      db,
      flagsOn,
    );
    await expect(relay.poll(10, 'relay-x')).resolves.toBe(0);
    expect(calls[0].sql).toContain('SKIP LOCKED');
    expect(calls[0].sql).toContain('tenant_id = $1');
    // release: select + update, attempt 0 -> 1
    expect(calls).toHaveLength(3);
    expect(calls[2].params[2]).toBe(1);
  });

  it('scanner linked: ON bundle shapes candidates, Prisma untouched', async () => {
    const { db, calls } = fakeDb((sql) => {
      if (sql.includes('FROM "Return"'))
        return [
          {
            id: 'ret-1',
            orderId: 'ord-1',
            displayId: 'RTN-1',
            type: 'FULL',
            status: 'REQUESTED',
            items: [{ productId: 'p1', quantity: 2 }],
            stockReconciled: false,
            exchangeOrderId: null,
          },
        ];
      if (sql.includes('"exchangeOfOrderId"')) return [];
      if (sql.includes('FROM "Order"'))
        return [{ id: 'ord-1', displayId: 'ORD-1' }];
      if (sql.includes('FROM "OrderItem"')) return [];
      if (sql.includes('FROM "Product"'))
        return [{ id: 'p1', name: 'Panjabi', sku: 'SKU1', images: [] }];
      return [];
    });
    const dual = await inTenant(async () =>
      scannerDrizzleLinkedReturnCandidates(db, flagsOn),
    );
    const out = await loadLinkedReturnCandidates(prismaBoom, 'ord-1', dual);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      kind: 'return',
      displayId: 'RTN-1',
      coversUnits: 2,
      processable: true,
    });
    expect(calls.every((c) => c.sql.includes('tenant_id = $1'))).toBe(true);
  });

  it('enabled but unwired throws instead of silent Prisma', async () => {
    const svc = new ManagedStockLedgerService(prismaBoom, undefined as never, flagsOn);
    await expect(inTenant(() => svc.hasExistingRestock('x'))).rejects.toThrow(
      'not wired',
    );
  });
});
