import { attachSqlFake, installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
/**
 * Truthfulness fixes: overrides external values (human-readable, honest
 * null), issue dedupe + UUID/hash stripping, resolve/ignore note.
 */
import { SyncOpsController } from '../sync-ops.controller';
import { formatDisplayValue } from '../display-value';
import { dedupeIssues, dedupedIssueCountsByStore, sanitizeIssueMessage } from '../issue-message';

const UUID = '123e4567-e89b-12d3-a456-426614174000';
const HASH = 'a'.repeat(64);

describe('formatDisplayValue', () => {
  it('renders scalars, strips HTML, nulls ids/hashes/empty', () => {
    expect(formatDisplayValue('Shirt')).toBe('Shirt');
    expect(formatDisplayValue(500)).toBe('500');
    expect(formatDisplayValue(true)).toBe('Yes');
    expect(formatDisplayValue('<p>Hello <b>world</b></p>')).toBe('Hello world');
    expect(formatDisplayValue(null)).toBeNull();
    expect(formatDisplayValue('')).toBeNull();
    expect(formatDisplayValue(UUID)).toBeNull();
    expect(formatDisplayValue(HASH)).toBeNull();
  });
  it('summarises arrays/objects, never raw JSON', () => {
    expect(formatDisplayValue(['red', 'blue'])).toBe('red; blue');
    expect(formatDisplayValue([])).toBe('Empty list');
    expect(formatDisplayValue([{ sku: 'A-1', price: '500' }, { sku: 'A-2', price: '600' }]))
      .toBe('A-1 · 500; A-2 · 600');
    const dims = formatDisplayValue({ length: '10', width: '5', height: null });
    expect(dims).toBe('Length: 10, Width: 5');
    expect(dims).not.toContain('{');
  });
});

describe('formatDisplayValue JSON strings / embedded ids', () => {
  it('summarises JSON-stringified values instead of rendering raw JSON', () => {
    expect(formatDisplayValue('{"length":"10","width":"5"}')).toBe('Length: 10, Width: 5');
    expect(formatDisplayValue('[{"sku":"A-1","price":"750"}]')).toBe('A-1 · 750');
    expect(formatDisplayValue(JSON.stringify({ material: JSON.stringify({ fibre: 'cotton' }) }))).toBe('Material: Fibre: cotton');
    expect(formatDisplayValue('{not json}')).toBeNull();
  });
  it('strips embedded UUIDs/hashes from text values', () => {
    expect(formatDisplayValue(`Shirt ${UUID}`)).toBe('Shirt');
    expect(formatDisplayValue({ note: `see ${HASH} now` })).toBe('Note: see now');
  });
});

describe('issue message hygiene', () => {
  it('strips UUIDs and hashes from messages', () => {
    expect(sanitizeIssueMessage(`Product ${UUID} failed (${HASH})`)).toBe('Product failed');
    expect(sanitizeIssueMessage(`order:${UUID}: sync failed`)).toBe('sync failed');
    expect(sanitizeIssueMessage(`product:${UUID} failed`)).toBe('failed');
  });
  it('dedupes exact duplicates, summing occurrences, keeping newest', () => {
    const rows = dedupeIssues([
      { id: '1', storeId: 's1', code: 'X', message: `Failed ${UUID}`, productId: 'p1', status: 'OPEN', occurrences: 2, firstSeenAt: new Date(1000), lastSeenAt: new Date(2000) },
      { id: '2', storeId: 's1', code: 'X', message: 'Failed', productId: 'p1', status: 'OPEN', occurrences: 3, firstSeenAt: new Date(500), lastSeenAt: new Date(3000) },
      { id: '3', storeId: 's1', code: 'X', message: 'Failed', productId: 'p2', status: 'OPEN', occurrences: 1, lastSeenAt: new Date(3000) },
    ]);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ id: '2', message: 'Failed', occurrences: 5 });
  });
  it('deduped counts match the deduped list length per store (badge vs aggregate)', () => {
    const rows = [
      { storeId: 's1', code: 'X', message: `Failed ${UUID}`, productId: 'p1', status: 'OPEN' },
      { storeId: 's1', code: 'X', message: 'Failed', productId: 'p1', status: 'OPEN' },
      { storeId: 's1', code: 'X', message: 'Failed', productId: 'p2', status: 'OPEN' },
      { storeId: 's2', code: 'X', message: 'Failed', productId: 'p1', status: 'OPEN' },
    ];
    const counts = dedupedIssueCountsByStore(rows);
    expect(counts.get('s1')).toBe(2);
    expect(counts.get('s2')).toBe(1);
    expect([...counts.values()].reduce((a, b) => a + b, 0)).toBe(dedupeIssues(rows).length);
  });
});

function controller(prisma: any) {
  return new SyncOpsController({} as any, {} as any, {} as any, {} as any, attachSqlFake(prisma) as never);
}

