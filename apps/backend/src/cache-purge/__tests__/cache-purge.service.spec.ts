import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
import { CachePurgeService } from '../cache-purge.service';
import { CacheService } from '../../cache/cache.service';
import { runWithTenant, tenantStorage } from '../../tenancy/tenant-context';

/**
 * Cache-purge service tests (P0 stale-bundle round, 2026-11-12).
 *
 * The button must report what it actually purged per layer and never a
 * silent success: every layer reports purged / not_configured / failed,
 * and a failure in one layer must not stop the other layers (the version
 * bump — the mechanism that wakes stale devices — always runs last).
 *
 * The Cloudflare token is owner-held and NOT in the repo: with no
 * CLOUDFLARE_API_TOKEN / CLOUDFLARE_ZONE_ID configured the Cloudflare
 * layer must report `not_configured` with an owner-side step, never
 * silently skip and never invent a token.
 */

const ORIGINAL_ENV = { ...process.env };
const TENANT_ID = '00000000-0000-4000-8000-000000000001';
installTenantContext(TENANT_ID);

function mockFetchOnce(responses: Array<{ ok: boolean; status: number; body: any }>) {
  const calls: Array<{ url: string; init: any }> = [];
  const queue = [...responses];
  const fetchMock = jest.fn(async (url: string, init?: any) => {
    calls.push({ url, init });
    const next = queue.shift() ?? { ok: true, status: 200, body: {} };
    return {
      ok: next.ok,
      status: next.status,
      json: async () => next.body,
      text: async () => JSON.stringify(next.body),
    };
  });
  (global as any).fetch = fetchMock;
  return { fetchMock, calls };
}

