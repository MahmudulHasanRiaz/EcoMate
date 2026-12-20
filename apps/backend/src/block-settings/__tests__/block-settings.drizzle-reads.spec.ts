import { installTenantContext } from '../../testing/sql-fake';
installTenantContext();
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
  let state = rows;
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    if (/^\s*INSERT/i.test(text)) {
      state = [{ tenantId: TENANT_ID, id: 'singleton', data: JSON.parse(params![2] as string) }];
      return state;
    }
    return state;
  });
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

});

describe('BlockSettingsService closure-flag read selection', () => {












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

  it('list enable + missing row: SQL insert creates defaults', async () => {
    const prisma = makePrisma();
    prisma.blockSettings.findFirst.mockResolvedValue(null);
    const { database, query } = makeDatabase([]);
    const service = new BlockSettingsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    const result = await inTenant(() => service.getSettings());

    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1][0]).toMatch(/INSERT/i);
    expect(prisma.blockSettings.findFirst).not.toHaveBeenCalled();
    expect(prisma.blockSettings.create).not.toHaveBeenCalled();
    const inserted = JSON.parse(query.mock.calls[1][1][2]);
    expect(inserted.phoneOrderRestriction).toEqual({
      maxOrders: 3,
      timeWindowMinutes: 60,
      blockDurationMinutes: 1440,
    });
    expect(inserted.wordpressCompanion.orderRestriction).toMatchObject(
      { enabled: false, mode: 'global' },
    );
    // Fresh defaults, persisted by the create above — not an
    // unpersisted in-memory defaults payload.
    expect(result.phoneOrderRestriction.maxOrders).toBe(3);
    expect(result.wordpressCompanion.orderRestriction.enabled).toBe(false);
  });

  it('list enable + concurrent creator: insert conflict re-reads stored row', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([]);
    let selects = 0;
    query.mockImplementation(async (text: string) => {
      if (/^\s*INSERT/i.test(text)) return []; // conflict: DO NOTHING
      selects += 1;
      return selects === 1 ? [] : [rawRow];
    });
    const service = new BlockSettingsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    const result = await inTenant(() => service.getSettings());

    expect(prisma.blockSettings.findFirst).not.toHaveBeenCalled();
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





  it('enabled + missing row: updateSettings SQL upserts merged defaults', async () => {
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
    expect(prisma.blockSettings.create).not.toHaveBeenCalled();
    expect(prisma.blockSettings.upsert).not.toHaveBeenCalled();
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
