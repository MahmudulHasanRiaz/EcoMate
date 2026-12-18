import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { FeedService } from '../feed.service';
import {
  FeedUpdateConfigPresenceDrizzleRepository,
  selectFeedUpdateConfigPresence,
} from '../feed-update-config-presence-drizzle.repository';

/**
 * Packet55-C unit: 'feed.update-config-presence'
 * selection + SQL shape + service parity. Flag OFF /
 * context-less = Prisma (selector null, exact pre-packet
 * updateConfig activation findFirst leg); enabled-but-
 * unwired throws on the activation gate only; stored
 * secureToken never a projection, presence boolean in
 * SQL only; gate converts while the Prisma update leg
 * stays unchanged, a denied platform still throws
 * before the update, a missing row still falls through
 * to the update leg (P2025 surface), and non-activation
 * updates never consult the gate. Real-DB equivalence +
 * isolation + sentinel is the packet55c golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const SENTINEL = 'SENTINEL-55C-SECRET';
const REGISTRY = {
  'feed.update-config-presence': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  'feed.writes': { owner: 'drizzle-migration', description: 't', expiry: 't' },
};

function makeFlags(closures: string[]) {
  return new ClosureFlagsService({
    env: (closures.length
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: closures.join(','),
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const ON = () => makeFlags(['feed.update-config-presence']);
const OFF = () => makeFlags([]);

/** Fake withTenant: each query shifts the next queued row set. */
function makeRepo(queue: unknown[][] = []) {
  const calls: { sql: string; params?: unknown[] }[] = [];
  const options: unknown[] = [];
  const tenants: string[] = [];
  const database = {
    withTenant: async (
      tenantId: string,
      fn: (tx: {
        query: (sql: string, params?: unknown[]) => Promise<unknown[]>;
      }) => Promise<unknown>,
      opts?: unknown,
    ) => {
      tenants.push(tenantId);
      options.push(opts);
      return fn({
        query: async (sql: string, params?: unknown[]) => {
          calls.push({ sql, params });
          return queue.length > 0 ? queue.shift()! : [];
        },
      });
    },
  };
  return {
    repo: new FeedUpdateConfigPresenceDrizzleRepository(database as never),
    database,
    calls,
    options,
    tenants,
  };
}

/** Every secureToken mention must be presence-only. */
function expectSecretNeverProjected(sql: string) {
  expect(sql).toContain('AS "hasSecureToken"');
  expect(sql).not.toContain('AS "secureToken"');
  const stripped = sql.replace(
    /\(c\."secureToken" IS NOT NULL AND c\."secureToken" <> ''\)/g,
    '',
  );
  expect(stripped).not.toContain('secureToken');
}

describe('packet55-C update-config-presence selector', () => {
  it('flag OFF = Prisma (null), even in tenant context', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectFeedUpdateConfigPresence(repo, OFF())).toBeNull();
      expect(selectFeedUpdateConfigPresence(repo, undefined)).toBeNull();
    });
  });

  it('context-less stays Prisma even with flag ON', () => {
    const { repo } = makeRepo();
    expect(selectFeedUpdateConfigPresence(repo, ON())).toBeNull();
  });

  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectFeedUpdateConfigPresence(repo, ON())).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
      expect(() => selectFeedUpdateConfigPresence(undefined, ON())).toThrow(
        /update-config-presence.*not wired/,
      );
    });
  });
});

describe('packet55-C update-config-presence SQL shape', () => {
  it('one read-only tx, tenant_id=$1, id/platform+presence only', async () => {
    const { repo, calls, options, tenants } = makeRepo([
      [{ id: 'cfg-1', platform: 'meta', hasSecureToken: true }],
    ]);
    const row = await repo.findConfigExistence(TENANT, 'cfg-1');
    expect(row).toEqual({
      id: 'cfg-1',
      platform: 'meta',
      hasSecureToken: true,
    });
    expect(JSON.stringify(row)).not.toContain(SENTINEL);
    expect(tenants).toEqual([TENANT]);
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('SELECT c.id, c.platform,');
    expect(calls[0].sql).toContain('FROM "ProductFeedConfig" c');
    expect(calls[0].sql).toContain('WHERE c.tenant_id = $1 AND c.id = $2');
    expect(calls[0].params).toEqual([TENANT, 'cfg-1']);
    expectSecretNeverProjected(calls[0].sql);
  });

  it('missing config = null; empty token = presence false', async () => {
    const { repo } = makeRepo([
      [],
      [{ id: 'cfg-2', platform: 'google', hasSecureToken: false }],
    ]);
    await expect(repo.findConfigExistence(TENANT, 'nope')).resolves.toBeNull();
    await expect(repo.findConfigExistence(TENANT, 'cfg-2')).resolves.toEqual({
      id: 'cfg-2',
      platform: 'google',
      hasSecureToken: false,
    });
  });
});

