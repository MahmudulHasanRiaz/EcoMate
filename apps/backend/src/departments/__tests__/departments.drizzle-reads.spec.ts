import {
  ForbiddenException,
  Global,
  Module,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { PrismaService } from '../../prisma/prisma.service';
import { DepartmentsModule } from '../departments.module';
import { department } from '../../database/schema/department';
import { DATABASE_SERVICE } from '../../database/database.module';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { DepartmentsService } from '../departments.service';
import { mapDepartmentRow } from '../departments-drizzle.repository';

/**
 * Dual-path read flip tests (T1 pilot). Selection goes through the
 * closure-flag system only ('departments.reads'); these tests build a
 * real ClosureFlagsService from env objects so the matrix below is
 * the production selection logic, not a stub of it. Fakes only for
 * Prisma/DatabaseService: these prove flag selection, SQL/parameter
 * shape and row mapping logic — they are NOT golden/equivalence
 * proof against a real DB (DEC-22), which must pass on staging
 * before the flag is turned on anywhere.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

const rawRow = {
  tenantId: TENANT_ID,
  id: 'dept-1',
  name: 'Engineering',
  slug: 'engineering',
  description: null,
  isActive: true,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
};

function makePrisma() {
  return {
    department: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-row' }]),
      findFirst: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      count: jest.fn().mockResolvedValue(7),
    },
    employee: { count: jest.fn().mockResolvedValue(0) },
  };
}

/** Fake DatabaseService: records withTenant args, serves canned rows. */
function makeDatabase(
  rows: Record<string, unknown>[] = [rawRow],
  total = '42',
) {
  const query = jest.fn(async (text: string, _params?: unknown[]) =>
    text.includes('OVER ()')
      ? rows.map((r) => ({ ...r, totalCount: total }))
      : text.includes('count(*)')
        ? [{ total }]
        : rows,
  );
  const withTenant = jest.fn(
    async (
      _tenantId: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _options?: unknown,
    ) => fn({ query }),
  );
  const readTenantPipelined = jest.fn(
    async (
      _tenantId: string,
      q: { text: string; params?: unknown[]; preparedName?: string },
    ) =>
      (query as (...a: unknown[]) => Promise<unknown>)(q.text, q.params, {
        preparedName: q.preparedName,
      }),
  );
  return {
    database: { withTenant, readTenantPipelined },
    withTenant,
    readTenantPipelined,
    query,
  };
}

function makeFlags(env: Record<string, string>): ClosureFlagsService {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    auditLog: () => {},
    warnLog: () => {},
  });
}

/** Master on + closure enabled via the DRIZZLE_CLOSURES list. */
function listEnabledFlags(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'departments.reads',
  });
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

describe('department schema matches the live table', () => {
  it('table and column names are exact (baseline migration)', () => {
    const config = getTableConfig(department);
    expect(config.name).toBe('Department');
    expect(config.columns.map((c) => c.name)).toEqual([
      'tenant_id',
      'id',
      'name',
      'slug',
      'description',
      'isActive',
      'createdAt',
      'updatedAt',
    ]);
    expect(config.columns.map((c) => c.notNull)).toEqual([
      true,
      true,
      true,
      true,
      false,
      true,
      true,
      true,
    ]);
  });
});

describe('mapDepartmentRow', () => {
  it('returns the Prisma shape: tenantId naming, key order, Date objects', () => {
    const mapped = mapDepartmentRow({ ...rawRow });
    expect(Object.keys(mapped)).toEqual([
      'tenantId',
      'id',
      'name',
      'slug',
      'description',
      'isActive',
      'createdAt',
      'updatedAt',
    ]);
    expect(mapped).toEqual(rawRow);
    expect(mapped.createdAt).toBeInstanceOf(Date);
    expect(mapped.updatedAt).toBeInstanceOf(Date);
    expect(mapped.description).toBeNull();
  });

  it('normalises string timestamps to Date', () => {
    const mapped = mapDepartmentRow({
      ...rawRow,
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-02T11:30:00.000Z',
    });
    expect(mapped.createdAt).toEqual(new Date('2026-12-01T10:00:00.000Z'));
    expect(mapped.updatedAt).toEqual(new Date('2026-12-02T11:30:00.000Z'));
  });
});

