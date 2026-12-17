import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ClosureFlagsService } from '../../../database/flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import {
  StoresOrderSyncDrizzleRepository,
  storesOrderIngest,
  storesOrderPush,
  storesOrderReconcile,
} from '../stores-order-sync-drizzle.repository';

/**
 * Packet31-C dual-path unit tests (proposed keys
 * 'stores.order-ingest' requires orders.create /
 * 'stores.order-push' / 'stores.order-reconcile', flag
 * OFF default). Golden embedded-PG proof:
 * packet31c-order-sync.golden.spec.ts (DEC-22).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const KEYS = [
  'stores.order-ingest',
  'stores.order-push',
  'stores.order-reconcile',
  'orders.create',
  'discounts.evaluate',
  'tracking.capture',
];
const REGISTRY = Object.fromEntries(
  KEYS.map((k) => [
    k,
    {
      owner: 'drizzle-migration',
      description: 't',
      expiry: 't',
      ...(k === 'stores.order-ingest' ? { requires: ['orders.create'] } : {}),
      ...(k === 'orders.create'
        ? { requires: ['discounts.evaluate', 'tracking.capture'] }
        : {}),
    },
  ]),
);
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: KEYS.join(','),
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

function makeDatabase(
  handler: (text: string, params: unknown[]) => Record<string, unknown>[],
) {
  const calls: { text: string; params: unknown[] }[] = [];
  const query = jest.fn(async (text: string, params: unknown[] = []) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: never) =>
    (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query }),
  );
  return { database: { withTenant }, calls };
}

describe('packet31c selectors', () => {
  it('null without flags, flag OFF, or tenant context', async () => {
    const repo = new StoresOrderSyncDrizzleRepository(
      makeDatabase(() => []).database as never,
    );
    expect(storesOrderIngest(undefined, repo)).toBeNull();
    await inTenant(async () => {
      expect(storesOrderPush(flags(false), repo)).toBeNull();
      expect(storesOrderReconcile(flags(true), repo)?.tenantId).toBe(TENANT_ID);
      expect(storesOrderIngest(flags(true), repo)?.tenantId).toBe(TENANT_ID);
    });
    // Context-less legs stay Prisma even flag-ON.
    expect(storesOrderIngest(flags(true), repo)).toBeNull();
  });

  it('enabled but unwired throws, never silent fallback', async () => {
    await inTenant(async () => {
      expect(() => storesOrderPush(flags(true), undefined)).toThrow(
        /not wired/,
      );
    });
  });
});

describe('packet31c SQL-first / secrets pins', () => {
  const src = readFileSync(
    join(__dirname, '..', 'stores-order-sync-drizzle.repository.ts'),
    'utf8',
  );

  it('no sql.raw / db.query / new Pool; tenant predicate everywhere', () => {
    expect(src).not.toMatch(/sql\.raw|db\.query|new Pool/);
    const queries = src.match(/tx\.query\(/g) ?? [];
    const predicates = src.match(/tenant_id = \$1/g) ?? [];
    // Packet32-B: SAVEPOINT control queries touch no table and
    // carry no tenant predicate by construction; exempt exactly
    // those, every data query stays predicated.
    const savepoints =
      src.match(
        /tx\.query\(`(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT)/g,
      ) ?? [];
    expect(queries.length).toBeGreaterThanOrEqual(20);
    expect(predicates.length).toBeGreaterThanOrEqual(
      queries.length - 2 - savepoints.length,
    );
  });

  it('never selects credential/token/settings wholesale', () => {
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(code).not.toMatch(/StoreCredential|credential|token/i);
    // settings only via named non-secret subkeys
    expect(src).not.toMatch(/SELECT[^;]*\bsettings\b(?! ->)/s);
    for (const sub of ['baseUrl', 'shop', 'mediaProbeUrl']) {
      expect(src).toContain(`settings -> '${sub}'`);
    }
  });

  it('AS alias on every INSERT (packet10 bug class)', () => {
    const inserts = src.match(/INSERT INTO "[A-Za-z]+"( AS [a-z])?/g) ?? [];
    expect(inserts.length).toBeGreaterThanOrEqual(4);
    for (const ins of inserts) expect(ins).toMatch(/ AS [a-z]$/);
  });
});

describe('packet31c repository legs (mock tx)', () => {
  it('storeGate reconstructs only non-secret settings subkeys', async () => {
    const { database, calls } = makeDatabase(() => [
      {
        tenantId: TENANT_ID,
        id: 's1',
        kind: 'CUSTOM',
        name: 'Shop',
        status: 'CONNECTED',
        baseUrl: 'https://x.example',
        shop: null,
        mediaProbeUrl: null,
      },
    ]);
    const repo = new StoresOrderSyncDrizzleRepository(database as never);
    const gate = await repo.storeGate(TENANT_ID, 's1');
    expect(gate?.settings).toEqual({ baseUrl: 'https://x.example' });
    expect(calls[0].text).not.toMatch(/capabilities|identityFingerprint/);
  });

  it('resolveSku precedence: mapping, then variant, then product', async () => {
    const byCall = [[], [{ id: 'v1', productId: 'p1' }]];
    let i = 0;
    const { database } = makeDatabase(() => byCall[i++] ?? []);
    const repo = new StoresOrderSyncDrizzleRepository(database as never);
    await expect(repo.resolveSku(TENANT_ID, 's1', 'SKU1')).resolves.toEqual({
      productId: 'p1',
      variantId: 'v1',
      resolved: true,
    });
  });

  it('createOrderMapping maps 23505 to P2002 (race net parity)', async () => {
    const { database } = makeDatabase(() => {
      throw Object.assign(new Error('dup'), { code: '23505' });
    });
    const repo = new StoresOrderSyncDrizzleRepository(database as never);
    await expect(
      repo.createOrderMapping(TENANT_ID, {
        storeId: 's1',
        externalOrderId: 'e1',
        orderId: 'o1',
        lastExternalStatus: 'processing',
        externalUpdatedAt: null,
      }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('markPushed missing mapping throws P2025, recorded returns false', async () => {
    const seq: Record<string, unknown>[][] = [[], [{ id: 'm1' }]];
    let i = 0;
    const { database } = makeDatabase(() => seq[i++] ?? []);
    const repo = new StoresOrderSyncDrizzleRepository(database as never);
    await expect(repo.markPushed(TENANT_ID, 'm1', 'on-hold')).resolves.toBe(
      false,
    );
    const missing = new StoresOrderSyncDrizzleRepository(
      makeDatabase(() => []).database as never,
    );
    await expect(
      missing.markPushed(TENANT_ID, 'gone', 'on-hold'),
    ).rejects.toMatchObject({ code: 'P2025' });
  });

  it('applyBridgeExtras binds exact decimal string, never float math', async () => {
    const { database, calls } = makeDatabase(() => [
      { discount: '10.10', total: '89.90' },
    ]);
    const repo = new StoresOrderSyncDrizzleRepository(database as never);
    const out = await repo.applyBridgeExtras(TENANT_ID, 'o1', {
      discountTotal: '10.10',
      proofPatch: { gateway: 'bkash', source: 'external_store' },
    });
    expect(out.appliedDiscount).toBe('10.1');
    expect(calls[0].params).toContain('10.1');
    expect(calls[0].text).toMatch(/LEAST\(\$3::numeric, total\)/);
    expect(calls[0].text).toMatch(/GREATEST\(0::numeric/);
  });

  it('stampSyncRunWindow undefined wideningReason never nulls column', async () => {
    const { database, calls } = makeDatabase(() => [{ metadata: null }]);
    const repo = new StoresOrderSyncDrizzleRepository(database as never);
    await repo.stampSyncRunWindow(TENANT_ID, 'r1', 3, undefined);
    expect(calls[0].text).not.toMatch(/wideningReason/);
    await repo.stampSyncRunWindow(TENANT_ID, 'r1', 3, 'auth failure');
    expect(calls[1].text).toMatch(/"wideningReason" = \$4/);
  });
});