describe('SyncOpsController issues/overrides', () => {
  it('issues endpoint dedupes + strips ids', async () => {
    const prisma: any = {
      storeSyncIssue: { findMany: jest.fn(async () => [
        { id: '1', storeId: 's1', code: 'MISSING_SKU', message: `Missing SKU ${UUID}`, status: 'OPEN', occurrences: 1, lastSeenAt: new Date() },
        { id: '2', storeId: 's1', code: 'MISSING_SKU', message: 'Missing SKU', status: 'OPEN', occurrences: 4, lastSeenAt: new Date() },
      ]) },
      store: { findMany: jest.fn(async () => [{ id: 's1', name: 'Shop', kind: 'WOOCOMMERCE' }]) },
      product: { findMany: jest.fn(async () => []) },
    };
    const rows: any[] = await controller(prisma).issues();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ message: 'Missing SKU', occurrences: 5, storeName: 'Shop' });
  });

  it('resolve/ignore require a non-blank note and close the whole duplicate group', async () => {
    const target = { id: 'i1', storeId: 's1', code: 'X', message: `Failed ${UUID}`, productId: 'p1', status: 'OPEN' };
    const twin = { id: 'i2', storeId: 's1', code: 'X', message: 'Failed', productId: 'p1', status: 'OPEN' };
    const other = { id: 'i3', storeId: 's1', code: 'X', message: 'Failed', productId: 'p2', status: 'OPEN' };
    const updateMany = jest.fn(async () => ({ count: 2 }));
    const prisma: any = { storeSyncIssue: {
      findUnique: jest.fn(async () => target),
      findMany: jest.fn(async () => [target, twin, other]),
      updateMany,
      update: jest.fn(),
    } };
    const c = controller(prisma);
    await expect(c.resolveIssue(UUID, {} as any)).rejects.toThrow('A note is required');
    await expect(c.ignoreIssue(UUID, { note: '   ' })).rejects.toThrow('A note is required');
    expect(updateMany).not.toHaveBeenCalled();
    const row: any = await c.resolveIssue('i1', { note: ' fixed ' });
    expect(row).toMatchObject({ status: 'RESOLVED', resolveNote: 'fixed', message: 'Failed', closedCount: 2 });
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: { in: ['i1', 'i2'] } },
      data: expect.objectContaining({ status: 'RESOLVED', resolveNote: 'fixed' }),
    }));
  });

  it('health grid openIssues is the deduped count, not raw rows', async () => {
    const prisma: any = {
      store: { findMany: jest.fn(async () => [{ id: 's1', kind: 'WOOCOMMERCE', name: 'Shop', status: 'CONNECTED', healthState: 'HEALTHY', lastSyncAt: null, lastHealthCheckAt: null, lastError: null }]) },
      storeHealthCheck: { findMany: jest.fn(async () => []) },
      storeSyncIssue: { findMany: jest.fn(async () => [
        { storeId: 's1', code: 'X', message: `Failed ${UUID}`, productId: 'p1', status: 'OPEN' },
        { storeId: 's1', code: 'X', message: 'Failed', productId: 'p1', status: 'OPEN' },
        { storeId: 's1', code: 'Y', message: 'Other', productId: 'p1', status: 'OPEN' },
      ]) },
      syncRun: { groupBy: jest.fn(async () => []), findMany: jest.fn(async () => []) },
    };
    const rows: any[] = await controller(prisma).healthGrid();
    expect(rows[0].openIssues).toBe(2);
  });

  it('overrides queue returns captured external value; legacy rows honest null', async () => {
    const prisma: any = {
      productStoreFieldState: { findMany: jest.fn(async () => [
        { id: 'f1', storeId: 's1', productId: 'p1', field: 'price', ownership: 'EXTERNAL', baselineHash: HASH, externalHash: HASH, externalValue: '750' },
        { id: 'f2', storeId: 's1', productId: 'p1', field: 'name', ownership: 'CONFLICT', baselineHash: HASH, externalHash: HASH, externalValue: null },
        { id: 'f3', storeId: 's1', productId: 'p1', field: 'variants', ownership: 'EXTERNAL', baselineHash: HASH, externalHash: HASH, externalValue: [{ sku: 'A-1', price: '750' }] },
      ]) },
      store: { findMany: jest.fn(async () => [{ id: 's1', name: 'Shop', kind: 'WOOCOMMERCE' }]) },
      product: { findMany: jest.fn(async () => [
        { id: 'p1', name: 'Shirt', sku: 'A', basePrice: 500, variants: [{ sku: 'A-1', price: 500 }], images: [], seoMeta: null, status: 'active', isActive: true, type: 'variable' },
      ]) },
    };
    const rows: any[] = await controller(prisma).overridesQueue();
    expect(rows[0]).toMatchObject({ ecoMateValue: '500', externalValue: '750' });
    expect(rows[1]).toMatchObject({ ecoMateValue: 'Shirt', externalValue: null });
    expect(rows[2].externalValue).toBe('A-1 · 750');
    expect(JSON.stringify(rows)).not.toContain(HASH);
  });
});
