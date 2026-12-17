import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { PurchasesService } from '../purchases.service';

/**
 * Money dual-path tests (packet22 batch E, 'purchases.create').
 * create + items-bearing update totals only; config update stays
 * 'purchases.writes'; GRN/shortClose/cancel have their own
 * granular keys (packet23/24). Real flags + injected registry;
 * fakes else. Golden embedded PG: packet22e spec (DEC-22).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = Object.fromEntries(
  ['purchases.reads', 'purchases.writes', 'purchases.create',
   'purchases.short-close', 'purchases.cancel', 'purchases.grn'].map((k) => [
    k,
    { owner: 'd', description: 't', expiry: 't' },
  ]),
);
function makeFlags(closures?: string) {
  return new ClosureFlagsService({
    env: (closures
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: closures }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const purchaseRow = {
  tenantId: TENANT_ID, id: 'po-1', supplierId: 'sup-1',
  referenceNo: 'PO-261217-0001',
  orderDate: new Date('2026-12-17T00:00:00Z'), expectedDate: null,
  status: 'ordered', subtotal: '101.01', taxAmount: '0.00',
  discount: '0.00', total: '101.01', paidAmount: '0.00', notes: 'n',
  createdBy: null, createdAt: new Date(), updatedAt: new Date(),
};
const supplierRow = {
  tenantId: TENANT_ID, id: 'sup-1', name: 'S', slug: 's',
  contactPerson: null, email: null, phone: null, address: null,
  city: null, country: 'Bangladesh', taxId: null, paymentTerms: null,
  notes: null, isActive: true, createdAt: new Date(), updatedAt: new Date(),
  totalPurchases: '0.00', totalPaid: '0.00', balance: '0.00',
};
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
      findFirst: jest
        .fn()
        .mockResolvedValue({ id: 'po-1', status: 'cancelled', items: [] }),
    },
    goodsReceiptNote: { count: jest.fn().mockResolvedValue(0) },
    $transaction: jest.fn(async () => ({ id: 'po-prisma' })),
  };
}
const makeService = (prisma: unknown, database: unknown, flags: ClosureFlagsService) =>
  new PurchasesService(prisma as never, {} as never, {} as never, database as never, flags);
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

const itemRow = (params?: unknown[]) => ({
  tenantId: TENANT_ID, id: params?.[1], purchaseId: params?.[2],
  productId: params?.[3], variantId: params?.[4], description: null,
  quantity: params?.[5], unitPrice: params?.[6], totalPrice: params?.[7],
  totalBill: params?.[7], receivedQty: 0, shortClosedQty: 0,
  shortCloseReason: null,
});
const happy: Handler = (text, params) => {
  if (text.startsWith('SELECT s.id')) return [{ id: 'sup-1' }];
  if (text.startsWith('SELECT p.id, p.type'))
    return [{ id: params?.[1], type: 'simple' }];
  if (text.startsWith('INSERT INTO "PurchaseCounter"')) return [{ seq: 1 }];
  if (text.startsWith('INSERT INTO "Purchase" AS pu')) return [purchaseRow];
  if (text.startsWith('INSERT INTO "PurchaseItem"')) return [itemRow(params)];
  if (text.startsWith('INSERT INTO "PurchaseEvent"')) return [{ id: 'ev-1' }];
  if (text.includes('FROM "Supplier" s')) return [supplierRow];
  if (text.startsWith('SELECT pu.id, pu.status'))
    return [{ id: 'po-1', status: 'partially_received' }];
  if (text.includes('count(*)')) return [{ count: 0 }];
  if (text.startsWith('DELETE FROM "PurchaseItem"')) return [{ id: 'old-1' }];
  if (text.startsWith('UPDATE "Purchase" AS pu')) return [purchaseRow];
  return [];
};
const createDto = {
  supplierId: 'sup-1',
  items: [
    { productId: 'prod-1', quantity: 3, totalBill: 1.005 },
    { productId: 'prod-2', quantity: 1, totalBill: 100 },
  ],
} as never;

describe('PurchasesService money closure (packet22E purchases.create)', () => {
  it('flag OFF: create + items update stay Prisma, identical', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(happy);
    const svc = makeService(prisma, database, makeFlags());
    await inTenant(() => svc.create(createDto));
    await inTenant(() =>
      svc.update('po-1', { items: [{ productId: 'p', quantity: 1, totalBill: 5 }] } as never),
    );
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('granular: purchases.writes ON alone does not flip create', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(happy);
    const svc = makeService(prisma, database, makeFlags('purchases.writes'));
    await inTenant(() => svc.create(createDto));
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('granular: purchases.create ON alone does not flip config update', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(happy);
    const svc = makeService(prisma, database, makeFlags('purchases.create'));
    await inTenant(() => svc.update('po-1', { notes: 'x' } as never));
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flag ON create: exact bignumber rounding-once, counter, tenant params', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase(happy);
    const svc = makeService(prisma, database, makeFlags('purchases.create'));
    const out = (await inTenant(() => svc.create(createDto))) as Record<string, any>;
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(options).toEqual([{ accessMode: 'read-write', operationClass: 'write' }]);
    // 1.005/3 exact = 0.335 -> 0.34 (float path pins 0.33, golden).
    const itemInserts = calls.filter((c) => c.text.startsWith('INSERT INTO "PurchaseItem"'));
    expect(itemInserts[0].params?.[6]).toBe('0.34');
    expect(itemInserts[0].params?.[7]).toBe('1.01');
    expect(itemInserts[1].params?.[6]).toBe('100');
    const counter = calls.find((c) => c.text.startsWith('INSERT INTO "PurchaseCounter"'))!;
    expect(counter.text).toContain('ON CONFLICT (tenant_id, date)');
    expect(counter.params?.[0]).toBe(TENANT_ID);
    const purchaseInsert = calls.find((c) => c.text.startsWith('INSERT INTO "Purchase" AS pu'))!;
    expect(purchaseInsert.params).toContain('101.01'); // exact sum 101.005 -> round once
    for (const c of calls) expect(c.params?.[0]).toBe(TENANT_ID);
    const event = calls.find((c) => c.text.startsWith('INSERT INTO "PurchaseEvent"'))!;
    expect(event.params?.[4]).toContain('৳101.005');
    expect(JSON.parse(event.params?.[5] as string)).toEqual({
      items: 2, subtotal: 101.005,
    });
    expect(out.subtotal).toBeInstanceOf(Prisma.Decimal);
    expect(out.supplier.id).toBe('sup-1');
    expect(out.items).toHaveLength(2);
  });

  it('flag ON create: supplier 404 before items-empty 400 (Prisma order)', async () => {
    const { database } = makeDatabase((text) =>
      text.startsWith('SELECT s.id') ? [] : happy(text),
    );
    const svc = makeService(makePrisma(), database, makeFlags('purchases.create'));
    await expect(
      inTenant(() => svc.create({ supplierId: 'ghost', items: [] } as never)),
    ).rejects.toThrow(new NotFoundException('Supplier with ID ghost not found'));
  });

  it('flag ON create: variable product without variant -> 400 exact', async () => {
    const { database } = makeDatabase((text, params) =>
      text.startsWith('SELECT p.id, p.type')
        ? [{ id: params?.[1], type: 'variable' }]
        : happy(text, params),
    );
    const svc = makeService(makePrisma(), database, makeFlags('purchases.create'));
    await expect(inTenant(() => svc.create(createDto))).rejects.toThrow(
      new BadRequestException('Product prod-1 is variable — select a variant'),
    );
  });

  it('flag ON items update: replace + totals + status ordered + event + grns shape', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase(happy);
    const svc = makeService(prisma, database, makeFlags('purchases.create'));
    const out = (await inTenant(() =>
      svc.update('po-1', {
        notes: 'edited',
        items: [{ productId: 'prod-1', quantity: 3, totalBill: 1.005 }],
      } as never),
    )) as Record<string, any>;
    expect(prisma.purchase.findFirst).not.toHaveBeenCalled();
    expect(calls.some((c) => c.text.startsWith('DELETE FROM "PurchaseItem"'))).toBe(true);
    const upd = calls.find((c) => c.text.startsWith('UPDATE "Purchase" AS pu'))!;
    expect(upd.text).toContain("status = 'ordered'");
    expect(upd.text).toContain('pu.tenant_id = $1');
    expect(upd.params).toContain('1.01');
    expect(out.items[0].unitPrice.toString()).toBe('0.34');
    expect(out.grns).toEqual([]);
    expect(out.supplier.id).toBe('sup-1');
  });

  it('flag ON items update: GRN-locked -> 409, no delete', async () => {
    const { database, calls } = makeDatabase((text, params) =>
      text.includes('count(*)') ? [{ count: 2 }] : happy(text, params),
    );
    const svc = makeService(makePrisma(), database, makeFlags('purchases.create'));
    await expect(
      inTenant(() =>
        svc.update('po-1', { items: [{ productId: 'p', quantity: 1, totalBill: 5 }] } as never),
      ),
    ).rejects.toThrow(
      new ConflictException('Only notes can be updated after goods have been received'),
    );
    expect(calls.some((c) => c.text.startsWith('DELETE'))).toBe(false);
  });

  it('flag ON: GRN stays Prisma-pinned (Serializable stock closure refused)', async () => {
    const prisma = makePrisma(); // purchase cancelled -> 409 before tx
    const { database, withTenant } = makeDatabase(happy);
    const svc = makeService(prisma, database, makeFlags('purchases.create'));
    await expect(
      inTenant(() =>
        svc.createGrn('po-1', { warehouseId: 'wh-1', items: [] } as never),
      ),
    ).rejects.toThrow(
      new ConflictException('Cannot create GRN for a cancelled purchase'),
    );
    expect(prisma.purchase.findFirst).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });
});
