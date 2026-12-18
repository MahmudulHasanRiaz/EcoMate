import { ForbiddenException, Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../../prisma/prisma.service';
import { SalesChannelModule } from '../sales-channel.module';
import { DATABASE_SERVICE } from '../../database/database.module';
import { CLOSURE_FLAGS, ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { SourcePlatformsService } from '../source-platforms.service';
import { SalesChannelService } from '../sales-channel.service';
import {
  mapSourcePlatformView,
  toCapabilities,
} from '../sales-channel-drizzle.repository';

/**
 * Dual-path read tests (packet6, tags pattern). Selection goes
 * through the closure-flag system only ('sales-channel.reads');
 * these tests build a real ClosureFlagsService from env objects so
 * the matrix below is the production selection logic, not a stub
 * of it.
 *
 * 'sales-channel.reads' is NOT in the shipped registry yet — its
 * registry entry and env pass-throughs land in the integration
 * packet, which this batch must not touch. Every test therefore
 * passes an injected registry containing the key (enabled and
 * default-off alike); there is deliberately no
 * real-shipped-registry test, because until registration the flag
 * service treats the key as unknown (fail-to-Prisma in production,
 * throw in dev/test) and such a test would have to be deleted at
 * integration. Fakes only for Prisma/DatabaseService: these prove
 * flag selection, SQL/parameter shape and row mapping logic — they
 * are NOT golden/equivalence proof against a real DB (DEC-22),
 * which must pass on staging before the flag is turned on anywhere.
 *
 * Schema facts under test (verified in prisma/schema.prisma +
 * migrations 0001/0002): "SourcePlatform" is GLOBAL (no tenantId,
 * slug PK, no RLS) so its queries carry NO tenant_id predicate;
 * "SystemSetting" is tenant-scoped ((tenant_id, key) PK, RLS
 * FORCE) so the storefront_url query carries tenant_id = $1.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

/** Raw tx.query view row: capabilities is TEXT[] on the wire. */
const rawViewRow = {
  slug: 'facebook',
  displayName: 'Facebook',
  enabled: true,
  capabilities: ['MARKETING_SOURCE', 'MESSAGING', 'SOCIAL', 'AD_PLATFORM'],
};

/** Exact SourcePlatformView shape, key order included. */
const expectedView = {
  slug: 'facebook',
  displayName: 'Facebook',
  enabled: true,
  capabilities: ['MARKETING_SOURCE', 'MESSAGING', 'SOCIAL', 'AD_PLATFORM'],
};

function makePrisma() {
  return {
    sourcePlatform: {
      createMany: jest.fn().mockResolvedValue({ count: 0 }),
      findMany: jest.fn().mockResolvedValue([
        {
          ...rawViewRow,
          capabilities: [...rawViewRow.capabilities],
          sortOrder: 10,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ]),
      findFirst: jest
        .fn()
        .mockResolvedValue({ capabilities: ['MESSAGING'], enabled: true }),
    },
    systemSetting: {
      findFirst: jest
        .fn()
        .mockResolvedValue({ value: 'https://prisma.example.com/shop' }),
    },
  };
}

/** Fake DatabaseService: records withTenant args, serves canned rows. */
function makeDatabase(rows: Record<string, unknown>[] = [rawViewRow]) {
  const query = jest.fn(async (_text: string, _params?: unknown[]) => rows);
  const withTenant = jest.fn(
    async (
      _tenantId: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _options?: unknown,
    ) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}

/** Injected registry containing the key (not yet in the shipped one). */
const REGISTERED = {
  'sales-channel.reads': {
    owner: 'drizzle-migration',
    description:
      'Sales-channel registry + storefront_url reads served by Drizzle instead of Prisma.',
    expiry: 'Remove with the sales-channel Prisma read path at L3.',
  },
  'sales-channel.writes': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};

function makeFlags(env: Record<string, string>): ClosureFlagsService {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
}

/** Master on + closure enabled via the DRIZZLE_CLOSURES list. */
function listEnabledFlags(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'sales-channel.reads',
  });
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

function makeSourcePlatforms(
  prisma: ReturnType<typeof makePrisma>,
  database?: unknown,
  flags?: ClosureFlagsService,
): SourcePlatformsService {
  return new SourcePlatformsService(prisma as never, database as never, flags);
}

function makeSalesChannel(
  prisma: ReturnType<typeof makePrisma>,
  sourcePlatforms: SourcePlatformsService,
  database?: unknown,
  flags?: ClosureFlagsService,
): SalesChannelService {
  return new SalesChannelService(
    prisma as never,
    sourcePlatforms,
    database as never,
    flags,
  );
}

describe('mapSourcePlatformView / toCapabilities', () => {
  it('returns the view shape: key order, capabilities verbatim copy', () => {
    const mapped = mapSourcePlatformView({ ...rawViewRow });
    expect(Object.keys(mapped)).toEqual([
      'slug',
      'displayName',
      'enabled',
      'capabilities',
    ]);
    expect(mapped).toEqual(expectedView);
    expect(mapped.capabilities).not.toBe(rawViewRow.capabilities);
  });

  it('NULL capabilities maps to [] (fail-closed, Prisma non-null list)', () => {
    expect(toCapabilities(null)).toEqual([]);
    expect(toCapabilities(undefined)).toEqual([]);
    expect(
      mapSourcePlatformView({ ...rawViewRow, capabilities: null }),
    ).toEqual({ ...expectedView, capabilities: [] });
  });

  it('refuses a non-array wire value instead of coercing it', () => {
    expect(() => toCapabilities('{MESSAGING}')).toThrow(/refusing to coerce/);
  });
});

describe('sales-channel closure-flag read selection', () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    delete process.env.APP_URL;
    delete process.env.STOREFRONT_URL;
  });

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it('default off: all five reads stay on Prisma with exact args, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const flags = makeFlags({});
    const platforms = makeSourcePlatforms(prisma, database, flags);
    const salesChannel = makeSalesChannel(prisma, platforms, database, flags);

    await expect(platforms.listAll()).resolves.toEqual([expectedView]);
    expect(prisma.sourcePlatform.createMany).toHaveBeenCalledTimes(1);
    expect(prisma.sourcePlatform.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ skipDuplicates: true }),
    );
    expect(prisma.sourcePlatform.findMany).toHaveBeenLastCalledWith({
      where: { enabled: true },
      orderBy: [{ sortOrder: 'asc' }, { displayName: 'asc' }],
    });

    await expect(platforms.listByCapability('MESSAGING')).resolves.toEqual([
      expectedView,
    ]);
    expect(prisma.sourcePlatform.createMany).toHaveBeenCalledTimes(2);
    expect(prisma.sourcePlatform.findMany).toHaveBeenLastCalledWith({
      where: { enabled: true, capabilities: { has: 'MESSAGING' } },
      orderBy: [{ sortOrder: 'asc' }, { displayName: 'asc' }],
    });

    prisma.sourcePlatform.findMany.mockResolvedValue([
      { slug: 'facebook', enabled: true },
      { slug: 'disabled_one', enabled: false },
    ]);
    await expect(platforms.slugSet()).resolves.toEqual(new Set(['facebook']));
    expect(prisma.sourcePlatform.findMany).toHaveBeenLastCalledWith({
      select: { slug: true, enabled: true },
    });
    // slugSet never seeds, on either path.
    expect(prisma.sourcePlatform.createMany).toHaveBeenCalledTimes(2);

    await expect(platforms.capabilitiesFor('facebook')).resolves.toEqual([
      'MESSAGING',
    ]);
    expect(prisma.sourcePlatform.findFirst).toHaveBeenCalledWith({
      where: { slug: 'facebook' },
      select: { capabilities: true, enabled: true },
    });

    await expect(salesChannel.resolveWebsiteEntity()).resolves.toBe(
      'prisma.example.com',
    );
    expect(prisma.systemSetting.findFirst).toHaveBeenCalledWith({
      where: { key: 'storefront_url' },
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags unwired: Prisma path (fail-to-Prisma), database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const platforms = makeSourcePlatforms(prisma, database);
    const salesChannel = makeSalesChannel(prisma, platforms, database);
    await expect(platforms.slugSet()).resolves.toEqual(new Set(['facebook']));
    await expect(salesChannel.resolveWebsiteEntity()).resolves.toBe(
      'prisma.example.com',
    );
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags and DatabaseService unwired: Prisma path still works', async () => {
    const prisma = makePrisma();
    const platforms = makeSourcePlatforms(prisma);
    const salesChannel = makeSalesChannel(prisma, platforms);
    await expect(platforms.listAll()).resolves.toEqual([expectedView]);
    await expect(salesChannel.resolveWebsiteEntity()).resolves.toBe(
      'prisma.example.com',
    );
  });

  it('master off: list entry alone never enables Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const flags = makeFlags({ DRIZZLE_CLOSURES: 'sales-channel.reads' });
    const platforms = makeSourcePlatforms(prisma, database, flags);
    const salesChannel = makeSalesChannel(prisma, platforms, database, flags);
    await inTenant(() => platforms.listAll());
    await expect(
      inTenant(() => salesChannel.resolveWebsiteEntity()),
    ).resolves.toBe('prisma.example.com');
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('master off: per-closure override alone never enables Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const flags = makeFlags({
      DRIZZLE_CLOSURE_SALES_CHANNEL_READS: 'true',
    });
    const platforms = makeSourcePlatforms(prisma, database, flags);
    await inTenant(() => platforms.slugSet());
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('list enable: listAll seeds via Prisma createMany, reads global table with no tenant predicate', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([rawViewRow]);
    const platforms = makeSourcePlatforms(prisma, database, listEnabledFlags());

    const result = await inTenant(() => platforms.listAll());

    // ensureDefaults write stays Prisma even when the read flips.
    expect(prisma.sourcePlatform.createMany).toHaveBeenCalledTimes(1);
    expect(prisma.sourcePlatform.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ skipDuplicates: true }),
    );
    expect(prisma.sourcePlatform.findMany).not.toHaveBeenCalled();

    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain(
      'SELECT slug, "displayName", enabled, capabilities FROM "SourcePlatform"',
    );
    expect(sql).toContain('WHERE enabled = $1');
    expect(sql).toContain(
      'ORDER BY "sortOrder" ASC, "displayName" ASC, slug ASC',
    );
    // Global table: no invented tenant filter.
    expect(sql).not.toContain('tenant_id');
    expect(params).toEqual([true]);

    expect(result).toEqual([expectedView]);
    expect(Object.keys(result[0])).toEqual([
      'slug',
      'displayName',
      'enabled',
      'capabilities',
    ]);
  });

  it('list enable: listByCapability uses GIN array containment as bound params', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([rawViewRow]);
    const platforms = makeSourcePlatforms(prisma, database, listEnabledFlags());

    const result = await inTenant(() =>
      platforms.listByCapability('MESSAGING'),
    );

    expect(prisma.sourcePlatform.createMany).toHaveBeenCalledTimes(1);
    expect(prisma.sourcePlatform.findMany).not.toHaveBeenCalled();
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "SourcePlatform"');
    expect(sql).toContain(
      'WHERE enabled = $1 AND capabilities @> ARRAY[$2]::text[]',
    );
    expect(sql).toContain(
      'ORDER BY "sortOrder" ASC, "displayName" ASC, slug ASC',
    );
    expect(sql).not.toContain('tenant_id');
    expect(params).toEqual([true, 'MESSAGING']);
    expect(result).toEqual([expectedView]);
  });

  it('list enable: slugSet mirrors select+filter, never seeds', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([
      { slug: 'facebook', enabled: true },
      { slug: 'disabled_one', enabled: false },
      { slug: 'google', enabled: true },
    ]);
    const platforms = makeSourcePlatforms(prisma, database, listEnabledFlags());

    const result = await inTenant(() => platforms.slugSet());

    const [sql, params] = query.mock.calls[0];
    expect(sql).toBe('SELECT slug, enabled FROM "SourcePlatform"');
    expect(sql).not.toContain('tenant_id');
    expect(params).toEqual([]);
    expect(result).toEqual(new Set(['facebook', 'google']));
    expect(prisma.sourcePlatform.createMany).not.toHaveBeenCalled();
    expect(prisma.sourcePlatform.findMany).not.toHaveBeenCalled();
  });

  it('list enable: capabilitiesFor returns caps verbatim; disabled and unknown both null', async () => {
    const prisma = makePrisma();
    const enabled = makeDatabase([
      { capabilities: ['MESSAGING', 'SOCIAL'], enabled: true },
    ]);
    const platforms = makeSourcePlatforms(
      prisma,
      enabled.database,
      listEnabledFlags(),
    );
    await expect(
      inTenant(() => platforms.capabilitiesFor('facebook')),
    ).resolves.toEqual(['MESSAGING', 'SOCIAL']);
    const [sql, params] = enabled.query.mock.calls[0];
    expect(sql).toContain(
      'SELECT capabilities, enabled FROM "SourcePlatform" WHERE slug = $1 LIMIT 1',
    );
    expect(sql).not.toContain('tenant_id');
    expect(params).toEqual(['facebook']);
    expect(prisma.sourcePlatform.createMany).not.toHaveBeenCalled();
    expect(prisma.sourcePlatform.findFirst).not.toHaveBeenCalled();

    const disabled = makeDatabase([
      { capabilities: ['MESSAGING'], enabled: false },
    ]);
    await expect(
      inTenant(() =>
        makeSourcePlatforms(
          prisma,
          disabled.database,
          listEnabledFlags(),
        ).capabilitiesFor('facebook'),
      ),
    ).resolves.toBeNull();

    const missing = makeDatabase([]);
    await expect(
      inTenant(() =>
        makeSourcePlatforms(
          prisma,
          missing.database,
          listEnabledFlags(),
        ).capabilitiesFor('nope'),
      ),
    ).resolves.toBeNull();
  });

  it('list enable: resolveWebsiteEntity reads tenant-scoped SystemSetting, hostname shared parse', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([
      { value: 'https://shop.example.com/some/path?x=1' },
    ]);
    const flags = listEnabledFlags();
    const platforms = makeSourcePlatforms(prisma, database, flags);
    const salesChannel = makeSalesChannel(prisma, platforms, database, flags);

    await expect(
      inTenant(() => salesChannel.resolveWebsiteEntity()),
    ).resolves.toBe('shop.example.com');

    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('SELECT value FROM "SystemSetting"');
    expect(sql).toContain('WHERE tenant_id = $1 AND key = $2 LIMIT 1');
    expect(params).toEqual([TENANT_ID, 'storefront_url']);
    expect(prisma.systemSetting.findFirst).not.toHaveBeenCalled();
  });

  it('list enable: missing setting row keeps the env fallback; no env means null', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase([]);
    const flags = listEnabledFlags();
    const platforms = makeSourcePlatforms(prisma, database, flags);
    const salesChannel = makeSalesChannel(prisma, platforms, database, flags);

    process.env.APP_URL = 'fallback.example.com';
    await expect(
      inTenant(() => salesChannel.resolveWebsiteEntity()),
    ).resolves.toBe('fallback.example.com');

    delete process.env.APP_URL;
    await expect(
      inTenant(() => salesChannel.resolveWebsiteEntity()),
    ).resolves.toBeNull();
    expect(prisma.systemSetting.findFirst).not.toHaveBeenCalled();
  });

  it('list enable: resolve() flips registry + website reads together under one closure', async () => {
    const prisma = makePrisma();
    const query = jest.fn(async (text: string, _params?: unknown[]) => {
      if (text.includes('"SystemSetting"')) {
        return [{ value: 'https://shop.example.com' }];
      }
      if (text.includes('SELECT slug, enabled')) {
        return [{ slug: 'facebook', enabled: true }];
      }
      return [rawViewRow];
    });
    const database = {
      withTenant: jest.fn(
        async (
          _tenantId: string,
          fn: (tx: { query: typeof query }) => Promise<unknown>,
        ) => fn({ query }),
      ),
    };
    const flags = listEnabledFlags();
    const platforms = makeSourcePlatforms(prisma, database, flags);
    const salesChannel = makeSalesChannel(prisma, platforms, database, flags);

    const result = await inTenant(() =>
      salesChannel.resolve({ channel: 'WEBSITE', sourceSlug: 'facebook' }),
    );

    expect(result.channelEntity).toBe('shop.example.com');
    expect(result.sourceSlug).toBe('facebook');
    expect(result.warnings).toEqual([]);
    // Seed write still Prisma; no Prisma read anywhere in resolve().
    expect(prisma.sourcePlatform.createMany).toHaveBeenCalledTimes(1);
    expect(prisma.sourcePlatform.findMany).not.toHaveBeenCalled();
    expect(prisma.systemSetting.findFirst).not.toHaveBeenCalled();
  });

  it('override true (no list entry): slugSet reads via Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([
      { slug: 'facebook', enabled: true },
    ]);
    const platforms = makeSourcePlatforms(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURE_SALES_CHANNEL_READS: 'true',
      }),
    );
    await expect(inTenant(() => platforms.slugSet())).resolves.toEqual(
      new Set(['facebook']),
    );
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(prisma.sourcePlatform.findMany).not.toHaveBeenCalled();
  });

  it('override false beats list entry: Prisma path (rollback lever)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const platforms = makeSourcePlatforms(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'sales-channel.reads',
        DRIZZLE_CLOSURE_SALES_CHANNEL_READS: 'false',
      }),
    );
    await inTenant(() => platforms.slugSet());
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.sourcePlatform.findMany).toHaveBeenCalledTimes(1);
  });

  it('cohort match: listed tenant reads via Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([
      { slug: 'facebook', enabled: true },
    ]);
    const platforms = makeSourcePlatforms(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'sales-channel.reads',
        DRIZZLE_CLOSURE_SALES_CHANNEL_READS_TENANTS: `${OTHER_TENANT_ID},${TENANT_ID}`,
      }),
    );
    await expect(inTenant(() => platforms.slugSet())).resolves.toEqual(
      new Set(['facebook']),
    );
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(prisma.sourcePlatform.findMany).not.toHaveBeenCalled();
  });

  it('cohort mismatch: unlisted tenant stays on Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const platforms = makeSourcePlatforms(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'sales-channel.reads',
        DRIZZLE_CLOSURE_SALES_CHANNEL_READS_TENANTS: OTHER_TENANT_ID,
      }),
    );
    await inTenant(() => platforms.slugSet());
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.sourcePlatform.findMany).toHaveBeenCalledTimes(1);
  });

  it('cohort configured but no tenant context: Prisma (membership unproven)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const platforms = makeSourcePlatforms(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'sales-channel.reads',
        DRIZZLE_CLOSURE_SALES_CHANNEL_READS_TENANTS: TENANT_ID,
      }),
    );
    await platforms.slugSet();
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.sourcePlatform.findMany).toHaveBeenCalledTimes(1);
  });

  it('enabled but DatabaseService not wired: throws, no silent Prisma fallback', async () => {
    const prisma = makePrisma();
    const flags = listEnabledFlags();
    const platforms = makeSourcePlatforms(prisma, undefined, flags);
    const salesChannel = makeSalesChannel(prisma, platforms, undefined, flags);

    await expect(inTenant(() => platforms.slugSet())).rejects.toThrow(
      /not wired into SalesChannelModule/,
    );
    await expect(
      inTenant(() => platforms.capabilitiesFor('facebook')),
    ).rejects.toThrow(/not wired into SalesChannelModule/);
    await expect(
      inTenant(() => salesChannel.resolveWebsiteEntity()),
    ).rejects.toThrow(/not wired into SalesChannelModule/);
    // listAll seeds first (Prisma write, unchanged), then throws on
    // the read selection instead of serving the Prisma read.
    await expect(inTenant(() => platforms.listAll())).rejects.toThrow(
      /not wired into SalesChannelModule/,
    );
    expect(prisma.sourcePlatform.createMany).toHaveBeenCalledTimes(1);
    expect(prisma.sourcePlatform.findMany).not.toHaveBeenCalled();
    expect(prisma.sourcePlatform.findFirst).not.toHaveBeenCalled();
    expect(prisma.systemSetting.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: Drizzle error surfaces, never falls back to Prisma reads', async () => {
    const prisma = makePrisma();
    const boom = new Error('connection refused');
    const database = { withTenant: jest.fn().mockRejectedValue(boom) };
    const flags = listEnabledFlags();
    const platforms = makeSourcePlatforms(prisma, database, flags);
    const salesChannel = makeSalesChannel(prisma, platforms, database, flags);

    await expect(inTenant(() => platforms.listAll())).rejects.toBe(boom);
    await expect(
      inTenant(() => platforms.listByCapability('MESSAGING')),
    ).rejects.toBe(boom);
    await expect(inTenant(() => platforms.slugSet())).rejects.toBe(boom);
    await expect(
      inTenant(() => platforms.capabilitiesFor('facebook')),
    ).rejects.toBe(boom);
    await expect(
      inTenant(() => salesChannel.resolveWebsiteEntity()),
    ).rejects.toBe(boom);
    // Seed write ran (Prisma, by design); no Prisma read fallback.
    expect(prisma.sourcePlatform.createMany).toHaveBeenCalledTimes(2);
    expect(prisma.sourcePlatform.findMany).not.toHaveBeenCalled();
    expect(prisma.sourcePlatform.findFirst).not.toHaveBeenCalled();
    expect(prisma.systemSetting.findFirst).not.toHaveBeenCalled();
  });

  it('enabled without tenant context: fails before any query', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const flags = listEnabledFlags();
    const platforms = makeSourcePlatforms(prisma, database, flags);
    const salesChannel = makeSalesChannel(prisma, platforms, database, flags);

    const err = await platforms.slugSet().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toMatchObject({
      code: 'TENANT_CONTEXT_REQUIRED',
      message: 'Tenant context is required',
    });
    await expect(salesChannel.resolveWebsiteEntity()).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.sourcePlatform.findMany).not.toHaveBeenCalled();
    expect(prisma.systemSetting.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: ensureDefaults write stays on Prisma, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const platforms = makeSourcePlatforms(prisma, database, listEnabledFlags());
    await inTenant(() => platforms.ensureDefaults());
    expect(prisma.sourcePlatform.createMany).toHaveBeenCalledTimes(1);
    const arg = prisma.sourcePlatform.createMany.mock.calls[0][0];
    expect(arg.skipDuplicates).toBe(true);
    expect(arg.data).toContainEqual(
      expect.objectContaining({ slug: 'facebook', enabled: true }),
    );
    expect(withTenant).not.toHaveBeenCalled();
  });

  describe('module wiring', () => {
    function prismaStubModule(prisma: ReturnType<typeof makePrisma>) {
      // PrismaModule is @Global in the real app; mirror that here.
      @Global()
      @Module({
        providers: [{ provide: PrismaService, useValue: prisma }],
        exports: [PrismaService],
      })
      class PrismaStubModule {}
      return PrismaStubModule;
    }

    it('flag-off boot needs no DB URL and reads via Prisma', async () => {
      delete process.env.DATABASE_URL;
      delete process.env.TENANT_DATABASE_URL;
      delete process.env.DRIZZLE_DATABASE_ENABLED;
      delete process.env.DRIZZLE_CLOSURES;
      delete process.env.DRIZZLE_CLOSURE_SALES_CHANNEL_READS;
      const prisma = makePrisma();
      // Flags overridden with the injected registry:
      // 'sales-channel.reads' is not in the shipped registry until
      // the integration packet, so the real provider would
      // (correctly) throw on the unknown key in test env.
      // Everything else is the real module wiring.
      const moduleRef = await Test.createTestingModule({
        imports: [prismaStubModule(prisma), SalesChannelModule],
      })
        .overrideProvider(PrismaService)
        .useValue(prisma)
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(makeFlags({}))
        .compile();
      try {
        const platforms = moduleRef.get(SourcePlatformsService);
        const salesChannel = moduleRef.get(SalesChannelService);
        await expect(platforms.listAll()).resolves.toEqual([expectedView]);
        await expect(salesChannel.resolveWebsiteEntity()).resolves.toBe(
          'prisma.example.com',
        );
        expect(prisma.sourcePlatform.findMany).toHaveBeenCalledTimes(1);
        expect(prisma.systemSetting.findFirst).toHaveBeenCalledTimes(1);
      } finally {
        await moduleRef.close();
      }
    });

    it('wired flags + database providers reach both services', async () => {
      const prisma = makePrisma();
      const query = jest.fn(async (text: string, _params?: unknown[]) =>
        text.includes('"SystemSetting"')
          ? [{ value: 'https://shop.example.com' }]
          : [rawViewRow],
      );
      const database = {
        withTenant: jest.fn(
          async (
            _tenantId: string,
            fn: (tx: { query: typeof query }) => Promise<unknown>,
          ) => fn({ query }),
        ),
      };
      const moduleRef = await Test.createTestingModule({
        imports: [prismaStubModule(prisma), SalesChannelModule],
      })
        .overrideProvider(PrismaService)
        .useValue(prisma)
        .overrideProvider(DATABASE_SERVICE)
        .useValue(database)
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(listEnabledFlags())
        .compile();
      try {
        const platforms = moduleRef.get(SourcePlatformsService);
        const salesChannel = moduleRef.get(SalesChannelService);
        await expect(inTenant(() => platforms.listAll())).resolves.toEqual([
          expectedView,
        ]);
        await expect(
          inTenant(() => salesChannel.resolveWebsiteEntity()),
        ).resolves.toBe('shop.example.com');
        expect(database.withTenant).toHaveBeenCalledTimes(2);
        expect(prisma.sourcePlatform.findMany).not.toHaveBeenCalled();
        expect(prisma.systemSetting.findFirst).not.toHaveBeenCalled();
      } finally {
        await moduleRef.close();
      }
    });
  });
});
