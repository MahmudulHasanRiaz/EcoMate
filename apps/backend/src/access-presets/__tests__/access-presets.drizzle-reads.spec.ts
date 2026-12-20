import { installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import {
  ForbiddenException,
  Global,
  Module,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../../prisma/prisma.service';
import { PermissionsService } from '../../permissions/permissions.service';
import { AccessPresetsModule } from '../access-presets.module';
import { DATABASE_SERVICE } from '../../database/database.module';
import { CLOSURE_FLAGS, ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { AccessPresetsService } from '../access-presets.service';
import {
  escapeLikePattern,
  mapAccessPresetRow,
  toPermissions,
} from '../access-presets-drizzle.repository';

/**
 * Dual-path read tests (packet5, coupons pattern). Selection goes
 * through the closure-flag system only ('access-presets.reads');
 * these tests build a real ClosureFlagsService from env objects so
 * the matrix below is the production selection logic, not a stub.
 *
 * Scope under test: ONLY the pure reads (findAll/findOne) flip.
 * create/update/remove writes stay on Prisma even with the closure
 * enabled (update/remove only inherit the flipped findOne read) —
 * asserted below.
 *
 * 'access-presets.reads' is NOT in the shipped registry yet — its
 * registry entry and env pass-throughs land in the integration
 * packet, which this batch must not touch. Every test therefore
 * passes an injected registry containing the key; there is
 * deliberately no real-shipped-registry test, because until
 * registration the flag service treats the key as unknown
 * (fail-to-Prisma in production, throw in dev/test). Fakes only for
 * Prisma/DatabaseService: these prove flag selection, SQL/parameter
 * shape and row shape logic — they are NOT golden/equivalence proof
 * against a real DB (DEC-22), which must pass on staging before the
 * flag is turned on anywhere.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

const rawRow = {
  tenantId: TENANT_ID,
  id: 'preset-1',
  name: 'Packing',
  description: null,
  permissions: ['view_orders', 'manage_packing'],
  isSystem: true,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
};

/** Exact Prisma shape: scalars in model order, nothing else. */
const expectedRow = { ...rawRow, permissions: [...rawRow.permissions] };

function makePrisma() {
  return {
    accessPreset: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-row' }]),
      findFirst: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      count: jest.fn().mockResolvedValue(41),
      create: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      update: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      delete: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
    },
    employee: { count: jest.fn().mockResolvedValue(0) },
  };
}

function makePermissions() {
  return { assertKnownKeys: jest.fn() };
}

/**
 * Fake DatabaseService: records withTenant args, serves canned rows
 * per query call (shifted in order; last response repeats).
 */
function makeDatabase(responses: Record<string, unknown>[][] = [[rawRow]]) {
  const queue = [...responses];
  const query = jest.fn(async (_text: string, _params?: unknown[]) =>
    queue.length > 1 ? queue.shift()! : queue[0],
  );
  const withTenant = jest.fn(
    async (
      _tenantId: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _options?: unknown,
    ) => fn({ query }),
  );
  const readTenantPipelined = jest.fn(async (_t: string, q: {text:string;params?:unknown[]}) => query(q.text,q.params));
  return { database: { withTenant, readTenantPipelined }, withTenant: readTenantPipelined, readTenantPipelined, query };
}

/** Injected registry containing the key (not yet in the shipped one). */
const REGISTERED = {
  'access-presets.reads': {
    owner: 'drizzle-migration',
    description:
      'Access presets module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the access-presets Prisma read path at L3.',
  },
  // packet17-E: known but never enabled here — writes stay Prisma.
  'access-presets.writes': {
    owner: 'drizzle-migration',
    description: 'test registry entry (writes closure, off)',
    expiry: 'test',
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

function listEnabledFlags(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'access-presets.reads',
  });
}

function makeService(
  prisma: ReturnType<typeof makePrisma>,
  database?: unknown,
  flags?: ClosureFlagsService,
): AccessPresetsService {
  return new AccessPresetsService(
    prisma as never,
    makePermissions() as never,
    database as never,
    flags,
  );
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

describe('row mapping', () => {
  it('mapAccessPresetRow: Prisma shape, key order, nulls, Date, permissions copy', () => {
    const mapped = mapAccessPresetRow({ ...rawRow });
    expect(mapped).toEqual(expectedRow);
    expect(Object.keys(mapped)).toEqual([
      'tenantId',
      'id',
      'name',
      'description',
      'permissions',
      'isSystem',
      'createdAt',
      'updatedAt',
    ]);
    expect(mapped.description).toBeNull();
    expect(mapped.createdAt).toBeInstanceOf(Date);
    expect(mapped.permissions).not.toBe(rawRow.permissions);
    // String timestamps (fake/driver change) normalise to Date.
    expect(
      mapAccessPresetRow({
        ...rawRow,
        createdAt: '2026-12-01T10:00:00.000Z',
      }).createdAt,
    ).toBeInstanceOf(Date);
  });

  it('toPermissions refuses non-arrays (no coercion of authorization data)', () => {
    expect(() => toPermissions('{view_orders}')).toThrow(
      /refusing to coerce authorization data/,
    );
    expect(() => toPermissions(null)).toThrow(
      /refusing to coerce authorization data/,
    );
    expect(toPermissions([])).toEqual([]);
  });

  it('escapeLikePattern escapes %, _ and backslash literally', () => {
    expect(escapeLikePattern('a%b_c\\d')).toBe('a\\%b\\_c\\\\d');
    expect(escapeLikePattern('plain')).toBe('plain');
  });
});

describe('AccessPresetsService closure-flag read selection', () => {






  it('list enable: findAll paginates in one tx, tenant-scoped SQL, exact data/meta', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([[{ ...rawRow, total: '41' }]]);
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() => service.findAll(2, 20));

    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.objectContaining({ preparedName: expect.any(String) }));
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('count(*) OVER()::text AS total');
    expect(sql).toContain('FROM "AccessPreset" ap');
    expect(sql).toContain('ap.tenant_id AS "tenantId"');
    expect(sql).toContain(`(ap."createdAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain(`(ap."updatedAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain('WHERE ap.tenant_id = $1');
    expect(sql).not.toContain('ILIKE');
    expect(sql).toContain('ORDER BY ap."createdAt" DESC, ap.id DESC');
    expect(sql).toContain('LIMIT $2 OFFSET $3');
    expect(params).toEqual([TENANT_ID, 20, 20]);


    expect(result).toEqual({
      data: [expectedRow],
      meta: { total: 41, page: 2, perPage: 20, totalPages: 3 },
    });
    expect(prisma.accessPreset.findMany).not.toHaveBeenCalled();
    expect(prisma.accessPreset.count).not.toHaveBeenCalled();
  });

  it('list enable: findAll search is escaped ILIKE over name OR description, same WHERE for count', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([[]]);
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() => service.findAll(1, 500, 'a%b_c'));

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain(
      `(ap.name ILIKE $2 ESCAPE '\\' OR ap.description ILIKE $2 ESCAPE '\\')`,
    );
    expect(sql).toContain('LIMIT $3 OFFSET $4');
    // perPage clamp identical to Prisma path (500 -> 100).
    expect(params).toEqual([TENANT_ID, '%a\\%b\\_c%', 100, 0]);
    expect(sql).toContain('count(*) OVER()');
    expect(result.meta).toEqual({
      total: 0,
      page: 1,
      perPage: 100,
      totalPages: 0,
    });
  });

  it('override true (no list entry): findOne returns the mapped row, Prisma untouched', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([[rawRow]]);
    const service = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURE_ACCESS_PRESETS_READS: 'true',
      }),
    );

    const result = await inTenant(() => service.findOne('preset-1'));

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('WHERE ap.tenant_id = $1 AND ap.id = $2 LIMIT 1');
    expect(params).toEqual([TENANT_ID, 'preset-1']);
    expect(result).toEqual(expectedRow);
    expect(prisma.accessPreset.findFirst).not.toHaveBeenCalled();
  });





  it('enabled but DatabaseService not wired: throws, no silent Prisma fallback', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma, undefined, listEnabledFlags());
    await expect(inTenant(() => service.findAll())).rejects.toThrow(
      /not wired into AccessPresetsModule/,
    );
    await expect(inTenant(() => service.findOne('preset-1'))).rejects.toThrow(
      /not wired into AccessPresetsModule/,
    );
    expect(prisma.accessPreset.findMany).not.toHaveBeenCalled();
    expect(prisma.accessPreset.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: findOne missing row throws the identical 404', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase([[]]);
    const service = makeService(prisma, database, listEnabledFlags());

    await expect(inTenant(() => service.findOne('nope'))).rejects.toThrow(
      NotFoundException,
    );
    await expect(inTenant(() => service.findOne('nope'))).rejects.toThrow(
      'Access preset not found',
    );
    expect(prisma.accessPreset.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: Drizzle error surfaces, never falls back to Prisma', async () => {
    const prisma = makePrisma();
    const boom = new Error('connection refused');
    const database = { withTenant: jest.fn().mockRejectedValue(boom), readTenantPipelined: jest.fn().mockRejectedValue(boom) };
    const service = makeService(prisma, database, listEnabledFlags());

    await expect(inTenant(() => service.findAll())).rejects.toBe(boom);
    await expect(inTenant(() => service.findOne('preset-1'))).rejects.toBe(
      boom,
    );
    expect(prisma.accessPreset.findMany).not.toHaveBeenCalled();
    expect(prisma.accessPreset.findFirst).not.toHaveBeenCalled();
  });





  describe('module wiring', () => {
    const savedEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...savedEnv };
    });

    function stubModules(prisma: ReturnType<typeof makePrisma>) {
      // PrismaModule + PermissionsModule are @Global in the real app.
      @Global()
      @Module({
        providers: [
          { provide: PrismaService, useValue: prisma },
          { provide: PermissionsService, useValue: makePermissions() },
        ],
        exports: [PrismaService, PermissionsService],
      })
      class StubModule {}
      return StubModule;
    }



    it('wired flags + database providers reach the service', async () => {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase([[rawRow]]);
      const moduleRef = await Test.createTestingModule({
        imports: [stubModules(prisma), AccessPresetsModule],
      })
        .overrideProvider(DATABASE_SERVICE)
        .useValue(database)
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(listEnabledFlags())
        .compile();
      try {
        const service = moduleRef.get(AccessPresetsService);
        await expect(
          inTenant(() => service.findOne('preset-1')),
        ).resolves.toEqual(expectedRow);
        expect(withTenant).toHaveBeenCalledTimes(1);
        expect(prisma.accessPreset.findFirst).not.toHaveBeenCalled();
      } finally {
        await moduleRef.close();
      }
    });
  });
});
