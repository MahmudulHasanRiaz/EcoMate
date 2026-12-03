/**
 * Truthfulness fixes: overrides external values (human-readable, honest
 * null), issue dedupe + UUID/hash stripping, resolve/ignore note.
 */
import { SyncOpsController } from '../sync-ops.controller';
import { formatDisplayValue } from '../display-value';
import { dedupeIssues, sanitizeIssueMessage } from '../issue-message';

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
    expect(dims).toBe('length: 10, width: 5');
    expect(dims).not.toContain('{');
  });
});

describe('issue message hygiene', () => {
  it('strips UUIDs and hashes from messages', () => {
    expect(sanitizeIssueMessage(`Product ${UUID} failed (${HASH})`)).toBe('Product failed');
    expect(sanitizeIssueMessage(`order:${UUID}: sync failed`)).toBe('order: sync failed');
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
});

function controller(prisma: any) {
  return new SyncOpsController(prisma, {} as any, {} as any, {} as any, {} as any);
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

  it('resolve/ignore require a non-blank note', async () => {
    const update = jest.fn(async ({ data }: any) => ({ id: 'i1', message: `x ${UUID}`, ...data }));
    const prisma: any = { storeSyncIssue: { update } };
    const c = controller(prisma);
    await expect(c.resolveIssue(UUID, {} as any)).rejects.toThrow('A note is required');
    await expect(c.ignoreIssue(UUID, { note: '   ' })).rejects.toThrow('A note is required');
    expect(update).not.toHaveBeenCalled();
    const row: any = await c.resolveIssue(UUID, { note: ' fixed ' });
    expect(row).toMatchObject({ status: 'RESOLVED', resolveNote: 'fixed', message: 'x' });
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
