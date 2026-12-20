import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { PackingService } from '../packing.service';

/** Packet18-E 'packing.writes' dual-path tests. Golden: embedded PG. */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'packing.reads': { owner: 't', description: 't', expiry: 't' },
  'packing.writes': { owner: 't', description: 't', expiry: 't' },
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = () =>
  makeFlags({ DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'packing.writes' });
type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: never, opts?: unknown) => {
    options.push(opts);
    return (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query });
  });
  return { database: { withTenant }, withTenant, calls, options };
}
function makePrisma() {
  return {
    order: { findFirst: jest.fn() },
    packingLock: {
      findFirst: jest.fn(),
      upsert: jest.fn().mockResolvedValue({ id: 'lock-1' }),
      delete: jest.fn(),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    packingEvent: { create: jest.fn().mockResolvedValue({}), findMany: jest.fn() },
  };
}
function makeService(prisma: unknown, database: unknown, flags: ClosureFlagsService) {
  return new PackingService(prisma as never, {} as never, database as never, flags);
}
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
const lockRow = {
  tenantId: TENANT_ID, id: 'lock-1', orderId: 'o1', packerId: 'u1',
  startedAt: new Date(), expiresAt: new Date(Date.now() + 60000),
};
const happy: Handler = (text) =>
  text.includes('FROM "Order" o')
    ? [{ id: 'o1', statusName: 'Confirmed', lockPackerId: null, lockExpiresAt: null }]
    : text.startsWith('INSERT INTO "PackingLock"')
      ? [lockRow]
      : text.includes('FROM "PackingLock" pl')
        ? [{ packerId: 'u1' }]
        : [{ id: 'x' }];

describe('PackingService writes closure', () => {
  it('default off: openOrder stays Prisma, db untouched', async () => {
    const prisma = makePrisma();
    prisma.order.findFirst.mockResolvedValue({
      id: 'o1', status: { name: 'Confirmed' }, packingLock: null,
    });
    const { database, withTenant } = makeDatabase(happy);
    const svc = makeService(prisma, database, makeFlags({}));
    await inTenant(() => svc.openOrder('o1', 'u1'));
    expect(prisma.packingLock.upsert).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled openOrder: checks+upsert one write tx, OPENED event separate', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase(happy);
    const svc = makeService(prisma, database, enabled());
    const lock = await inTenant(() => svc.openOrder('o1', 'u1'));
    expect(lock.id).toBe('lock-1');
    expect(options[0]).toEqual({ accessMode: 'read-write', operationClass: 'write' });
    const upsert = calls.find((c) => c.text.startsWith('INSERT INTO "PackingLock"'));
    expect(upsert?.text).toContain('ON CONFLICT ("orderId") DO UPDATE');
    expect(upsert?.text).toContain('WHERE pl.tenant_id = $1');
    expect(calls.some((c) => c.text.startsWith('INSERT INTO "PackingEvent"'))).toBe(true);
    expect(prisma.packingLock.upsert).not.toHaveBeenCalled();
  });

  it('enabled openOrder: other packer unexpired -> Conflict, no upsert', async () => {
    const handler: Handler = (text) =>
      text.includes('FROM "Order" o')
        ? [{ id: 'o1', statusName: 'Confirmed', lockPackerId: 'u2', lockExpiresAt: new Date(Date.now() + 60000) }]
        : [{ id: 'x' }];
    const { database, calls } = makeDatabase(handler);
    const svc = makeService(makePrisma(), database, enabled());
    await expect(inTenant(() => svc.openOrder('o1', 'u1'))).rejects.toThrow(
      'Order is being packed by another user',
    );
    expect(calls.some((c) => c.text.startsWith('INSERT'))).toBe(false);
  });

  it('enabled scanOrder: match inserts SCAN_VERIFIED; leak code matched:false no insert', async () => {
    const handler: Handler = (text) =>
      text.includes('FROM "PackingLock" pl')
        ? [{ packerId: 'u1' }]
        : text.includes('FROM "Order" o')
          ? [{ id: 'o1', statusName: 'Confirmed' }]
          : text.includes('FROM "OrderItem"')
            ? [{ id: 'i1', quantity: 2, isManual: false, manualName: null, productName: 'Panjabi', variantSku: 'SKU-1', variantProductName: null }]
            : text.includes('GROUP BY')
              ? [{ itemId: 'i1', n: '1' }]
              : [{ id: 'e1' }];
    const { database, calls } = makeDatabase(handler);
    const svc = makeService(makePrisma(), database, enabled());
    await expect(inTenant(() => svc.scanOrder('o1', 'u1', 'sku-1'))).resolves.toMatchObject({
      matched: true, verifiedQty: 2, requiredQty: 2, allVerified: true,
    });
    expect(calls.some((c) => c.text.includes('SCAN_VERIFIED'))).toBe(true);
    const leak = makeDatabase(handler);
    const svc2 = makeService(makePrisma(), leak.database, enabled());
    await expect(inTenant(() => svc2.scanOrder('o1', 'u1', 'ORD-123456-1234'))).resolves.toEqual({
      matched: false, code: 'ORD-123456-1234',
    });
    expect(leak.calls.some((c) => c.text.startsWith('INSERT'))).toBe(false);
  });

  it('enabled releaseLock: own lock deletes + event; missing lock success no event', async () => {
    const { database, calls } = makeDatabase(happy);
    const svc = makeService(makePrisma(), database, enabled());
    await expect(inTenant(() => svc.releaseLock('o1', 'u1'))).resolves.toEqual({ success: true });
    expect(calls.some((c) => c.text.startsWith('DELETE FROM "PackingLock"'))).toBe(true);
    const missing = makeDatabase(() => []);
    const svc2 = makeService(makePrisma(), missing.database, enabled());
    await expect(inTenant(() => svc2.releaseLock('o1', 'u1'))).resolves.toEqual({ success: true });
    expect(missing.calls.some((c) => c.text.startsWith('INSERT'))).toBe(false);
  });
});
