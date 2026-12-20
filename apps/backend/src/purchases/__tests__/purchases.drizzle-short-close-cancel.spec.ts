import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { PurchasesService } from '../purchases.service';

/**
 * Packet23 batch E dual-path tests: granular
 * 'purchases.short-close' + 'purchases.cancel' whole closures
 * (no stock/money legs). GRN has its own key (packet24). Flags +
 * injected registry; fakes else. Golden: packet23e spec.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = Object.fromEntries(
  [
    'purchases.reads', 'purchases.writes', 'purchases.create',
    'purchases.short-close', 'purchases.cancel', 'purchases.grn',
  ].map((k) => [k, { owner: 'd', description: 't', expiry: 't' }]),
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
  referenceNo: 'PO-1', orderDate: new Date('2026-12-01T00:00:00Z'),
  expectedDate: null, status: 'partially_received', subtotal: '100.00',
  taxAmount: '0.00', discount: '0.00', total: '100.00',
  paidAmount: '0.00', notes: 'n', createdBy: null,
  createdAt: new Date(), updatedAt: new Date(),
};
const supplierRow = {
  tenantId: TENANT_ID, id: 'sup-1', name: 'S', slug: 's',
  contactPerson: null, email: null, phone: null, address: null,
  city: null, country: 'Bangladesh', taxId: null, paymentTerms: null,
  notes: null, isActive: true, createdAt: new Date(), updatedAt: new Date(),
  totalPurchases: '0.00', totalPaid: '0.00', balance: '0.00',
};
const itemRow = {
  tenantId: TENANT_ID, id: 'pi-1', purchaseId: 'po-1',
  productId: null, variantId: null, description: null, quantity: 10,
  unitPrice: '10.00', totalPrice: '100.00', totalBill: '100.00',
  receivedQty: 4, shortClosedQty: 1, shortCloseReason: null,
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
function makePrisma(status = 'partially_received') {
  return {
    purchase: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'po-1', status, referenceNo: 'PO-1',
        items: [{ id: 'pi-1', quantity: 10, shortClosedQty: 1 }],
      }),
    },
    $transaction: jest.fn(async () => ({ id: 'po-prisma' })),
  };
}
const makeService = (prisma: unknown, database: unknown, flags: ClosureFlagsService) =>
  new PurchasesService(prisma as never, {} as never, {} as never, database as never, flags);
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

const happy: Handler = (text) => {
  if (text.startsWith('SELECT pu.id, pu.status'))
    return [{ id: 'po-1', status: 'partially_received' }];
  if (text.includes('FROM "GoodsReceiptNoteItem"') && text.includes('"receivedQty" FROM'))
    return [{ purchaseItemId: 'pi-1', receivedQty: 4 }];
  if (text.startsWith('SELECT i.quantity'))
    return [{ quantity: 10, shortClosedQty: 6, received: 4, accepted: 4, rejected: 0 }];
  if (text.startsWith('UPDATE "PurchaseItem"')) return [{ id: 'pi-1' }];
  if (text.startsWith('UPDATE "Purchase" AS pu SET status')) return [{ id: 'po-1' }];
  if (text.startsWith('INSERT INTO "PurchaseEvent"')) return [{ id: 'ev-1' }];
  if (text.includes('FROM "Supplier" s')) return [supplierRow];
  if (text.includes('FROM "Purchase" pu')) return [purchaseRow];
  if (text.includes('FROM "PurchaseItem" i')) return [itemRow];
  return [];
};

describe('packet23E purchases.short-close/cancel dual-path', () => {
  it('flag OFF: shortClose + cancel stay Prisma identical', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(happy);
    const svc = makeService(prisma, database, makeFlags());
    await inTenant(() => svc.shortClose('po-1', { items: [] } as never));
    await inTenant(() => svc.cancel('po-1', { reason: 'r' } as never));
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('granular: writes/create ON alone flips neither; each key flips only its own', async () => {
    for (const closures of ['purchases.writes', 'purchases.create']) {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase(happy);
      const svc = makeService(prisma, database, makeFlags(closures));
      await inTenant(() => svc.shortClose('po-1', { items: [] } as never));
      await inTenant(() => svc.cancel('po-1', { reason: 'r' } as never));
      expect(withTenant).not.toHaveBeenCalled();
    }
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(happy);
    const svc = makeService(prisma, database, makeFlags('purchases.short-close'));
    await inTenant(() =>
      svc.shortClose('po-1', {
        items: [{ purchaseItemId: 'pi-1', qty: 5, reason: ' short ' }],
      } as never, 'user-1'),
    );
    expect(withTenant).toHaveBeenCalledTimes(1);
    await inTenant(() => svc.cancel('po-1', { reason: 'r' } as never));
    expect(withTenant).toHaveBeenCalledTimes(1); // cancel still Prisma
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('flag ON shortClose: increment+reason trim, status, event, summary, tenant params', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase(happy);
    const svc = makeService(prisma, database, makeFlags('purchases.short-close'));
    const out = (await inTenant(() =>
      svc.shortClose('po-1', {
        items: [{ purchaseItemId: 'pi-1', qty: 5, reason: ' short ' }],
      } as never, 'user-1'),
    )) as Record<string, any>;
    expect(prisma.purchase.findFirst).not.toHaveBeenCalled();
    expect(options).toEqual([{ accessMode: 'read-write', operationClass: 'write' }]);
    const upd = calls.find((c) => c.text.startsWith('UPDATE "PurchaseItem"'))!;
    expect(upd.params).toEqual([TENANT_ID, 'pi-1', 5, 'short']);
    const ev = calls.find((c) => c.text.startsWith('INSERT INTO "PurchaseEvent"'))!;
    expect(ev.params?.[3]).toBe('short_closed');
    expect(ev.params?.[4]).toBe('Short-closed 5 unit(s) across 1 line(s)');
    expect(ev.params?.[6]).toBe('user-1');
    expect(out.summary.totals.orderedValue).toBe(100);
    for (const c of calls) expect(c.params?.[0]).toBe(TENANT_ID);
  });

  it('flag ON shortClose guards: cancelled/received/over-remaining exact messages', async () => {
    const cancelled = makeService(makePrisma(), makeDatabase((t) =>
      t.startsWith('SELECT pu.id, pu.status')
        ? [{ id: 'po-1', status: 'cancelled' }] : happy(t)).database,
      makeFlags('purchases.short-close'));
    await expect(inTenant(() => cancelled.shortClose('po-1', { items: [] } as never)))
      .rejects.toThrow('Purchase is cancelled');
    const over = makeService(makePrisma(), makeDatabase(happy).database,
      makeFlags('purchases.short-close'));
    await expect(inTenant(() => over.shortClose('po-1', {
      items: [{ purchaseItemId: 'pi-1', qty: 6, reason: 'x' }],
    } as never))).rejects.toThrow(
      'Short-close qty (6) exceeds remaining qty (5) for item pi-1',
    );
    const missing = makeService(makePrisma(), makeDatabase((t) =>
      t.startsWith('SELECT pu.id, pu.status') ? [] : happy(t)).database,
      makeFlags('purchases.short-close'));
    await expect(inTenant(() => missing.shortClose('nope', { items: [] } as never)))
      .rejects.toThrow('Purchase with ID nope not found');
  });

  it('flag ON cancel: closes remainder 5, cancelled status+event; guards exact', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase(happy);
    const svc = makeService(prisma, database, makeFlags('purchases.cancel'));
    const out = (await inTenant(() =>
      svc.cancel('po-1', { reason: ' vendor gone ' } as never, 'user-2'),
    )) as Record<string, any>;
    expect(prisma.purchase.findFirst).not.toHaveBeenCalled();
    const upd = calls.find((c) => c.text.startsWith('UPDATE "PurchaseItem"'))!;
    expect(upd.params).toEqual([TENANT_ID, 'pi-1', 5, 'PO cancelled: vendor gone']);
    const st = calls.find((c) => c.text.startsWith('UPDATE "Purchase" AS pu SET status'))!;
    expect(st.params).toEqual([TENANT_ID, 'po-1', 'cancelled']);
    const ev = calls.find((c) => c.text.startsWith('INSERT INTO "PurchaseEvent"'))!;
    expect(ev.params?.[4]).toBe(
      'Purchase cancelled (5 outstanding unit(s) short-closed): vendor gone',
    );
    expect(JSON.parse(ev.params?.[5] as string)).toEqual({
      closedQty: 5, reason: 'vendor gone',
    });
    expect(out.summary).toBeDefined();

    const noReason = makeService(makePrisma(), makeDatabase(happy).database,
      makeFlags('purchases.cancel'));
    await expect(inTenant(() => noReason.cancel('po-1', { reason: ' ' } as never)))
      .rejects.toThrow('A reason is required to cancel a purchase');
  });

  it('PIN: GRN stays Prisma with short-close/cancel ON (own key OFF)', async () => {
    const prisma = {
      ...makePrisma('cancelled'),
      goodsReceiptNote: { findFirst: jest.fn() },
    };
    const { database, withTenant } = makeDatabase(happy);
    const svc = makeService(prisma, database,
      makeFlags('purchases.short-close,purchases.cancel'));
    await expect(inTenant(() =>
      svc.createGrn('po-1', { warehouseId: 'w', items: [] } as never),
    )).rejects.toThrow('Cannot create GRN for a cancelled purchase');
    expect(withTenant).not.toHaveBeenCalled();
  });
});
