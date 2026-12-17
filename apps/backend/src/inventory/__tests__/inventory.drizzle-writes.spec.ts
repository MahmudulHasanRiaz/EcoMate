import { ConflictException, NotFoundException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { InventoryService } from '../inventory.service';

/**
 * Dual-path write tests (packet20h, 'inventory.writes'). ONLY
 * rejectTransferRequest (status/notes CAS) under the coarse key;
 * adjust/transfer/approve convert only under packet23 granular
 * keys ('inventory.adjust'/'inventory.transfer', OFF here).
 * Golden embedded PG proof: golden20h (DEC-22).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'inventory.reads': { owner: 'd', description: 't', expiry: 't' },
  'inventory.writes': { owner: 'd', description: 't', expiry: 't' },
  'inventory.adjust': { owner: 'd', description: 't', expiry: 't' },
  'inventory.transfer': { owner: 'd', description: 't', expiry: 't' },
};
const transferRow = {
  tenantId: TENANT_ID, id: 'tr-1', idempotencyKey: 'k1',
  sourceWarehouseId: 'wh-1', destWarehouseId: 'wh-2',
  status: 'REJECTED', notes: 'orig — rejected, reason: no, by u1',
  performedBy: null, requestedBy: 'u9', orderId: null,
  createdAt: new Date('2026-12-01T10:00:00Z'), completedAt: null,
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv, registry: REGISTRY as never,
    auditLog: () => {}, warnLog: () => {},
  });
}
const enabled = () => makeFlags({
  DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'inventory.writes',
});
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
    stockTransfer: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'tr-1', status: 'REQUESTED', notes: 'orig',
        sourceWarehouse: null, destWarehouse: null, items: [], requestedBy: null,
      }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    userProfile: { findMany: jest.fn().mockResolvedValue([]) },
    $transaction: jest.fn(async () => undefined),
  };
}
const makeService = (prisma: unknown, database: unknown, flags: ClosureFlagsService) =>
  new InventoryService(
    prisma as never, {} as never, {} as never, {} as never,
    {} as never, {} as never, undefined, database as never, flags,
  );
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
const happy: Handler = (text) => {
  if (text.startsWith('SELECT t.id, t.status')) return [{ id: 'tr-1', status: 'REQUESTED', notes: 'orig' }];
  if (text.startsWith('UPDATE "StockTransfer"')) return [transferRow];
  if (text.includes('FROM "Warehouse" w'))
    return [
      { id: 'wh-1', name: 'A', type: 'warehouse' },
      { id: 'wh-2', name: 'B', type: 'showroom' },
    ];
  if (text.includes('FROM "UserProfile" u'))
    return [{ id: 'u9', firstName: 'F', lastName: 'L', email: 'e@x' }];
  return [];
};

describe('InventoryService writes closure (packet20h)', () => {
  it('flag OFF: reject stays Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(happy);
    const svc = makeService(prisma, database, makeFlags({}));
    await inTenant(() => svc.rejectTransferRequest('tr-1', 'u1', 'no'));
    expect(prisma.stockTransfer.updateMany).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flag ON: CAS reject one write tx, exact notes, folded include shape', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase(happy);
    const svc = makeService(prisma, database, enabled());
    const out = await inTenant(() =>
      svc.rejectTransferRequest('tr-1', 'u1', ' no ')) as Record<string, unknown>;
    expect(prisma.stockTransfer.findFirst).not.toHaveBeenCalled();
    expect(options).toEqual([{ accessMode: 'read-write', operationClass: 'write' }]);
    const upd = calls.find((c) => c.text.startsWith('UPDATE "StockTransfer" AS t'))!;
    expect(upd.text).toContain("t.tenant_id = $1");
    expect(upd.text).toContain("t.status = 'REQUESTED'");
    expect(upd.params).toEqual([TENANT_ID, 'tr-1', 'orig — rejected, reason: no, by u1']);
    expect(out.status).toBe('REJECTED');
    expect(out.sourceWarehouse).toEqual({ id: 'wh-1', name: 'A', type: 'warehouse' });
    expect(out.destWarehouse).toEqual({ id: 'wh-2', name: 'B', type: 'showroom' });
    expect(out.items).toEqual([]);
    expect(out.requestedByUser).toEqual({ id: 'u9', firstName: 'F', lastName: 'L', email: 'e@x' });
  });

  it('flag ON: missing -> 404; CAS lost -> Conflict with pre-read status', async () => {
    const svc = makeService(makePrisma(), makeDatabase(() => []).database, enabled());
    await expect(inTenant(() => svc.rejectTransferRequest('nope', 'u1')))
      .rejects.toThrow(new NotFoundException('Transfer request not found'));
    const lost: Handler = (t) =>
      t.startsWith('UPDATE') ? [] : happy(t);
    const svc2 = makeService(makePrisma(), makeDatabase(lost).database, enabled());
    await expect(inTenant(() => svc2.rejectTransferRequest('tr-1', 'u1')))
      .rejects.toThrow(new ConflictException('Transfer request is already requested'));
  });

  it('PIN coarse flag ON, granular OFF: approve stays Prisma', async () => {
    const prisma = makePrisma();
    prisma.$transaction = jest.fn(async () => {
      throw new Error('tx-entered');
    }) as never;
    const { database, withTenant } = makeDatabase(happy);
    const svc = makeService(prisma, database, enabled());
    await expect(inTenant(() => svc.approveTransferRequest('tr-1', 'u1')))
      .rejects.toThrow();
    expect(prisma.$transaction).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });
});