describe('CachePurgeService', () => {
  let service: CachePurgeService;
  let prisma: any;
  let cache: jest.Mocked<Pick<CacheService, 'clearAll'>>;
  let versionCounter = 1000;

  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    delete process.env['CLOUDFLARE_API_TOKEN'];
    delete process.env['CLOUDFLARE_ZONE_ID'];
    delete process.env['REVALIDATION_SECRET'];
    delete process.env['STOREFRONT_URL'];
    delete process.env['STOREFRONT_INTERNAL_URL'];
    delete process.env['CLIENT_DOMAIN'];
    process.env['DEFAULT_TENANT_ID'] = TENANT_ID;
    versionCounter = 1000;

    prisma = {
      systemSetting: {
        findFirst: jest.fn(async ({ where }: any) => {
          if (where.key === 'cache_version')
            return { key: 'cache_version', value: String(versionCounter) };
          return null;
        }),
        upsert: jest.fn(async ({ create }: any) => {
          versionCounter = Number(create.value);
          return { key: 'cache_version', value: create.value };
        }),
      },
    };
    cache = {
      clearAll: jest.fn(async () => ({
        memoryCleared: 12,
        redisDeleted: 34,
        redisSkipped: 5,
        redisAvailable: true,
      })),
    };
    service = new CachePurgeService(attachSqlFake(prisma), cache as any, attachSqlFake(prisma) as never);
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    jest.restoreAllMocks();
    delete (global as any).fetch;
  });

  it('purges every layer when everything is configured', async () => {
    process.env['CLOUDFLARE_API_TOKEN'] = 'cf-token';
    process.env['CLOUDFLARE_ZONE_ID'] = 'zone-1';
    process.env['REVALIDATION_SECRET'] = 'reval-secret';
    process.env['STOREFRONT_URL'] = 'https://shop.example.com';
    const { fetchMock, calls } = mockFetchOnce([
      { ok: true, status: 200, body: { success: true, errors: [] } },
      { ok: true, status: 200, body: { revalidated: true } },
    ]);

    const result = await service.purgeAll();

    expect(result.layers.backendCache.status).toBe('purged');
    expect(result.layers.backendCache.detail).toContain('12');
    expect(result.layers.cloudflare.status).toBe('purged');
    expect(result.layers.storefront.status).toBe('purged');
    expect(result.layers.versionBump.status).toBe('purged');
    expect(Number(result.version)).toBeGreaterThan(1000);
    expect(result.storefrontUrl).toBe('https://shop.example.com');

    // Cloudflare: purge_everything on the tenant zone, Bearer token header.
    expect(calls[0].url).toBe(
      'https://api.cloudflare.com/client/v4/zones/zone-1/purge_cache',
    );
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.headers['Authorization']).toBe('Bearer cf-token');
    expect(JSON.parse(calls[0].init.body)).toEqual({ purge_everything: true });
    // The token must never appear in the reported detail.
    expect(result.layers.cloudflare.detail).not.toContain('cf-token');

    // Storefront: revalidate products + config for THIS tenant.
    expect(calls[1].url).toBe(
      `https://shop.example.com/api/revalidate?tags=products,config&tenantId=${TENANT_ID}`,
    );
    expect(calls[1].init.headers['x-revalidation-secret']).toBe('reval-secret');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('fails the storefront layer in production without a tenant context', async () => {
    process.env['NODE_ENV'] = 'production';
    delete process.env['DEFAULT_TENANT_ID'];
    process.env['REVALIDATION_SECRET'] = 'reval-secret';
    process.env['STOREFRONT_URL'] = 'https://shop.example.com';
    const { fetchMock } = mockFetchOnce([]);

    // installTenantContext wraps every test in a tenant; this case is
    // precisely the context-less production call, so clear it explicitly.
    const result = await tenantStorage.run(undefined as never, () =>
      service.purgeAll(),
    );

    expect(result.layers.storefront.status).toBe('failed');
    expect(result.layers.storefront.detail).toContain('No tenant context');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports Cloudflare as not_configured (never silent) when no token is set', async () => {
    process.env['REVALIDATION_SECRET'] = 'reval-secret';
    process.env['STOREFRONT_URL'] = 'https://shop.example.com';
    mockFetchOnce([{ ok: true, status: 200, body: { revalidated: true } }]);

    const result = await service.purgeAll();

    expect(result.layers.cloudflare.status).toBe('not_configured');
    expect(result.layers.cloudflare.detail).toContain('CLOUDFLARE_API_TOKEN');
    expect(result.layers.cloudflare.detail).toContain('CLOUDFLARE_ZONE_ID');
    // Every other layer still ran.
    expect(result.layers.backendCache.status).toBe('purged');
    expect(result.layers.storefront.status).toBe('purged');
    expect(result.layers.versionBump.status).toBe('purged');
  });

  it('reports a Cloudflare API error as failed and still bumps the version', async () => {
    process.env['CLOUDFLARE_API_TOKEN'] = 'cf-token';
    process.env['CLOUDFLARE_ZONE_ID'] = 'zone-1';
    mockFetchOnce([
      {
        ok: false,
        status: 403,
        body: { success: false, errors: [{ message: 'Invalid API Token' }] },
      },
    ]);

    const result = await service.purgeAll();

    expect(result.layers.cloudflare.status).toBe('failed');
    expect(result.layers.cloudflare.detail).toContain('Invalid API Token');
    expect(result.layers.cloudflare.detail).not.toContain('cf-token');
    expect(result.layers.versionBump.status).toBe('purged');
    expect(result.layers.backendCache.status).toBe('purged');
  });

  it('purges every configured zone id (comma-separated) and reports the count', async () => {
    process.env['CLOUDFLARE_API_TOKEN'] = 'cf-token';
    process.env['CLOUDFLARE_ZONE_ID'] = 'zone-1, zone-2';
    const { fetchMock } = mockFetchOnce([
      { ok: true, status: 200, body: { success: true, errors: [] } },
      { ok: true, status: 200, body: { success: true, errors: [] } },
    ]);

    const result = await service.purgeAll();

    expect(result.layers.cloudflare.status).toBe('purged');
    expect(result.layers.cloudflare.detail).toContain('2 Cloudflare zones');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('attempts every Cloudflare zone even when the first one fails', async () => {
    process.env['CLOUDFLARE_API_TOKEN'] = 'cf-token';
    process.env['CLOUDFLARE_ZONE_ID'] = 'zone-1, zone-2';
    const { fetchMock } = mockFetchOnce([
      {
        ok: false,
        status: 403,
        body: { success: false, errors: [{ message: 'Invalid API Token' }] },
      },
      { ok: true, status: 200, body: { success: true, errors: [] } },
    ]);

    const result = await service.purgeAll();

    // Both zones attempted (no early return), one purged, one failed.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.layers.cloudflare.status).toBe('failed');
    expect(result.layers.cloudflare.detail).toContain('1 of 2 zones');
    expect(result.layers.cloudflare.detail).toContain('1 purged');
    expect(result.layers.cloudflare.detail).toContain('zone-1');
    expect(result.layers.cloudflare.detail).toContain('Invalid API Token');
    // The version still bumps — the Cloudflare failure stops nothing.
    expect(result.layers.versionBump.status).toBe('purged');
  });

  it('reports the storefront layer as not_configured when no revalidation secret is set', async () => {
    process.env['STOREFRONT_URL'] = 'https://shop.example.com';
    const { fetchMock } = mockFetchOnce([]);

    const result = await service.purgeAll();

    expect(result.layers.storefront.status).toBe('not_configured');
    expect(result.layers.storefront.detail).toContain('REVALIDATION_SECRET');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports a storefront fetch failure as failed and keeps going', async () => {
    process.env['REVALIDATION_SECRET'] = 'reval-secret';
    process.env['STOREFRONT_URL'] = 'https://shop.example.com';
    (global as any).fetch = jest.fn(async () => {
      throw new Error('connect ECONNREFUSED');
    });

    // installTenantContext wraps every test in a tenant; this case is
    // precisely the context-less production call, so clear it explicitly.
    const result = await tenantStorage.run(undefined as never, () =>
      service.purgeAll(),
    );

    expect(result.layers.storefront.status).toBe('failed');
    expect(result.layers.versionBump.status).toBe('purged');
  });

  it('reports a backend-cache failure as failed and keeps going', async () => {
    cache.clearAll.mockRejectedValueOnce(new Error('Redis down'));

    const result = await service.purgeAll();

    expect(result.layers.backendCache.status).toBe('failed');
    expect(result.layers.backendCache.detail).toContain('Redis down');
    expect(result.layers.versionBump.status).toBe('purged');
  });

  it('resolves the storefront URL from CLIENT_DOMAIN when STOREFRONT_URL is unset', async () => {
    process.env['CLIENT_DOMAIN'] = 'shop.example.com';
    process.env['REVALIDATION_SECRET'] = 'reval-secret';
    const { calls } = mockFetchOnce([
      { ok: true, status: 200, body: { revalidated: true } },
    ]);

    const result = await service.purgeAll();

    expect(result.storefrontUrl).toBe('https://shop.example.com');
    expect(calls[0].url).toContain('https://shop.example.com/api/revalidate');
  });

  it('prefers the stored storefront_url setting over the env URL', async () => {
    process.env['STOREFRONT_URL'] = 'https://env.example.com';
    process.env['REVALIDATION_SECRET'] = 'reval-secret';
    prisma.systemSetting.findFirst = jest.fn(async ({ where }: any) => {
      if (where.key === 'storefront_url')
        return { key: 'storefront_url', value: 'https://settings.example.com' };
      if (where.key === 'cache_version')
        return { key: 'cache_version', value: String(versionCounter) };
      return null;
    });
    const { calls } = mockFetchOnce([
      { ok: true, status: 200, body: { revalidated: true } },
    ]);

    // Security audit 2026-12-09: the secret-bearing revalidation call
    // only goes to a tenant-setting URL when it is this tenant's
    // canonical host — run inside that tenant context.
    const result = await runWithTenant(
      {
        tenantId: TENANT_ID,
        slug: 'test',
        status: 'active',
        canonicalHost: 'settings.example.com',
      },
      () => service.purgeAll(),
    );

    expect(result.storefrontUrl).toBe('https://settings.example.com');
    expect(calls[0].url).toContain('https://settings.example.com/api/revalidate');
  });

  it('revalidates via STOREFRONT_INTERNAL_URL when set, tenant-scoped', async () => {
    process.env['STOREFRONT_URL'] = 'https://shop.example.com';
    process.env['STOREFRONT_INTERNAL_URL'] = 'http://tenant-storefront:3000/';
    process.env['REVALIDATION_SECRET'] = 'reval-secret';
    const { calls } = mockFetchOnce([
      { ok: true, status: 200, body: { revalidated: true } },
    ]);

    const result = await service.purgeAll();

    expect(result.layers.storefront.status).toBe('purged');
    // Reported URL stays the tenant's public storefront…
    expect(result.storefrontUrl).toBe('https://shop.example.com');
    // …but the fetch goes server-to-server, not via the public edge
    // (where /api/* routes to the backend and 404s this route).
    expect(calls[0].url).toBe(
      `http://tenant-storefront:3000/api/revalidate?tags=products,config&tenantId=${TENANT_ID}`,
    );
    expect(calls[0].init.headers['x-revalidation-secret']).toBe(
      'reval-secret',
    );
  });

  it('bumps the version strictly monotonically even within the same millisecond', async () => {
    const first = await service.purgeAll();
    const second = await service.purgeAll();
    expect(Number(second.version)).toBeGreaterThan(Number(first.version));
  });

  it('reports a version-bump write failure as a failed layer, not a 500', async () => {
    prisma.systemSetting.upsert = jest.fn(async () => {
      throw new Error('DB down');
    });

    const result = await service.purgeAll();

    // purgeAll resolves (no throw) with the bump as one failed layer…
    expect(result.layers.versionBump.status).toBe('failed');
    expect(result.layers.versionBump.detail).toContain('DB down');
    // …and the returned version is the last-known STORED value, not
    // the un-stored next value, so the button remembers truthfully.
    expect(result.version).toBe('1000');
    // Every other layer still ran.
    expect(result.layers.backendCache.status).toBe('purged');
  });

  it('reports a version-bump read failure as a failed layer with an empty version', async () => {
    prisma.systemSetting.findFirst = jest.fn(async ({ where }: any) => {
      if (where.key === 'cache_version')
        throw new Error('DB down');
      return null;
    });

    const result = await service.purgeAll();

    expect(result.layers.versionBump.status).toBe('failed');
    expect(result.layers.versionBump.detail).toContain('DB down');
    expect(result.version).toBe('');
    expect(result.layers.backendCache.status).toBe('purged');
  });

  it('getCacheVersion returns the stored version, and null when never purged', async () => {
    await expect(service.getCacheVersion()).resolves.toEqual({
      version: '1000',
    });
    prisma.systemSetting.findFirst = jest.fn(async () => null);
    await expect(service.getCacheVersion()).resolves.toEqual({ version: null });
  });
});

describe('CachePurgeService storefront-url read failure (live-surface audit 2026-12-09)', () => {
  it('a failed storefront_url settings read does not abort the purge', async () => {
    process.env['DEFAULT_TENANT_ID'] = TENANT_ID;
    process.env['STOREFRONT_URL'] = 'https://shop.example.com';
    delete process.env['CLOUDFLARE_API_TOKEN'];
    delete process.env['CLOUDFLARE_ZONE_ID'];
    delete process.env['REVALIDATION_SECRET'];
    const prisma: any = {
      systemSetting: {
        findFirst: jest.fn(async ({ where }: any) => {
          if (where.key === 'storefront_url') throw new Error('db down');
          return { key: 'cache_version', value: '1000' };
        }),
        upsert: jest.fn(async ({ create }: any) => ({
          key: 'cache_version',
          value: create.value,
        })),
      },
    };
    const cache: any = {
      clearAll: jest.fn(async () => ({
        memoryCleared: 1,
        redisDeleted: 0,
        redisSkipped: 0,
        redisAvailable: true,
      })),
    };
    const service = new CachePurgeService(attachSqlFake(prisma), cache, attachSqlFake(prisma) as never);

    const result = await service.purgeAll();

    expect(result.storefrontUrl).toBe('https://shop.example.com');
    expect(result.layers.backendCache.status).toBe('purged');
    expect(result.layers.versionBump.status).toBe('purged');
    expect(Number(result.version)).toBeGreaterThan(1000);
  });
});
