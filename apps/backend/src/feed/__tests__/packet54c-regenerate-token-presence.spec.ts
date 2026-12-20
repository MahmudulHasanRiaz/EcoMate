import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { FeedService } from '../feed.service';
import {
  FeedRegenerateTokenPresenceDrizzleRepository,
  selectFeedRegenerateTokenPresence,
} from '../feed-regenerate-token-presence-drizzle.repository';

/**
 * Packet54-C unit: 'feed.regenerate-token-presence'
 * selection + SQL shape + service parity. Flag OFF /
 * context-less = Prisma (selector null, exact pre-packet
 * regenerateToken findFirst leg); enabled-but-unwired
 * throws on the gate; stored secureToken never a
 * projection, presence boolean in SQL only; gate
 * converts while token generation + Prisma update stay
 * write-only, a denied platform still throws before the
 * update, and a missing row still falls through to the
 * update leg (P2025 surface). Real-DB equivalence +
 * isolation + sentinel is the packet54c golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const SENTINEL = 'SENTINEL-54C-SECRET';
const REGISTRY = {
  'feed.regenerate-token-presence': {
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
const ON = () => makeFlags(['feed.regenerate-token-presence']);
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
    repo: new FeedRegenerateTokenPresenceDrizzleRepository(database as never),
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

describe('packet54-C regenerate-token-presence selector', () => {
  it('flag OFF = Prisma (null), even in tenant context', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectFeedRegenerateTokenPresence(repo, OFF())).toBeNull();
      expect(selectFeedRegenerateTokenPresence(repo, undefined)).toBeNull();
    });
  });

  it('context-less stays Prisma even with flag ON', () => {
    const { repo } = makeRepo();
    expect(selectFeedRegenerateTokenPresence(repo, ON())).toBeNull();
  });

  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectFeedRegenerateTokenPresence(repo, ON())).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
      expect(() => selectFeedRegenerateTokenPresence(undefined, ON())).toThrow(
        /regenerate-token-presence.*not wired/,
      );
    });
  });
});

describe('packet54-C regenerate-token-presence SQL shape', () => {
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

describe('packet54-C service parity', () => {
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

  it('flag OFF regenerate = exact Prisma legs, stored sentinel absent', async () => {
    const findFirst = jest.fn(async () => ({
      id: 'cfg-1',
      platform: 'meta',
      secureToken: SENTINEL,
    }));
    const update = jest.fn(async ({ data }: any) => ({
      id: 'cfg-1',
      platform: 'meta',
      secureToken: data.secureToken,
    }));
    const { database, calls } = makeRepo();
    const svc = service(
      { productFeedConfig: { findFirst, update } },
      database,
      OFF(),
    );
    const out: any = await inTenant(() => svc.regenerateToken('cfg-1'));
    expect(findFirst).toHaveBeenCalledWith({ where: { id: 'cfg-1' } });
    expect(update).toHaveBeenCalledWith({
      where: { id: 'cfg-1' },
      data: { secureToken: expect.stringMatching(/^[a-f0-9]{64}$/) },
    });
    expect(out.secureToken).toMatch(/^[a-f0-9]{64}$/);
    expect(calls).toHaveLength(0);
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
  });

  it('flag ON regenerate: gate SQL, Prisma findFirst untouched, update unchanged', async () => {
    const findFirst = jest.fn(async () => {
      throw new Error('Prisma config read must not run on gate path');
    });
    const update = jest.fn(async ({ data }: any) => ({
      id: 'cfg-1',
      platform: 'meta',
      secureToken: data.secureToken,
    }));
    const { database, calls } = makeRepo([gateRow]);
    const svc = service(
      { productFeedConfig: { findFirst, update } },
      database,
      ON(),
    );
    const out: any = await inTenant(() => svc.regenerateToken('cfg-1'));
    expect(findFirst).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expectSecretNeverProjected(calls[0].sql);
    expect(update).toHaveBeenCalledWith({
      where: { id: 'cfg-1' },
      data: { secureToken: expect.stringMatching(/^[a-f0-9]{64}$/) },
    });
    expect(out.secureToken).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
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
    await expect(inTenant(() => svc.regenerateToken('cfg-1'))).rejects.toThrow(
      /feed_google/,
    );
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
    await expect(inTenant(() => svc.regenerateToken('nope'))).rejects.toBe(
      p2025,
    );
    expect(calls).toHaveLength(1);
    expect(update).toHaveBeenCalledWith({
      where: { id: 'nope' },
      data: { secureToken: expect.stringMatching(/^[a-f0-9]{64}$/) },
    });
  });
});
