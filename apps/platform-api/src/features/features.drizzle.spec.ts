import type { PlatformTx } from '../database';
import {
  featureByKey,
  listFeatures,
  planVersionNumbers,
  planVersionsWithFeature,
} from './features.drizzle';

/**
 * Fake-tx spec for features.reads: list filter parity (kind enum
 * cast, escaped ILIKE), Decimal/date mapping, addOn null shape,
 * array-contains detail query. Real-DB proof is the golden harness.
 */

interface CapturedCall {
  text: string;
  params: unknown[];
}

function fakeTx(responses: Array<Array<Record<string, unknown>>>) {
  const calls: CapturedCall[] = [];
  const queue = [...responses];
  const tx = {
    query: async (text: string, params: readonly unknown[] = []) => {
      calls.push({ text, params: [...params] });
      return queue.shift() ?? [];
    },
  };
  return { tx: tx as unknown as PlatformTx, calls };
}

const RAW_FEATURE: Record<string, unknown> = {
  key: 'custom_domain',
  name: 'Custom domain',
  description: null,
  category: 'A: Storefront',
  dependencies: [],
  unit: null,
  isActive: true,
  sortOrder: 3,
  kind: 'ADD_ON',
  scope: null,
  withoutAccess: null,
  addOnId: 'addon-1',
  createdAt: '2026-12-17 10:30:00.000',
  updatedAt: new Date('2026-12-17T11:00:00.000Z'),
  addOn_id: 'addon-1',
  addOn_slug: 'custom-domain',
  addOn_name: 'Custom domain',
  addOn_price: '499.00',
  addOn_currency: 'BDT',
  addOn_isActive: true,
};

describe('features drizzle reads', () => {
  it('listFeatures: filters, escaped ILIKE, Decimal + Date mapping', async () => {
    const { tx, calls } = fakeTx([[RAW_FEATURE]]);
    const rows = await listFeatures(tx, {
      kind: 'ADD_ON',
      category: 'A: Storefront',
      search: ' 50%_x ',
    });
    expect(calls[0].text).toContain('f."isActive" = true');
    expect(calls[0].text).toContain('::"FeatureKind"');
    expect(calls[0].text).toContain("ESCAPE '\\'");
    expect(calls[0].params).toEqual([
      'ADD_ON',
      'A: Storefront',
      '%50\\%\\_x%',
    ]);
    expect(rows[0].createdAt.toISOString()).toBe('2026-12-17T10:30:00.000Z');
    expect(rows[0].addOn?.price.toString()).toBe('499');
    expect(Number(rows[0].addOn?.price)).toBe(499);
  });

  it('listFeatures with no filters binds nothing', async () => {
    const { tx, calls } = fakeTx([[]]);
    await listFeatures(tx, { search: '   ' });
    expect(calls[0].params).toEqual([]);
    expect(calls[0].text).not.toContain('ILIKE');
  });

  it('featureByKey: null addOn shape, null when absent', async () => {
    const raw = {
      ...RAW_FEATURE,
      addOnId: null,
      addOn_id: null,
      addOn_slug: null,
      addOn_name: null,
      addOn_price: null,
      addOn_currency: null,
      addOn_isActive: null,
    };
    const { tx } = fakeTx([[raw], []]);
    const row = await featureByKey(tx, 'custom_domain');
    expect(row?.addOn).toBeNull();
    await expect(featureByKey(tx, 'nope')).resolves.toBeNull();
  });

  it('planVersionsWithFeature: array-contains key or wildcard', async () => {
    const { tx, calls } = fakeTx([
      [
        {
          id: 'v1',
          planId: 'p1',
          version: 2,
          price: '999.00',
          currency: 'BDT',
          plan_id: 'p1',
          plan_name: 'Starter',
          plan_slug: 'starter',
          plan_isActive: true,
        },
      ],
    ]);
    const rows = await planVersionsWithFeature(tx, 'custom_domain');
    expect(calls[0].text).toContain('features @> ARRAY[$1]::text[]');
    expect(calls[0].text).toContain("ARRAY['*']::text[]");
    expect(calls[0].params).toEqual(['custom_domain']);
    expect(rows[0].plan).toEqual({
      id: 'p1',
      name: 'Starter',
      slug: 'starter',
      isActive: true,
    });
    expect(rows[0].price.toString()).toBe('999');
  });

  it('planVersionNumbers: ANY bind, empty short-circuits', async () => {
    const { tx, calls } = fakeTx([[{ planId: 'p1', version: 1 }]]);
    await expect(planVersionNumbers(tx, ['p1', 'p2'])).resolves.toEqual([
      { planId: 'p1', version: 1 },
    ]);
    expect(calls[0].params).toEqual([['p1', 'p2']]);
    await expect(planVersionNumbers(tx, [])).resolves.toEqual([]);
    expect(calls).toHaveLength(1);
  });
});
