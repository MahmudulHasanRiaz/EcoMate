import { ClosureFlagsService } from '../database/flags';
import { runWithTenant } from '../tenancy/tenant-context';
import {
  buildDamageMapSql,
  RtnFinalizePartialDrizzleRepository,
  selectRtnFinalizePartialDamage,
} from './rtn-finalize-partial-drizzle.repository';

/**
 * Packet30-A dual-path unit tests
 * ('rtn.finalize-partial-damage', flag OFF default):
 * selection fail-to-Prisma, enabled-but-unwired throws,
 * damage-map validation parity, raced dispatch claim =
 * zero mutation. Golden: packet30a-rtn-finalize-partial.golden.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'rtn.finalize-partial-damage': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};
const flags = (env: Record<string, string>) =>
  new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
const ON = {
  DRIZZLE_DATABASE_ENABLED: 'true',
  DRIZZLE_CLOSURES: 'rtn.finalize-partial-damage',
};
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: never) =>
    (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query }),
  );
  return { database: { withTenant }, calls };
}

describe('packet30-A rtn finalize partial/damage selection', () => {
  it('flag OFF (default + master off) selects Prisma (null)', async () => {
    const repo = new RtnFinalizePartialDrizzleRepository(
      makeDatabase(() => []).database as never,
    );
    await inTenant(async () => {
      expect(selectRtnFinalizePartialDamage(flags({}), repo)).toBeNull();
      expect(
        selectRtnFinalizePartialDamage(
          flags({ DRIZZLE_CLOSURES: 'rtn.finalize-partial-damage' }),
          repo,
        ),
      ).toBeNull();
    });
  });

  it('flag ON selects SQL twin; enabled-but-unwired throws', async () => {
    const repo = new RtnFinalizePartialDrizzleRepository(
      makeDatabase(() => []).database as never,
    );
    await inTenant(async () => {
      const selected = selectRtnFinalizePartialDamage(flags(ON), repo);
      expect(selected?.repository).toBe(repo);
      expect(selected?.tenantId).toBe(TENANT_ID);
      expect(() =>
        selectRtnFinalizePartialDamage(flags(ON), undefined),
      ).toThrow(/refusing to silently fall back to Prisma/);
    });
  });
});

describe('packet30-A buildDamageMapSql parity', () => {
  const settlement = [
    { productId: 'p1', variantId: null, quantity: 2 },
    { productId: 'p2', variantId: 'v1', quantity: 1 },
  ];

  it('floors, accumulates per key, skips zero/negative', () => {
    const map = buildDamageMapSql(
      [
        { productId: 'p1', damagedQuantity: 1.9 },
        { productId: 'p1', damagedQuantity: 1 },
        { productId: 'p2', variantId: 'v1', damagedQuantity: 0 },
      ],
      settlement,
    );
    expect([...map.entries()]).toEqual([['p1::', 2]]);
  });

  it('rejects damage above returned quantity (accumulated)', () => {
    expect(() =>
      buildDamageMapSql(
        [
          { productId: 'p1', damagedQuantity: 2 },
          { productId: 'p1', damagedQuantity: 1 },
        ],
        settlement,
      ),
    ).toThrow('Damaged quantity exceeds the returned quantity for product p1.');
  });

  it('rejects unknown line and missing product', () => {
    expect(() =>
      buildDamageMapSql([{ productId: 'pX', damagedQuantity: 1 }], settlement),
    ).toThrow('A damaged line is not part of this return.');
    expect(() =>
      buildDamageMapSql([{ damagedQuantity: 1 }], settlement),
    ).toThrow('Damage line is missing a product.');
  });
});

describe('packet30-A raced claim', () => {
  it('lost dispatch claim reports raced with zero mutation', async () => {
    const { database, calls } = makeDatabase((text) => {
      if (text.includes('UPDATE "Dispatch"')) return [];
      if (text.includes('FROM "Dispatch"')) return [{ status: 'RETURNED' }];
      if (text.includes('FROM "Order"')) return [{ name: 'Delivered' }];
      return [];
    });
    const repo = new RtnFinalizePartialDrizzleRepository(database as never);
    const out = await repo.finalizePartialDamage(TENANT_ID, {
      mode: 'PARTIAL',
      dispatchId: 'd1',
      expectedDispatchStatus: 'PARTIAL',
      orderId: 'ord1',
      orderStatusName: 'Delivered',
      rtnId: 'rtn1',
      consignmentId: 'C1',
      courier: 'steadfast',
      actorEmail: 'a@b.c',
      damageItems: [{ productId: 'p1', damagedQuantity: 1 }],
    });
    expect(out).toEqual({
      raced: true,
      dispatchStatus: 'RETURNED',
      orderStatus: 'Delivered',
    });
    // Claim + two status reads only; no stock/Return writes.
    expect(calls).toHaveLength(3);
    expect(
      calls.some((c) => /INSERT|UPDATE "Order"|UPDATE "Product"/.test(c.text)),
    ).toBe(false);
  });
});
