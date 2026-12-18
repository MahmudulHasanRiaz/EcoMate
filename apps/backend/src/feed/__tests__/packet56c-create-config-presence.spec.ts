import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { FeedService } from '../feed.service';
import {
  FeedCreateConfigPresenceDrizzleRepository,
  selectFeedCreateConfigPresence,
} from '../feed-create-config-presence-drizzle.repository';

/**
 * Packet56-C unit: 'feed.create-config-presence'
 * selection + SQL shape + service parity. Flag OFF /
 * context-less = Prisma (selector null, exact pre-packet
 * createConfig duplicate-probe findFirst leg); enabled-
 * but-unwired throws on the probe leg only (after the
 * platform feature assert); stored secureToken never a
 * projection, presence boolean in SQL only; probe
 * converts while token generation + the Prisma create
 * leg stay unchanged, an existing config still throws
 * BadRequest before any create, a denied platform still
 * throws before the probe, and a missing config still
 * falls through to the create leg. Real-DB equivalence +
 * isolation + sentinel is the packet56c golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const SENTINEL = 'SENTINEL-56C-SECRET';
const REGISTRY = {
  'feed.create-config-presence': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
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
const ON = () => makeFlags(['feed.create-config-presence']);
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
    repo: new FeedCreateConfigPresenceDrizzleRepository(database as never),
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

describe('packet56-C create-config-presence selector', () => {
  it('flag OFF = Prisma (null), even in tenant context', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectFeedCreateConfigPresence(repo, OFF())).toBeNull();
      expect(selectFeedCreateConfigPresence(repo, undefined)).toBeNull();
    });
  });

  it('context-less stays Prisma even with flag ON', () => {
    const { repo } = makeRepo();
    expect(selectFeedCreateConfigPresence(repo, ON())).toBeNull();
  });

  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectFeedCreateConfigPresence(repo, ON())).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
      expect(() => selectFeedCreateConfigPresence(undefined, ON())).toThrow(
        /create-config-presence.*not wired/,
      );
    });
  });
});

describe('packet56-C create-config-presence SQL shape', () => {
  it('one read-only tx, tenant_id=$1, id/platform+presence only', async () => {
    const { repo, calls, options, tenants } = makeRepo([
      [{ id: 'cfg-1', platform: 'meta', hasSecureToken: true }],
    ]);
    const row = await repo.findConfigExistenceByPlatform(TENANT, 'meta');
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
    expect(calls[0].sql).toContain(
      'WHERE c.tenant_id = $1 AND c.platform = $2',
    );
    expect(calls[0].params).toEqual([TENANT, 'meta']);
    expectSecretNeverProjected(calls[0].sql);
  });

  it('missing config = null; empty token = presence false', async () => {
    const { repo } = makeRepo([
      [],
      [{ id: 'cfg-2', platform: 'google', hasSecureToken: false }],
    ]);
    await expect(
      repo.findConfigExistenceByPlatform(TENANT, 'tiktok'),
    ).resolves.toBeNull();
    await expect(
      repo.findConfigExistenceByPlatform(TENANT, 'google'),
    ).resolves.toEqual({
      id: 'cfg-2',
      platform: 'google',
      hasSecureToken: false,
    });
  });
});

describe('packet56-C service parity', () => {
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
  const probeRow = [{ id: 'cfg-1', platform: 'meta', hasSecureToken: true }];
  // Prisma create leg returns the full row incl. the NEW
  // generated token today (pinned reveal); the probe must
  // add no exposure of the STORED token beyond that leg.
  const createdRow = {
    id: 'cfg-new',
    platform: 'google',
    isActive: true,
    secureToken: 'f'.repeat(64),
  };

  it('flag OFF create = exact Prisma legs', async () => {
    const findFirst = jest.fn(async () => null);
    const create = jest.fn(async () => createdRow);
    const { database, calls } = makeRepo();
    const svc = service(
      { productFeedConfig: { findFirst, create } },
      database,
      OFF(),
    );
    const out: any = await inTenant(() =>
      svc.createConfig({ platform: 'google' }),
    );
    expect(findFirst).toHaveBeenCalledWith({
      where: { platform: 'google' },
    });
    expect(create).toHaveBeenCalledWith({
      data: {
        tenantId: 'default',
        platform: 'google',
        secureToken: expect.stringMatching(/^[a-f0-9]{64}$/),
        excludeOutOfStock: false,
        minPriceFilter: undefined,
        googleProductCategory: undefined,
      },
    });
    expect(out).toEqual(createdRow);
    expect(calls).toHaveLength(0);
  });

  it('flag ON missing config: probe SQL, Prisma findFirst untouched, create unchanged', async () => {
    const findFirst = jest.fn(async () => {
      throw new Error('Prisma config read must not run on probe path');
    });
    const create = jest.fn(async () => createdRow);
    const { database, calls } = makeRepo([[]]);
    const svc = service(
      { productFeedConfig: { findFirst, create } },
      database,
      ON(),
    );
    const out: any = await inTenant(() =>
      svc.createConfig({ platform: 'google' }),
    );
    expect(findFirst).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(calls[0].params).toEqual([TENANT, 'google']);
    expectSecretNeverProjected(calls[0].sql);
    expect(create).toHaveBeenCalledWith({
      data: {
        tenantId: 'default',
        platform: 'google',
        secureToken: expect.stringMatching(/^[a-f0-9]{64}$/),
        excludeOutOfStock: false,
        minPriceFilter: undefined,
        googleProductCategory: undefined,
      },
    });
    expect(out).toEqual(createdRow);
  });

  it('flag ON existing config = BadRequest before any Prisma create', async () => {
    const create = jest.fn(async () => createdRow);
    const { database, calls } = makeRepo([probeRow]);
    const svc = service(
      {
        productFeedConfig: {
          findFirst: jest.fn(async () => {
            throw new Error('Prisma config read must not run on probe path');
          }),
          create,
        },
      },
      database,
      ON(),
    );
    await expect(
      inTenant(() => svc.createConfig({ platform: 'meta' })),
    ).rejects.toThrow('Feed config for meta already exists');
    expect(calls).toHaveLength(1);
    expect(create).not.toHaveBeenCalled();
  });

  it('flag OFF existing config = same BadRequest, probe never consulted', async () => {
    const findFirst = jest.fn(async () => ({
      id: 'cfg-1',
      platform: 'meta',
      secureToken: SENTINEL,
    }));
    const create = jest.fn(async () => createdRow);
    const { database, calls } = makeRepo();
    const svc = service(
      { productFeedConfig: { findFirst, create } },
      database,
      OFF(),
    );
    await expect(
      inTenant(() => svc.createConfig({ platform: 'meta' })),
    ).rejects.toThrow('Feed config for meta already exists');
    expect(findFirst).toHaveBeenCalledWith({ where: { platform: 'meta' } });
    expect(calls).toHaveLength(0);
    expect(create).not.toHaveBeenCalled();
  });

  it('flag ON denied platform = Forbidden before probe or create', async () => {
    const create = jest.fn(async () => createdRow);
    const { database, calls } = makeRepo([probeRow]);
    const svc = service(
      {
        productFeedConfig: {
          findFirst: jest.fn(async () => {
            throw new Error('no probe on denied platform');
          }),
          create,
        },
      },
      database,
      ON(),
      (feature) => feature === 'feed_meta',
    );
    await expect(
      inTenant(() => svc.createConfig({ platform: 'google' })),
    ).rejects.toThrow(/feed_google/);
    expect(calls).toHaveLength(0);
    expect(create).not.toHaveBeenCalled();
  });
});
