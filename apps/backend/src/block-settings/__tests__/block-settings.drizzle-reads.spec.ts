import { ForbiddenException, Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../../prisma/prisma.service';
import { BlockSettingsModule } from '../block-settings.module';
import { DATABASE_SERVICE } from '../../database/database.module';
import { CLOSURE_FLAGS, ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { BlockSettingsService } from '../block-settings.service';
import { mapBlockSettingsRow } from '../block-settings-drizzle.repository';

/**
 * Dual-path read tests (packet6, tags pattern). Selection goes
 * through the closure-flag system only ('block-settings.reads');
 * these tests build a real ClosureFlagsService from env objects so
 * the matrix below is the production selection logic, not a stub.
 *
 * 'block-settings.reads' is NOT in the shipped registry yet — its
 * registry entry and env pass-throughs land in the integration
 * packet, which this batch must not touch. Every test therefore
 * passes an injected registry containing the key (enabled and
 * default-off alike); there is deliberately no real-shipped-registry
 * test, because until registration the flag service treats the key
 * as unknown (fail-to-Prisma in production, throw in dev/test) and
 * such a test would have to be deleted at integration. Fakes only
 * for Prisma/DatabaseService: these prove flag selection,
 * SQL/parameter shape, row mapping, the defaults merge and the
 * missing-row fall-through — they are NOT golden/equivalence proof
 * against a real DB (DEC-22), which must pass on staging before the
 * flag is turned on anywhere.
 *
 * The behaviour under test that differs from tags: getSettings
 * CREATES the singleton row with defaults when missing. Flag-on, an
 * existing row is served from SQL; a missing row must fall through
 * to the untouched Prisma findFirst+create — never a SQL insert,
 * never a defaults payload returned without persisting.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

/** Stored partial/legacy payload: defaults must merge underneath. */
const storedData = {
  phoneOrderRestriction: { maxOrders: 7 },
  wordpressCompanion: {
    orderRestriction: { enabled: true, mode: 'site_only' },
  },
};

const rawRow = {
  tenantId: TENANT_ID,
  id: 'singleton',
  data: storedData,
};

function makePrisma() {
  return {
    blockSettings: {
      findFirst: jest.fn().mockResolvedValue({ ...rawRow }),
      create: jest
        .fn()
        .mockImplementation(async (args: { data: { data: unknown } }) => ({
          tenantId: TENANT_ID,
          id: 'singleton',
          data: args.data.data,
        })),
      upsert: jest
        .fn()
        .mockImplementation(
          async (args: { create: { data: unknown } }) => ({
            tenantId: TENANT_ID,
            id: 'singleton',
            data: args.create.data,
          }),
        ),
    },
  };
}

/** Fake DatabaseService: records withTenant args, serves canned rows. */
function makeDatabase(rows: Record<string, unknown>[] = [rawRow]) {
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
  'block-settings.reads': {
    owner: 'drizzle-migration',
    description:
      'Block-settings getSettings read leg served by Drizzle instead of Prisma.',
    expiry: 'Remove with the block-settings Prisma read path at L3.',
  },
  'block-settings.writes': {
    owner: 'drizzle-migration',
    description:
      'block-settings module write closures (packet17-G) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the block-settings Prisma write path at L3.',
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
    DRIZZLE_CLOSURES: 'block-settings.reads',
  });
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

/** Stored values win, untouched defaults fill every other branch. */
function expectMergedDefaults(result: Awaited<ReturnType<BlockSettingsService['getSettings']>>) {
  expect(result.phoneOrderRestriction).toEqual({
    maxOrders: 7,
    timeWindowMinutes: 60,
    blockDurationMinutes: 1440,
  });
  expect(result.ipOrderRestriction.maxOrders).toBe(10);
  expect(result.autoBlock.failedLoginThreshold).toBe(5);
  expect(result.wordpressCompanion.orderRestriction).toMatchObject({
    enabled: true,
    mode: 'site_only',
    maxOrders: 1,
    timeWindowMinutes: 1440,
  });
  expect(result.wordpressCompanion.phoneValidation).toEqual({
    enabled: true,
  });
  expect(result.blockMessages.orderBlockPhone.title).toBe('Order Blocked');
}

describe('mapBlockSettingsRow', () => {
  it('returns the Prisma shape: tenantId naming, key order, data untouched', () => {
    const mapped = mapBlockSettingsRow({ ...rawRow });
    expect(Object.keys(mapped)).toEqual(['tenantId', 'id', 'data']);
    expect(mapped).toEqual(rawRow);
    expect(mapped.data).toBe(storedData);
  });
});

describe('BlockSettingsService closure-flag read selection', () => {
  it('default off: getSettings stays on Prisma with exact args, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new BlockSettingsService(
      prisma as never,
      database as never,
      makeFlags({}),
    );

    const result = await service.getSettings();

    expect(prisma.blockSettings.findFirst).toHaveBeenCalledWith({
      where: { id: 'singleton' },
    });
    expect(prisma.blockSettings.create).not.toHaveBeenCalled();
    expectMergedDefaults(result);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('default off + missing row: Prisma creates defaults exactly as before', async () => {
    const prisma = makePrisma();
    prisma.blockSettings.findFirst.mockResolvedValue(null);
    const { database, withTenant } = makeDatabase([]);
    const service = new BlockSettingsService(
      prisma as never,
      database as never,
      makeFlags({}),
    );

    const result = await service.getSettings();

    expect(prisma.blockSettings.create).toHaveBeenCalledTimes(1);
    const createArg = prisma.blockSettings.create.mock.calls[0][0];
    expect(createArg.data.id).toBe('singleton');
    expect(createArg.data.data.phoneOrderRestriction.maxOrders).toBe(3);
    expect(result.phoneOrderRestriction.maxOrders).toBe(3);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags unwired: Prisma path (fail-to-Prisma), database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new BlockSettingsService(
      prisma as never,
      database as never,
    );
    expectMergedDefaults(await service.getSettings());
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags and DatabaseService unwired: Prisma path still works', async () => {
    const prisma = makePrisma();
    const service = new BlockSettingsService(prisma as never);
    expectMergedDefaults(await service.getSettings());
  });

  it('master off: list entry alone never enables Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new BlockSettingsService(
      prisma as never,
      database as never,
      makeFlags({ DRIZZLE_CLOSURES: 'block-settings.reads' }),
    );
    expectMergedDefaults(await inTenant(() => service.getSettings()));
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('master off: per-closure override alone never enables Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new BlockSettingsService(
      prisma as never,
      database as never,
      makeFlags({ DRIZZLE_CLOSURE_BLOCK_SETTINGS_READS: 'true' }),
    );
    expectMergedDefaults(await inTenant(() => service.getSettings()));
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('list enable + existing row: tenant-scoped pure SQL, defaults merged, Prisma untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([rawRow]);
    const service = new BlockSettingsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    const result = await inTenant(() => service.getSettings());

    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('bs.tenant_id AS "tenantId"');
    expect(sql).toContain('bs.id');
    expect(sql).toContain('bs.data');
    expect(sql).toContain('FROM "BlockSettings" bs');
    expect(sql).toContain('WHERE bs.tenant_id = $1 AND bs.id = $2 LIMIT 1');
    // No timestamp columns exist on this table — nothing to pin, and
    // the read leg must never write.
    expect(sql).not.toContain('AT TIME ZONE');
    expect(sql).not.toMatch(/INSERT|UPDATE|DELETE/i);
    expect(params).toEqual([TENANT_ID, 'singleton']);

    expectMergedDefaults(result);
    expect(prisma.blockSettings.findFirst).not.toHaveBeenCalled();
    expect(prisma.blockSettings.create).not.toHaveBeenCalled();
  });

  it('list enable + missing row: falls through to Prisma findFirst+create, no SQL insert', async () => {
    const prisma = makePrisma();
    prisma.blockSettings.findFirst.mockResolvedValue(null);
    const { database, query } = makeDatabase([]);
    const service = new BlockSettingsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    const result = await inTenant(() => service.getSettings());

    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0]).not.toMatch(/INSERT/i);
    // The untouched Prisma creation route, exact args.
    expect(prisma.blockSettings.findFirst).toHaveBeenCalledWith({
      where: { id: 'singleton' },
    });
    expect(prisma.blockSettings.create).toHaveBeenCalledTimes(1);
    const createArg = prisma.blockSettings.create.mock.calls[0][0];
    expect(createArg.data.id).toBe('singleton');
    expect(createArg.data.data.phoneOrderRestriction).toEqual({
      maxOrders: 3,
      timeWindowMinutes: 60,
      blockDurationMinutes: 1440,
    });
    expect(createArg.data.data.wordpressCompanion.orderRestriction).toMatchObject(
      { enabled: false, mode: 'global' },
    );
    // Fresh defaults, persisted by the create above — not an
    // unpersisted in-memory defaults payload.
    expect(result.phoneOrderRestriction.maxOrders).toBe(3);
    expect(result.wordpressCompanion.orderRestriction.enabled).toBe(false);
  });

  it('list enable + row created between SQL miss and Prisma leg: Prisma finds it, no create', async () => {
    const prisma = makePrisma(); // findFirst resolves the row
    const { database } = makeDatabase([]);
    const service = new BlockSettingsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    const result = await inTenant(() => service.getSettings());

    expect(prisma.blockSettings.findFirst).toHaveBeenCalledTimes(1);
    expect(prisma.blockSettings.create).not.toHaveBeenCalled();
    expectMergedDefaults(result);
  });

  it('override true (no list entry): existing row served from SQL', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([rawRow]);
    const service = new BlockSettingsService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURE_BLOCK_SETTINGS_READS: 'true',
      }),
    );

    expectMergedDefaults(await inTenant(() => service.getSettings()));
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(prisma.blockSettings.findFirst).not.toHaveBeenCalled();
  });

  it('override false beats list entry: Prisma path (rollback lever)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new BlockSettingsService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'block-settings.reads',
        DRIZZLE_CLOSURE_BLOCK_SETTINGS_READS: 'false',
      }),
    );
    expectMergedDefaults(await inTenant(() => service.getSettings()));
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort match: listed tenant reads via Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([rawRow]);
    const service = new BlockSettingsService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'block-settings.reads',
        DRIZZLE_CLOSURE_BLOCK_SETTINGS_READS_TENANTS: `${OTHER_TENANT_ID},${TENANT_ID}`,
      }),
    );
    expectMergedDefaults(await inTenant(() => service.getSettings()));
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(prisma.blockSettings.findFirst).not.toHaveBeenCalled();
  });

  it('cohort mismatch: unlisted tenant stays on Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new BlockSettingsService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'block-settings.reads',
        DRIZZLE_CLOSURE_BLOCK_SETTINGS_READS_TENANTS: OTHER_TENANT_ID,
      }),
    );
    expectMergedDefaults(await inTenant(() => service.getSettings()));
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort configured but no tenant context: Prisma (membership unproven)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new BlockSettingsService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'block-settings.reads',
        DRIZZLE_CLOSURE_BLOCK_SETTINGS_READS_TENANTS: TENANT_ID,
      }),
    );
    expectMergedDefaults(await service.getSettings());
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled but DatabaseService not wired: throws, no silent Prisma fallback', async () => {
    const prisma = makePrisma();
    const service = new BlockSettingsService(
      prisma as never,
      undefined,
      listEnabledFlags(),
    );
    await expect(inTenant(() => service.getSettings())).rejects.toThrow(
      /not wired into BlockSettingsModule/,
    );
    expect(prisma.blockSettings.findFirst).not.toHaveBeenCalled();
    expect(prisma.blockSettings.create).not.toHaveBeenCalled();
  });

  it('enabled: Drizzle error surfaces, never falls through to Prisma create', async () => {
    const prisma = makePrisma();
    prisma.blockSettings.findFirst.mockResolvedValue(null);
    const boom = new Error('connection refused');
    const database = { withTenant: jest.fn().mockRejectedValue(boom) };
    const service = new BlockSettingsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    await expect(inTenant(() => service.getSettings())).rejects.toBe(boom);
    // An error is not a missing row: no Prisma read, no create.
    expect(prisma.blockSettings.findFirst).not.toHaveBeenCalled();
    expect(prisma.blockSettings.create).not.toHaveBeenCalled();
  });

  it('enabled without tenant context: fails before any query', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new BlockSettingsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    const err = await service.getSettings().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toMatchObject({
      code: 'TENANT_CONTEXT_REQUIRED',
      message: 'Tenant context is required',
    });
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.blockSettings.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: updateSettings upsert stays on Prisma (read leg via SQL)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([rawRow]);
    const service = new BlockSettingsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    const result = await inTenant(() =>
      service.updateSettings({
        phoneOrderRestriction: { maxOrders: 9 },
      } as never),
    );

    // Internal getSettings() read leg went through SQL once...
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(prisma.blockSettings.findFirst).not.toHaveBeenCalled();
    // ...the write itself is the untouched Prisma upsert.
    expect(prisma.blockSettings.upsert).toHaveBeenCalledTimes(1);
    const upsertArg = prisma.blockSettings.upsert.mock.calls[0][0];
    expect(upsertArg.where).toEqual({
      tenantId_id: { tenantId: TENANT_ID, id: 'singleton' },
    });
    expect(upsertArg.create.id).toBe('singleton');
    expect(upsertArg.create.data.phoneOrderRestriction.maxOrders).toBe(9);
    expect(upsertArg.update.data.phoneOrderRestriction.maxOrders).toBe(9);
    expect(result.phoneOrderRestriction.maxOrders).toBe(9);
  });

  it('enabled + missing row: updateSettings creates defaults via Prisma, then upserts', async () => {
    const prisma = makePrisma();
    prisma.blockSettings.findFirst.mockResolvedValue(null);
    const { database, withTenant } = makeDatabase([]);
    const service = new BlockSettingsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    const result = await inTenant(() =>
      service.updateSettings({
        phoneOrderRestriction: { maxOrders: 9 },
      } as never),
    );

    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(prisma.blockSettings.create).toHaveBeenCalledTimes(1);
    expect(prisma.blockSettings.upsert).toHaveBeenCalledTimes(1);
    expect(result.phoneOrderRestriction.maxOrders).toBe(9);
  });

  describe('module wiring', () => {
    const savedEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...savedEnv };
    });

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
      delete process.env.DRIZZLE_CLOSURE_BLOCK_SETTINGS_READS;
      const prisma = makePrisma();
      // Flags overridden with the injected registry:
      // 'block-settings.reads' is not in the shipped registry until
      // the integration packet, so the real provider would
      // (correctly) throw on the unknown key in test env. Everything
      // else is the real module wiring.
      const moduleRef = await Test.createTestingModule({
        imports: [prismaStubModule(prisma), BlockSettingsModule],
      })
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(makeFlags({}))
        .compile();
      try {
        const service = moduleRef.get(BlockSettingsService);
        expectMergedDefaults(await service.getSettings());
        expect(prisma.blockSettings.findFirst).toHaveBeenCalledTimes(1);
      } finally {
        await moduleRef.close();
      }
    });

    it('wired flags + database providers reach the service', async () => {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase([rawRow]);
      const moduleRef = await Test.createTestingModule({
        imports: [prismaStubModule(prisma), BlockSettingsModule],
      })
        .overrideProvider(DATABASE_SERVICE)
        .useValue(database)
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(listEnabledFlags())
        .compile();
      try {
        const service = moduleRef.get(BlockSettingsService);
        expectMergedDefaults(await inTenant(() => service.getSettings()));
        expect(withTenant).toHaveBeenCalledTimes(1);
        expect(prisma.blockSettings.findFirst).not.toHaveBeenCalled();
      } finally {
        await moduleRef.close();
      }
    });
  });
});