describe('DepartmentsService closure-flag read selection', () => {
  it('default off: findAll/findOne stay on Prisma, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new DepartmentsService(
      prisma as never,
      database as never,
      makeFlags({}),
    );

    const list = await service.findAll(1, 10, true);
    expect(list.meta).toEqual({
      total: 7,
      page: 1,
      perPage: 10,
      totalPages: 1,
    });
    await expect(service.findOne('dept-1')).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(prisma.department.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.department.findFirst).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags unwired: Prisma path (fail-to-Prisma), database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new DepartmentsService(
      prisma as never,
      database as never,
    );
    await expect(service.findOne('dept-1')).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags and DatabaseService unwired: Prisma path still works', async () => {
    const prisma = makePrisma();
    const service = new DepartmentsService(prisma as never);
    await expect(service.findOne('dept-1')).resolves.toEqual({
      id: 'prisma-row',
    });
  });

  it('master off: list entry alone never enables Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new DepartmentsService(
      prisma as never,
      database as never,
      makeFlags({ DRIZZLE_CLOSURES: 'departments.reads' }),
    );
    await expect(inTenant(() => service.findOne('dept-1'))).resolves.toEqual(
      { id: 'prisma-row' },
    );
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('master off: per-closure override alone never enables Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new DepartmentsService(
      prisma as never,
      database as never,
      makeFlags({ DRIZZLE_CLOSURE_DEPARTMENTS_READS: 'true' }),
    );
    await expect(inTenant(() => service.findOne('dept-1'))).resolves.toEqual(
      { id: 'prisma-row' },
    );
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('list enable: findAll runs tenant-scoped pure SQL with identical meta', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([rawRow], '42');
    const service = new DepartmentsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    const result = await inTenant(() => service.findAll(2, 10, false));

    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    const [listSql, listParams] = query.mock.calls[0];
    expect(listSql).toContain('FROM "Department"');
    expect(listSql).toContain('tenant_id AS "tenantId"');
    expect(listSql).toContain(`("createdAt" AT TIME ZONE 'UTC')`);
    expect(listSql).toContain('WHERE tenant_id = $1 AND "isActive" = $2');
    expect(listSql).toContain('ORDER BY "createdAt" DESC, id DESC');
    expect(listSql).toContain('LIMIT $3 OFFSET $4');
    // isActive=false is bound, not dropped; offset = (2-1)*10.
    expect(listParams).toEqual([TENANT_ID, false, 10, 10]);

    // Window count rides the rows query: exactly one round trip.
    expect(listSql).toContain('count(*) OVER ()::text AS "totalCount"');
    expect(query).toHaveBeenCalledTimes(1);

    expect(result.data).toEqual([rawRow]);
    expect(result.meta).toEqual({
      total: 42,
      page: 2,
      perPage: 10,
      totalPages: 5,
    });
    expect(prisma.department.findMany).not.toHaveBeenCalled();
    expect(prisma.department.count).not.toHaveBeenCalled();
  });

  it('list enable: findAll without isActive omits the filter and its param', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([], '0');
    const service = new DepartmentsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    const result = await inTenant(() => service.findAll(1, 100000));

    const [listSql, listParams] = query.mock.calls[0];
    expect(listSql).toContain('WHERE tenant_id = $1 ORDER BY');
    expect(listSql).not.toContain('"isActive" =');
    // perPage clamp (100) is shared with the Prisma path.
    expect(listParams).toEqual([TENANT_ID, 100, 0]);
    expect(result).toEqual({
      data: [],
      meta: { total: 0, page: 1, perPage: 100, totalPages: 0 },
    });
  });

  it('list enable: empty page past the end falls back to a real count', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([], '42');
    const service = new DepartmentsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    const result = await inTenant(() => service.findAll(9, 10));

    expect(query).toHaveBeenCalledTimes(2);
    const [countSql, countParams] = query.mock.calls[1];
    expect(countSql).toContain('SELECT count(*)::text AS total');
    expect(countParams).toEqual([TENANT_ID]);
    expect(result).toEqual({
      data: [],
      meta: { total: 42, page: 9, perPage: 10, totalPages: 5 },
    });
  });

  it('override true (no list entry): findOne returns the mapped row, Prisma untouched', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([rawRow]);
    const service = new DepartmentsService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURE_DEPARTMENTS_READS: 'true',
      }),
    );

    const result = await inTenant(() => service.findOne('dept-1'));

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('WHERE tenant_id = $1 AND id = $2 LIMIT 1');
    expect(params).toEqual([TENANT_ID, 'dept-1']);
    expect(result).toEqual(rawRow);
    expect(prisma.department.findFirst).not.toHaveBeenCalled();
  });

  it('override false beats list entry: Prisma path (rollback lever)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new DepartmentsService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'departments.reads',
        DRIZZLE_CLOSURE_DEPARTMENTS_READS: 'false',
      }),
    );
    await expect(inTenant(() => service.findOne('dept-1'))).resolves.toEqual(
      { id: 'prisma-row' },
    );
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort match: listed tenant reads via Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant, readTenantPipelined } =
      makeDatabase([rawRow]);
    const service = new DepartmentsService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'departments.reads',
        DRIZZLE_CLOSURE_DEPARTMENTS_READS_TENANTS: `${OTHER_TENANT_ID},${TENANT_ID}`,
      }),
    );
    await expect(inTenant(() => service.findOne('dept-1'))).resolves.toEqual(
      rawRow,
    );
    expect(readTenantPipelined).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.department.findFirst).not.toHaveBeenCalled();
  });

  it('cohort mismatch: unlisted tenant stays on Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new DepartmentsService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'departments.reads',
        DRIZZLE_CLOSURE_DEPARTMENTS_READS_TENANTS: OTHER_TENANT_ID,
      }),
    );
    await expect(inTenant(() => service.findOne('dept-1'))).resolves.toEqual(
      { id: 'prisma-row' },
    );
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort configured but no tenant context: Prisma (membership unproven)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new DepartmentsService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'departments.reads',
        DRIZZLE_CLOSURE_DEPARTMENTS_READS_TENANTS: TENANT_ID,
      }),
    );
    await expect(service.findOne('dept-1')).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled but DatabaseService not wired: throws, no silent Prisma fallback', async () => {
    const prisma = makePrisma();
    const service = new DepartmentsService(
      prisma as never,
      undefined,
      listEnabledFlags(),
    );
    await expect(inTenant(() => service.findAll())).rejects.toThrow(
      /not wired into DepartmentsModule/,
    );
    await expect(inTenant(() => service.findOne('dept-1'))).rejects.toThrow(
      /not wired into DepartmentsModule/,
    );
    expect(prisma.department.findMany).not.toHaveBeenCalled();
    expect(prisma.department.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: findOne missing row throws the identical 404', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase([]);
    const service = new DepartmentsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    await expect(inTenant(() => service.findOne('nope'))).rejects.toThrow(
      NotFoundException,
    );
    await expect(inTenant(() => service.findOne('nope'))).rejects.toThrow(
      'Department not found',
    );
    expect(prisma.department.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: Drizzle error surfaces, never falls back to Prisma', async () => {
    const prisma = makePrisma();
    const boom = new Error('connection refused');
    const database = {
      withTenant: jest.fn().mockRejectedValue(boom),
      readTenantPipelined: jest.fn().mockRejectedValue(boom),
    };
    const service = new DepartmentsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    await expect(inTenant(() => service.findAll())).rejects.toBe(boom);
    await expect(inTenant(() => service.findOne('dept-1'))).rejects.toBe(boom);
    expect(prisma.department.findMany).not.toHaveBeenCalled();
    expect(prisma.department.findFirst).not.toHaveBeenCalled();
  });

  it('enabled without tenant context: fails before any query', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new DepartmentsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    const err = await service.findAll().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toMatchObject({
      code: 'TENANT_CONTEXT_REQUIRED',
      message: 'Tenant context is required',
    });
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.department.findMany).not.toHaveBeenCalled();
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
      delete process.env.DRIZZLE_CLOSURE_DEPARTMENTS_READS;
      const prisma = makePrisma();
      const moduleRef = await Test.createTestingModule({
        imports: [prismaStubModule(prisma), DepartmentsModule],
      }).compile();
      try {
        const service = moduleRef.get(DepartmentsService);
        await expect(service.findOne('dept-1')).resolves.toEqual({
          id: 'prisma-row',
        });
        expect(prisma.department.findFirst).toHaveBeenCalledTimes(1);
      } finally {
        await moduleRef.close();
      }
    });

    it('env-enabled boot wires closure flags + database into the service', async () => {
      process.env.DRIZZLE_DATABASE_ENABLED = 'true';
      process.env.DRIZZLE_CLOSURES = 'departments.reads';
      delete process.env.DRIZZLE_CLOSURE_DEPARTMENTS_READS;
      delete process.env.DRIZZLE_CLOSURE_DEPARTMENTS_READS_TENANTS;
      const prisma = makePrisma();
      const { database, withTenant, readTenantPipelined } =
        makeDatabase([rawRow]);
      const moduleRef = await Test.createTestingModule({
        imports: [prismaStubModule(prisma), DepartmentsModule],
      })
        .overrideProvider(DATABASE_SERVICE)
        .useValue(database)
        .compile();
      try {
        const service = moduleRef.get(DepartmentsService);
        await expect(
          inTenant(() => service.findOne('dept-1')),
        ).resolves.toEqual(rawRow);
        expect(readTenantPipelined).toHaveBeenCalledTimes(1);
        expect(withTenant).not.toHaveBeenCalled();
        expect(prisma.department.findFirst).not.toHaveBeenCalled();
      } finally {
        await moduleRef.close();
      }
    });
  });
});
