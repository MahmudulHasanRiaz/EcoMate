import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import {
  STORAGE_CONFIG_PRESENCE_KEYS,
  StorageConfigPresenceDrizzleRepository,
  selectStorageConfigPresence,
} from '../storage-config-presence-drizzle.repository';
import { StorageService } from '../storage.service';

/**
 * Packet47-C unit: 'storage.config-presence' selection +
 * SQL shape + service parity. Flag OFF / context-less =
 * Prisma (selector null, getConfig masked exactly as
 * before); enabled-but-unwired throws; presence computed
 * in SQL, secret value never a projection. Real-DB
 * equivalence + isolation + sentinel is the packet47c
 * golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const SENTINEL = 'SENTINEL-47C-SECRET';
const REGISTRY = {
  'storage.config-presence': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  // getConfig() (flag-OFF leg) checks this existing key.
  'storage.external-config': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};

function makeFlags(on: boolean) {
  return new ClosureFlagsService({
    env: (on
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: 'storage.config-presence',
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}

const presenceRow = {
  providerRaw: 'r2',
  r2Endpoint: 'https://example.r2.dev',
  r2AccessKey: 'access-key-id',
  r2Bucket: 'bucket',
  r2PublicUrl: null,
  r2SecretKeySet: true,
};

function makeRepo(rows: unknown[] = [presenceRow]) {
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
          return rows;
        },
      });
    },
  };
  return {
    repo: new StorageConfigPresenceDrizzleRepository(database as never),
    database,
    calls,
    options,
    tenants,
  };
}

describe('packet47-C storage.config-presence selector', () => {
  it('flag OFF = Prisma (null), even in tenant context', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectStorageConfigPresence(makeFlags(false), repo)).toBeNull();
      expect(selectStorageConfigPresence(undefined, repo)).toBeNull();
    });
  });

  it('context-less stays Prisma even with flag ON', () => {
    const { repo } = makeRepo();
    expect(selectStorageConfigPresence(makeFlags(true), repo)).toBeNull();
  });

  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectStorageConfigPresence(makeFlags(true), repo)).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
      expect(() =>
        selectStorageConfigPresence(makeFlags(true), undefined),
      ).toThrow(/storage\.config-presence.*not wired/);
    });
  });
});

describe('packet47-C storage.config-presence SQL shape', () => {
  it('one read-only statement, tenant_id=$1, secret presence-only', async () => {
    const { repo, calls, options, tenants } = makeRepo();
    const row = await repo.configPresence(TENANT);
    expect(row).toEqual({
      providerRaw: 'r2',
      r2Endpoint: 'https://example.r2.dev',
      r2AccessKey: 'access-key-id',
      r2Bucket: 'bucket',
      r2PublicUrl: undefined,
      r2SecretKeySet: true,
    });
    expect(tenants).toEqual([TENANT]);
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls).toHaveLength(1);
    const { sql, params } = calls[0];
    expect(sql).toContain('WHERE tenant_id = $1');
    expect(sql).toContain('key = ANY($2::text[])');
    expect(params).toEqual([TENANT, [...STORAGE_CONFIG_PRESENCE_KEYS]]);
    // Secret key contributes only the bool_or presence term:
    // no max(value) FILTER for it, no bare value projection.
    expect(sql).toContain(
      "bool_or(key = 'storage_r2_secret_key' AND value <> '')",
    );
    expect(sql).not.toContain(
      "max(value) FILTER (WHERE key = 'storage_r2_secret_key')",
    );
    expect(sql).not.toMatch(/SELECT\s+value\b/);
    expect(JSON.stringify(row)).not.toContain(SENTINEL);
  });

  it('empty result maps to all-undefined + secretSet false', async () => {
    const { repo } = makeRepo([{}]);
    await expect(repo.configPresence(TENANT)).resolves.toEqual({
      providerRaw: undefined,
      r2Endpoint: undefined,
      r2AccessKey: undefined,
      r2Bucket: undefined,
      r2PublicUrl: undefined,
      r2SecretKeySet: false,
    });
  });
});

describe('packet47-C StorageService.getConfigPresence parity', () => {
  const prismaRows = [
    { key: 'storage_provider', value: 'r2' },
    { key: 'storage_r2_endpoint', value: 'https://example.r2.dev' },
    { key: 'storage_r2_access_key', value: 'access-key-id' },
    { key: 'storage_r2_secret_key', value: SENTINEL },
    { key: 'storage_r2_bucket', value: 'bucket' },
  ];
  const entitled = { canUse: () => true } as never;
  const unentitled = { canUse: () => false } as never;

  function prismaStub(rows = prismaRows) {
    return {
      systemSetting: {
        findMany: jest.fn(async () => rows),
      },
    } as never;
  }
  const boomPrisma = new Proxy(
    {},
    {
      get: () => {
        throw new Error('Prisma must not be touched on the Drizzle path');
      },
    },
  ) as never;

  it('flag OFF = exact Prisma leg, masked, sentinel absent', async () => {
    const svc = new StorageService(
      prismaStub(),
      entitled,
      undefined,
      makeFlags(false),
    );
    const out = await runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
      svc.getConfigPresence(),
    );
    expect(out).toEqual({
      provider: 'r2',
      r2Endpoint: 'https://example.r2.dev',
      r2AccessKey: 'access-key-id',
      r2SecretKey: undefined,
      r2Bucket: 'bucket',
      r2PublicUrl: undefined,
      r2SecretKeySet: true,
    });
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
  });

  it('flag ON = presence SQL, Prisma untouched, same shape', async () => {
    const { database } = makeRepo();
    const svc = new StorageService(
      boomPrisma,
      entitled,
      database as never,
      makeFlags(true),
    );
    const out = await runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
      svc.getConfigPresence(),
    );
    expect(out).toEqual({
      provider: 'r2',
      r2Endpoint: 'https://example.r2.dev',
      r2AccessKey: 'access-key-id',
      r2SecretKey: undefined,
      r2Bucket: 'bucket',
      r2PublicUrl: undefined,
      r2SecretKeySet: true,
    });
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
  });

  it('unentitled tenant falls back to local, secretSet still true', async () => {
    const { database } = makeRepo();
    const svc = new StorageService(
      boomPrisma,
      unentitled,
      database as never,
      makeFlags(true),
    );
    const out = await runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
      svc.getConfigPresence(),
    );
    expect(out.provider).toBe('local');
    expect(out.r2SecretKeySet).toBe(true);
  });

  it('incomplete S3 config throws the exact getConfig message', async () => {
    const { database } = makeRepo([
      { ...presenceRow, r2SecretKeySet: false },
    ]);
    const svc = new StorageService(
      boomPrisma,
      entitled,
      database as never,
      makeFlags(true),
    );
    await expect(
      runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
        svc.getConfigPresence(),
      ),
    ).rejects.toThrow(
      'S3-compatible storage provider selected but endpoint, credentials, or bucket is missing',
    );
  });

  it('unknown provider fails closed to local (no throw)', async () => {
    const { database } = makeRepo([
      { ...presenceRow, providerRaw: 'gcs', r2SecretKeySet: false },
    ]);
    const svc = new StorageService(
      boomPrisma,
      entitled,
      database as never,
      makeFlags(true),
    );
    const out = await runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
      svc.getConfigPresence(),
    );
    expect(out.provider).toBe('local');
    expect(out.r2SecretKeySet).toBe(false);
  });
});
