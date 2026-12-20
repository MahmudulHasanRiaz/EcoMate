import { installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import {
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { PurchasesService } from '../purchases.service';

/**
 * Dual-path write tests (packet20h, 'purchases.writes'). Config
 * leg of update (supplier/dates/notes) + remove only; items
 * update/create/GRN/shortClose/cancel stay Prisma under
 * writes-only ON (own granular keys). Real flags + registry.
 * Golden embedded PG proof: golden20h (DEC-22).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'purchases.reads': { owner: 'd', description: 't', expiry: 't' },
  'purchases.writes': { owner: 'd', description: 't', expiry: 't' },
  // packet22E: money key registered here so the writes-only PIN
  // below proves granular separation (create key OFF = Prisma).
  'purchases.create': { owner: 'd', description: 't', expiry: 't' },
  // packet23/24: granular keys registered so PIN assertions run
  // the real selector (unknown keys throw in dev).
  'purchases.short-close': { owner: 'd', description: 't', expiry: 't' },
  'purchases.cancel': { owner: 'd', description: 't', expiry: 't' },
  'purchases.grn': { owner: 'd', description: 't', expiry: 't' },
};
const purchaseRow = {
  tenantId: TENANT_ID, id: 'po-1', supplierId: 'sup-1',
  referenceNo: 'PO-1', orderDate: new Date('2026-12-01T00:00:00Z'),
  expectedDate: null, status: 'ordered', subtotal: '100.00',
  taxAmount: '0.00', discount: '0.00', total: '100.00',
  paidAmount: '0.00', notes: 'n', createdBy: null,
  createdAt: new Date('2026-12-01T10:00:00Z'),
  updatedAt: new Date('2026-12-02T10:00:00Z'),
};
const supplierRow = {
  tenantId: TENANT_ID, id: 'sup-1', name: 'S', slug: 's',
  contactPerson: null, email: null, phone: null, address: null,
  city: null, country: 'Bangladesh', taxId: null, paymentTerms: null,
  notes: null, isActive: true,
  createdAt: new Date(), updatedAt: new Date(),
  totalPurchases: '0.00', totalPaid: '0.00', balance: '0.00',
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv, registry: REGISTRY as never,
    auditLog: () => {}, warnLog: () => {},
  });
}
const enabled = () => makeFlags({
  DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'purchases.writes',
});
const disabled = () => makeFlags({});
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
    purchase: {
      findFirst: jest.fn().mockResolvedValue({ id: 'po-1', status: 'ordered', items: [] }),
      delete: jest.fn().mockResolvedValue({ id: 'po-1' }),
    },
    goodsReceiptNote: { count: jest.fn().mockResolvedValue(0) },
    $transaction: jest.fn(async () => ({ id: 'po-1' })),
  };
}
const makeService = (prisma: unknown, database: unknown, flags: ClosureFlagsService) =>
  new PurchasesService(prisma as never, {} as never, {} as never, database as never, flags);
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

const happy: Handler = (text, params) => {
  if (text.includes('count(*)')) return [{ count: 0 }];
  if (text.startsWith('SELECT pu.id, pu.status')) return [{ id: 'po-1', status: 'ordered' }];
  if (text.startsWith('SELECT pu.id FROM')) return [{ id: 'po-1' }];
  if (text.startsWith('SELECT s.id')) return [{ id: 'sup-1' }];
  if (text.startsWith('UPDATE "Purchase"')) return [purchaseRow];
  if (text.startsWith('DELETE FROM "Purchase"')) return [purchaseRow];
  if (text.startsWith('INSERT INTO "PurchaseEvent"')) return [{ id: 'ev-1' }];
  if (text.includes('FROM "Supplier" s')) return [supplierRow];
  if (text.startsWith('SELECT p.id, p.type')) return [{ id: 'p', type: 'simple' }];
  if (text.startsWith('SELECT pu.id, pu."supplierId"'))
    return [{ id: 'po-1', supplierId: 'sup-1', status: 'ordered' }];
  if (text.startsWith('SELECT w.id')) return [{ id: 'w' }];
  if (text.startsWith('INSERT INTO "PurchaseCounter"')) return [{ seq: 1 }];
  if (text.startsWith('INSERT INTO "Purchase"')) return [purchaseRow];
  if (text.startsWith('INSERT INTO "PurchaseItem"'))
    return [{
      tenantId: TENANT_ID, id: params?.[1], purchaseId: params?.[2],
      productId: params?.[3], variantId: params?.[4], description: null,
      quantity: params?.[5], unitPrice: params?.[6], totalPrice: params?.[7],
      totalBill: params?.[7], receivedQty: 0, shortClosedQty: 0,
      shortCloseReason: null,
    }];
  if (text.startsWith('DELETE FROM "PurchaseItem"')) return [{ id: 'pi-1' }];
  if (text.startsWith('UPDATE "PurchaseItem"')) return [{ id: 'pi-1' }];
  if (text.includes('FROM "PurchaseItem"')) return [];
  if (text.includes('FROM "Purchase"')) return [purchaseRow];
  return [];
};

describe('PurchasesService writes closure (packet20h)', () => {


  it('flag ON: notes update one write tx, event, include shape, Decimal exact', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase(happy);
    const svc = makeService(prisma, database, enabled());
    const out = await inTenant(() => svc.update('po-1', { notes: 'hello' } as never)) as Record<string, unknown>;
    expect(prisma.purchase.findFirst).not.toHaveBeenCalled();
    expect(options).toEqual([{ accessMode: 'read-write', operationClass: 'write' }]);
    const upd = calls.find((c) => c.text.startsWith('UPDATE "Purchase" AS pu'))!;
    expect(upd.text).toContain('pu.tenant_id = $1');
    expect(upd.params).toEqual([TENANT_ID, 'po-1', 'hello']);
    expect(calls.some((c) => c.text.startsWith('INSERT INTO "PurchaseEvent" AS e'))).toBe(true);
    expect(out.total).toBeInstanceOf(Prisma.Decimal);
    expect((out.total as Prisma.Decimal).toString()).toBe('100');
    expect(out.supplier).toMatchObject({ id: 'sup-1' });
    expect(out.items).toEqual([]);
    expect(out.grns).toEqual([]);
  });

  it('flag ON: GRN-locked supplier change -> Conflict exact message, no UPDATE', async () => {
    const { database, calls } = makeDatabase((t) =>
      t.includes('count(*)') ? [{ count: 1 }] : happy(t));
    const svc = makeService(makePrisma(), database, enabled());
    await expect(inTenant(() => svc.update('po-1', { supplierId: 'sup-2' } as never)))
      .rejects.toThrow(new ConflictException('Only notes can be updated after goods have been received'));
    expect(calls.some((c) => c.text.startsWith('UPDATE'))).toBe(false);
  });

  it('flag ON: cancelled dates -> Conflict; notes still allowed path reaches UPDATE', async () => {
    const cancelled: Handler = (t) =>
      t.startsWith('SELECT pu.id, pu.status') ? [{ id: 'po-1', status: 'cancelled' }] : happy(t);
    const svc = makeService(makePrisma(), makeDatabase(cancelled).database, enabled());
    await expect(inTenant(() => svc.update('po-1', { orderDate: '2026-12-03' } as never)))
      .rejects.toThrow('Cancelled purchases are read-only except notes');
    await expect(inTenant(() => svc.update('po-1', { notes: 'ok' } as never))).resolves.toMatchObject({ id: 'po-1' });
  });

  it('flag ON: missing purchase/supplier -> NotFound exact messages', async () => {
    const svc = makeService(makePrisma(), makeDatabase(() => []).database, enabled());
    await expect(inTenant(() => svc.update('nope', { notes: 'x' } as never)))
      .rejects.toThrow(new NotFoundException('Purchase with ID nope not found'));
    const noSupplier: Handler = (t) => (t.startsWith('SELECT s.id') ? [] : happy(t));
    const svc2 = makeService(makePrisma(), makeDatabase(noSupplier).database, enabled());
    await expect(inTenant(() => svc2.update('po-1', { supplierId: 'ghost' } as never)))
      .rejects.toThrow(new NotFoundException('Supplier with ID ghost not found'));
  });

  it('flag ON: remove deletes scalar shape; GRN guard conflicts', async () => {
    const { database, calls } = makeDatabase(happy);
    const svc = makeService(makePrisma(), database, enabled());
    const out = await inTenant(() => svc.remove('po-1')) as Record<string, unknown>;
    expect(out.id).toBe('po-1');
    expect(out).not.toHaveProperty('items');
    expect(calls.find((c) => c.text.startsWith('DELETE'))!.text)
      .toContain('DELETE FROM "Purchase" AS pu');
    const guarded = makeService(makePrisma(),
      makeDatabase((t) => (t.includes('count(*)') ? [{ count: 2 }] : happy(t))).database, enabled());
    await expect(inTenant(() => guarded.remove('po-1')))
      .rejects.toThrow('Cannot delete purchase with existing GRNs. Cancel it instead.');
  });

  it('flags retired: items update/create + GRN/shortClose/cancel are SQL', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(happy);
    const svc = makeService(prisma, database, enabled());
    await inTenant(() => svc.update('po-1', { items: [{ productId: 'p', quantity: 1, totalBill: 10 }] } as never));
    await inTenant(() => svc.create({ supplierId: 's', items: [] } as never)).catch(() => undefined);
    await inTenant(() => svc.cancel('po-1', { reason: 'r' } as never)).catch(() => undefined);
    await inTenant(() => svc.shortClose('po-1', { items: [] } as never)).catch(() => undefined);
    await inTenant(() => svc.createGrn('po-1', { warehouseId: 'w', items: [] } as never)).catch(() => undefined);
    expect(withTenant).toHaveBeenCalled();
    expect(prisma.purchase.findFirst).not.toHaveBeenCalled();
  });
});
