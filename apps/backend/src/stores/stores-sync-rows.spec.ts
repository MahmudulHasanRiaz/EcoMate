import { attachSqlFake, installTenantContext } from '../testing/sql-fake';
installTenantContext();
/**
 * Sales Channels final deviations: server-side Products sync-state
 * filter (counts + pagination agree) and Orders Failed/Pending rows
 * (real failed deliveries / pending attempts with reason + retryable).
 */
import { StoresService } from './stores.service';

function makeService(overrides: Record<string, any> = {}) {
  const prisma: any = {
    store: { findUnique: jest.fn(async () => ({ id: 'store-1' })) },
    productStoreAssignment: { findMany: jest.fn(async () => [
      { productId: 'p-synced' }, { productId: 'p-failed' }, { productId: 'p-pending' },
    ]) },
    storeProductMapping: { findMany: jest.fn(async () => [
      { productId: 'p-synced' }, { productId: 'p-failed' },
    ]) },
    syncRunItem: { findMany: jest.fn(async () => [
      { productId: 'p-failed', status: 'FAILED', reason: 'SKU mismatch' },
    ]) },
    product: { findMany: jest.fn(async ({ where }: any) => {
      const all = [
        { id: 'p-synced', name: 'Alpha', sku: 'A-1', status: 'active', isActive: true, basePrice: 10, salePrice: null },
        { id: 'p-failed', name: 'Beta', sku: 'B-1', status: 'active', isActive: true, basePrice: 20, salePrice: null },
        { id: 'p-pending', name: 'Gamma', sku: 'G-1', status: 'active', isActive: true, basePrice: 30, salePrice: null },
      ];
      const ids = new Set(where.id.in);
      const search = where.OR?.[0]?.name?.contains?.toLowerCase();
      return all.filter((p) => ids.has(p.id)
        && (!search || p.name.toLowerCase().includes(search) || p.sku.toLowerCase().includes(search)));
    }) },
    order: { count: jest.fn(async () => 7) },
    storeWebhookFailure: { findMany: jest.fn(async () => [
      { id: 'f-1', topic: 'orders/create', reason: 'INGEST_FAILED', occurrences: 2,
        payload: { externalOrderId: 'ext-1' }, firstSeenAt: new Date(), lastSeenAt: new Date() },
      { id: 'f-2', topic: 'products/update', reason: 'INGEST_FAILED', occurrences: 1,
        payload: {}, firstSeenAt: new Date(), lastSeenAt: new Date() },
      { id: 'f-3', topic: 'orders/updated', reason: 'SIGNATURE_INVALID', occurrences: 1,
        payload: { externalOrderId: 'ext-3' }, firstSeenAt: new Date(), lastSeenAt: new Date() },
      { id: 'f-1b', topic: 'orders/create', reason: 'INGEST_FAILED', occurrences: 3,
        payload: { externalOrderId: 'ext-1' }, firstSeenAt: new Date(), lastSeenAt: new Date() },
      { id: 'f-4', topic: 'orders/create', reason: 'INGEST_FAILED', occurrences: 1,
        payload: { externalOrderId: 'ext-ingested' }, firstSeenAt: new Date(), lastSeenAt: new Date() },
    ]) },
    storeOrderMapping: { findMany: jest.fn(async () => [{ externalOrderId: 'ext-ingested' }]) },
    syncAttempt: {
      count: jest.fn(async () => 1),
      findMany: jest.fn(async () => [
        { id: 'a-1', objectKey: 'store:order:ext-9', attemptNo: 2, errorMessage: 'timeout',
          errorCategory: null, nextRetryAt: new Date(), createdAt: new Date() },
      ]),
    },
    ...overrides,
  };
  return new StoresService({} as any, {} as any, undefined, undefined, undefined, undefined, undefined, undefined, attachSqlFake(prisma) as never);
}

describe('storeProducts (server-side sync-state filter)', () => {
  it('counts cover the whole store universe; chip filter paginates only matching rows', async () => {
    const svc = makeService();
    const all = await svc.storeProducts('store-1', {});
    expect(all.counts).toEqual({ synced: 1, failed: 1, pending: 1 });
    expect(all.meta).toEqual({ page: 1, perPage: 10, total: 3, totalPages: 1 });

    const failed = await svc.storeProducts('store-1', { syncState: 'failed' });
    expect(failed.counts).toEqual({ synced: 1, failed: 1, pending: 1 });
    expect(failed.meta.total).toBe(1);
    expect(failed.data).toHaveLength(1);
    expect(failed.data[0]).toMatchObject({ id: 'p-failed', syncState: 'failed', reason: 'SKU mismatch' });
  });

  it('search narrows counts and total together; page clamps to range', async () => {
    const svc = makeService();
    const res = await svc.storeProducts('store-1', { search: 'alpha', page: '9', perPage: '10' });
    expect(res.counts).toEqual({ synced: 1, failed: 0, pending: 0 });
    expect(res.meta).toEqual({ page: 1, perPage: 10, total: 1, totalPages: 1 });
    expect(res.data[0].id).toBe('p-synced');
  });
});

describe('orderSyncRows (Failed/Pending chips)', () => {
  it('failed rows are OPEN, deduped, not-yet-ingested order deliveries only', async () => {
    const svc = makeService();
    const res = await svc.orderSyncRows('store-1', { state: 'failed' });
    expect(res.meta.total).toBe(2);
    expect(res.data[0]).toMatchObject({ id: 'f-1', externalOrderId: 'ext-1', reason: 'INGEST_FAILED', retryable: true, occurrences: 5 });
    expect(res.data[1]).toMatchObject({ id: 'f-3', reason: 'SIGNATURE_INVALID', retryable: false });
  });

  it('pending rows are PENDING order attempts with reason + retry', async () => {
    const svc = makeService();
    const res = await svc.orderSyncRows('store-1', { state: 'pending' });
    expect(res.meta.total).toBe(1);
    expect(res.data[0]).toMatchObject({ id: 'a-1', kind: 'pending', reason: 'timeout', retryable: true });
  });

  it('syncStates orderCounts.failed matches the failed rows total', async () => {
    const svc = makeService();
    const states = await svc.syncStates('store-1');
    expect(states.orderCounts).toEqual({ synced: 7, failed: 2, pending: 1 });
    expect(states.counts).toEqual({ synced: 1, failed: 1, pending: 1 });
  });
});