describe('packet55-C service parity', () => {
  function service(
    prisma: unknown,
    database: unknown,
    flags: unknown,
    canUse: (feature: string) => boolean = () => true,
  ) {
    return new FeedService(
      prisma as never,
      { canUse } as never,
      database as never,
      flags as never,
      undefined,
    );
  }
  const inTenant = <T>(fn: () => Promise<T>) =>
    runWithTenant({ tenantId: TENANT, slug: 't' }, fn);
  const gateRow = [{ id: 'cfg-1', platform: 'meta', hasSecureToken: true }];
  // Prisma update leg returns the full row today (pinned reveal);
  // the gate must add no secret exposure beyond that leg.
  const updatedRow = {
    id: 'cfg-1',
    platform: 'meta',
    isActive: true,
    secureToken: SENTINEL,
  };

  it('flag OFF activation = exact Prisma legs', async () => {
    const findFirst = jest.fn(async () => ({
      id: 'cfg-1',
      platform: 'meta',
      secureToken: SENTINEL,
    }));
    const update = jest.fn(async () => updatedRow);
    const { database, calls } = makeRepo();
    const svc = service(
      { productFeedConfig: { findFirst, update } },
      database,
      OFF(),
    );
    const out: any = await inTenant(() =>
      svc.updateConfig('cfg-1', { isActive: true }),
    );
    expect(findFirst).toHaveBeenCalledWith({ where: { id: 'cfg-1' } });
    expect(update).toHaveBeenCalledWith({
      where: { id: 'cfg-1' },
      data: { isActive: true },
    });
    expect(out).toEqual(updatedRow);
    expect(calls).toHaveLength(0);
  });

  it('flag ON activation: gate SQL, Prisma findFirst untouched, update unchanged', async () => {
    const findFirst = jest.fn(async () => {
      throw new Error('Prisma config read must not run on gate path');
    });
    const update = jest.fn(async () => updatedRow);
    const { database, calls } = makeRepo([gateRow]);
    const svc = service(
      { productFeedConfig: { findFirst, update } },
      database,
      ON(),
    );
    const out: any = await inTenant(() =>
      svc.updateConfig('cfg-1', { isActive: true }),
    );
    expect(findFirst).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expectSecretNeverProjected(calls[0].sql);
    expect(update).toHaveBeenCalledWith({
      where: { id: 'cfg-1' },
      data: { isActive: true },
    });
    expect(out).toEqual(updatedRow);
  });

  it('flag ON non-activation: gate never consulted, Prisma update only', async () => {
    const findFirst = jest.fn(async () => {
      throw new Error('no pre-read on non-activation path');
    });
    const update = jest.fn(async () => ({ ...updatedRow, isActive: false }));
    const { database, calls } = makeRepo();
    const svc = service(
      { productFeedConfig: { findFirst, update } },
      database,
      ON(),
    );
    const out: any = await inTenant(() =>
      svc.updateConfig('cfg-1', { isActive: false }),
    );
    expect(findFirst).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
    expect(out.isActive).toBe(false);
  });

  it('flag ON denied platform = Forbidden before any Prisma update', async () => {
    const update = jest.fn(async () => ({}));
    const { database, calls } = makeRepo([
      [{ id: 'cfg-1', platform: 'google', hasSecureToken: true }],
    ]);
    const svc = service(
      {
        productFeedConfig: {
          findFirst: jest.fn(async () => {
            throw new Error('Prisma config read must not run on gate path');
          }),
          update,
        },
      },
      database,
      ON(),
      (feature) => feature === 'feed_meta',
    );
    await expect(
      inTenant(() => svc.updateConfig('cfg-1', { isActive: true })),
    ).rejects.toThrow(/feed_google/);
    expect(calls).toHaveLength(1);
    expect(update).not.toHaveBeenCalled();
  });

  it('flag ON missing config = fall-through to Prisma update (P2025 surface)', async () => {
    const p2025 = Object.assign(new Error('Record to update not found.'), {
      code: 'P2025',
    });
    const update = jest.fn(async () => {
      throw p2025;
    });
    const { database, calls } = makeRepo([[]]);
    const svc = service(
      {
        productFeedConfig: {
          findFirst: jest.fn(async () => {
            throw new Error('Prisma config read must not run on gate path');
          }),
          update,
        },
      },
      database,
      ON(),
    );
    await expect(
      inTenant(() => svc.updateConfig('nope', { isActive: true })),
    ).rejects.toBe(p2025);
    expect(calls).toHaveLength(1);
    expect(update).toHaveBeenCalledWith({
      where: { id: 'nope' },
      data: { isActive: true },
    });
  });
});
