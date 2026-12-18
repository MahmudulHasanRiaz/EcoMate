import {
  ForbiddenException,
  Global,
  Module,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { PrismaService } from '../../prisma/prisma.service';
import { DesignationsModule } from '../designations.module';
import { designation } from '../../database/schema/designation';
import { DATABASE_SERVICE } from '../../database/database.module';
import { CLOSURE_FLAGS, ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { DesignationsService } from '../designations.service';
import { mapDesignationRow } from '../designations-drizzle.repository';

/**
 * Dual-path read tests (T2-prep, departments pattern). Selection goes
 * through the closure-flag system only ('designations.reads'); these
 * tests build a real ClosureFlagsService from env objects so the
 * matrix below is the production selection logic, not a stub of it.
 *
 * 'designations.reads' is registered in the shipped registry;
 * enabled-path tests pass an injected registry containing the key,
 * while the default-off tests use the real shipped registry and
 * prove fail-to-Prisma. Fakes only for Prisma/DatabaseService: these prove
 * flag selection, SQL/parameter shape and row mapping logic — they
 * are NOT golden/equivalence proof against a real DB (DEC-22), which
 * must pass on staging before the flag is turned on anywhere.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

const rawRow = {
  tenantId: TENANT_ID,
  id: 'desig-1',
  name: 'Developer',
  slug: 'developer',
  level: 1,
  isActive: true,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
};

function makePrisma() {
  return {
    designation: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-row' }]),
      findFirst: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      create: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      update: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      delete: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
    },
    employee: { count: jest.fn().mockResolvedValue(0) },
  };
}

/** Fake DatabaseService: records withTenant args, serves canned rows. */
function makeDatabase(rows: Record<string, unknown>[] = [rawRow]) {
  const query = jest.fn(
    async (_text: string, _params?: unknown[], _options?: unknown) => rows,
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

/** Injected registry containing the key (also in the shipped registry). */
const REGISTERED = {
  'designations.reads': {
    owner: 'drizzle-migration',
    description:
      'Designations module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the designations Prisma read path at L3.',
  },
  // packet16-J: known but never enabled here — writes stay Prisma.
  'designations.writes': {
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

/** Master on + closure enabled via the DRIZZLE_CLOSURES list. */
function listEnabledFlags(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'designations.reads',
  });
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

describe('designation schema matches the live table', () => {
  it('table and column names are exact (baseline migration)', () => {
    const config = getTableConfig(designation);
    expect(config.name).toBe('Designation');
    expect(config.columns.map((c) => c.name)).toEqual([
      'tenant_id',
      'id',
      'name',
      'slug',
      'level',
      'isActive',
      'createdAt',
      'updatedAt',
    ]);
    expect(config.columns.map((c) => c.notNull)).toEqual([
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
    ]);
  });
});

describe('mapDesignationRow', () => {
  it('returns the Prisma shape: tenantId naming, key order, Date objects', () => {
    const mapped = mapDesignationRow({ ...rawRow });
    expect(Object.keys(mapped)).toEqual([
      'tenantId',
      'id',
      'name',
      'slug',
      'level',
      'isActive',
      'createdAt',
      'updatedAt',
    ]);
    expect(mapped).toEqual(rawRow);
    expect(mapped.createdAt).toBeInstanceOf(Date);
    expect(mapped.updatedAt).toBeInstanceOf(Date);
    expect(mapped.level).toBe(1);
  });

  it('normalises string timestamps to Date', () => {
    const mapped = mapDesignationRow({
      ...rawRow,
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-02T11:30:00.000Z',
    });
    expect(mapped.createdAt).toEqual(new Date('2026-12-01T10:00:00.000Z'));
    expect(mapped.updatedAt).toEqual(new Date('2026-12-02T11:30:00.000Z'));
  });
});

describe('DesignationsService closure-flag read selection', () => {
  it('registered key (real shipped registry), default off: fails to Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    // No registry override and no env enablement: the registered key
    // stays off and the service serves Prisma, never Drizzle.
    const flags = new ClosureFlagsService({
      env: {} as NodeJS.ProcessEnv,
      auditLog: () => {},
      warnLog: () => {},
    });
    const service = new DesignationsService(
      prisma as never,
      database as never,
      flags,
    );
    await expect(inTenant(() => service.findAll())).resolves.toEqual([
      { id: 'prisma-row' },
    ]);
    await expect(inTenant(() => service.findOne('desig-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('registered key in production env config: default off = Prisma, no unknown-key warning', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const warnings: string[] = [];
    const flags = new ClosureFlagsService({
      env: {
        NODE_ENV: 'production',
        DRIZZLE_DATABASE_ENABLED: 'true',
      } as NodeJS.ProcessEnv,
      auditLog: () => {},
      warnLog: (line) => warnings.push(line),
    });
    const service = new DesignationsService(
      prisma as never,
      database as never,
      flags,
    );
    await expect(inTenant(() => service.findOne('desig-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(warnings.some((w) => w.includes('designations.reads'))).toBe(false);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('default off: findAll/findOne stay on Prisma, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new DesignationsService(
      prisma as never,
      database as never,
      makeFlags({}),
    );

    await expect(service.findAll()).resolves.toEqual([{ id: 'prisma-row' }]);
    expect(prisma.designation.findMany).toHaveBeenCalledWith({
      orderBy: { level: 'asc' },
    });
    await expect(service.findOne('desig-1')).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags unwired: Prisma path (fail-to-Prisma), database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new DesignationsService(prisma as never, database as never);
    await expect(service.findOne('desig-1')).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags and DatabaseService unwired: Prisma path still works', async () => {
    const prisma = makePrisma();
    const service = new DesignationsService(prisma as never);
    await expect(service.findOne('desig-1')).resolves.toEqual({
      id: 'prisma-row',
    });
  });

  it('master off: list entry alone never enables Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new DesignationsService(
      prisma as never,
      database as never,
      makeFlags({ DRIZZLE_CLOSURES: 'designations.reads' }),
    );
    await expect(inTenant(() => service.findOne('desig-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('master off: per-closure override alone never enables Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new DesignationsService(
      prisma as never,
      database as never,
      makeFlags({ DRIZZLE_CLOSURE_DESIGNATIONS_READS: 'true' }),
    );
    await expect(inTenant(() => service.findOne('desig-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('list enable: findAll runs tenant-scoped pure SQL, bare array shape unchanged', async () => {
    const prisma = makePrisma();
    const { database, withTenant, readTenantPipelined, query } =
      makeDatabase([rawRow]);
    const service = new DesignationsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    const result = await inTenant(() => service.findAll());

    expect(readTenantPipelined).toHaveBeenCalledTimes(1);
    expect(readTenantPipelined.mock.calls[0][0]).toBe(TENANT_ID);
    expect(withTenant).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "Designation" d');
    expect(sql).toContain('d.tenant_id AS "tenantId"');
    expect(sql).toContain(`(d."createdAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain('WHERE d.tenant_id = $1');
    expect(sql).toContain('ORDER BY d.level ASC, d.id ASC');
    expect(sql).not.toContain('LIMIT');
    expect(params).toEqual([TENANT_ID]);
    expect(query.mock.calls[0][2]).toEqual({
      preparedName: 'designations_find_all_v1',
    });

    // No pagination/meta is invented: the Prisma path returns the
    // bare array and so does the Drizzle path.
    expect(result).toEqual([rawRow]);
    expect(prisma.designation.findMany).not.toHaveBeenCalled();
  });

  it('override true (no list entry): findOne returns the mapped row, Prisma untouched', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([rawRow]);
    const service = new DesignationsService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURE_DESIGNATIONS_READS: 'true',
      }),
    );

    const result = await inTenant(() => service.findOne('desig-1'));

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('WHERE d.tenant_id = $1 AND d.id = $2 LIMIT 1');
    expect(params).toEqual([TENANT_ID, 'desig-1']);
    expect(query.mock.calls[0][2]).toEqual({
      preparedName: 'designations_find_one_v1',
    });
    expect(result).toEqual(rawRow);
    expect(prisma.designation.findFirst).not.toHaveBeenCalled();
  });

  it('override false beats list entry: Prisma path (rollback lever)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new DesignationsService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'designations.reads',
        DRIZZLE_CLOSURE_DESIGNATIONS_READS: 'false',
      }),
    );
    await expect(inTenant(() => service.findOne('desig-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort match: listed tenant reads via Drizzle', async () => {
    const prisma = makePrisma();
    const { database, readTenantPipelined } = makeDatabase([rawRow]);
    const service = new DesignationsService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'designations.reads',
        DRIZZLE_CLOSURE_DESIGNATIONS_READS_TENANTS: `${OTHER_TENANT_ID},${TENANT_ID}`,
      }),
    );
    await expect(inTenant(() => service.findOne('desig-1'))).resolves.toEqual(
      rawRow,
    );
    expect(readTenantPipelined).toHaveBeenCalledTimes(1);
    expect(prisma.designation.findFirst).not.toHaveBeenCalled();
  });

  it('cohort mismatch: unlisted tenant stays on Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new DesignationsService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'designations.reads',
        DRIZZLE_CLOSURE_DESIGNATIONS_READS_TENANTS: OTHER_TENANT_ID,
      }),
    );
    await expect(inTenant(() => service.findOne('desig-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort configured but no tenant context: Prisma (membership unproven)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new DesignationsService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'designations.reads',
        DRIZZLE_CLOSURE_DESIGNATIONS_READS_TENANTS: TENANT_ID,
      }),
    );
    await expect(service.findOne('desig-1')).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled but DatabaseService not wired: throws, no silent Prisma fallback', async () => {
    const prisma = makePrisma();
    const service = new DesignationsService(
      prisma as never,
      undefined,
      listEnabledFlags(),
    );
    await expect(inTenant(() => service.findAll())).rejects.toThrow(
      /not wired into DesignationsModule/,
    );
    await expect(inTenant(() => service.findOne('desig-1'))).rejects.toThrow(
      /not wired into DesignationsModule/,
    );
    expect(prisma.designation.findMany).not.toHaveBeenCalled();
    expect(prisma.designation.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: findOne missing row throws the identical 404', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase([]);
    const service = new DesignationsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    await expect(inTenant(() => service.findOne('nope'))).rejects.toThrow(
      NotFoundException,
    );
    await expect(inTenant(() => service.findOne('nope'))).rejects.toThrow(
      'Designation not found',
    );
    expect(prisma.designation.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: Drizzle error surfaces, never falls back to Prisma', async () => {
    const prisma = makePrisma();
    const boom = new Error('connection refused');
    const database = {
      withTenant: jest.fn().mockRejectedValue(boom),
      readTenantPipelined: jest.fn().mockRejectedValue(boom),
    };
    const service = new DesignationsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    await expect(inTenant(() => service.findAll())).rejects.toBe(boom);
    await expect(inTenant(() => service.findOne('desig-1'))).rejects.toBe(boom);
    expect(prisma.designation.findMany).not.toHaveBeenCalled();
    expect(prisma.designation.findFirst).not.toHaveBeenCalled();
  });

  it('enabled without tenant context: fails before any query', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new DesignationsService(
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
    expect(prisma.designation.findMany).not.toHaveBeenCalled();
  });

  it('enabled: writes stay on Prisma; remove inherits only the flipped existence check', async () => {
    const prisma = makePrisma();
    prisma.designation.findFirst.mockResolvedValue(null);
    const { database, withTenant, readTenantPipelined } =
      makeDatabase([rawRow]);
    const service = new DesignationsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    await inTenant(() => service.create({ name: 'Sales', level: 2 }));
    expect(prisma.designation.create).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();

    await expect(inTenant(() => service.remove('desig-1'))).resolves.toEqual({
      message: 'Deleted',
    });
    expect(readTenantPipelined).toHaveBeenCalledTimes(1);
    expect(prisma.employee.count).toHaveBeenCalledWith({
      where: { designationId: 'desig-1' },
    });
    expect(prisma.designation.delete).toHaveBeenCalledWith({
      where: { id: 'desig-1' },
    });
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
      delete process.env.DRIZZLE_CLOSURE_DESIGNATIONS_READS;
      const prisma = makePrisma();
      const moduleRef = await Test.createTestingModule({
        imports: [prismaStubModule(prisma), DesignationsModule],
      }).compile();
      try {
        const service = moduleRef.get(DesignationsService);
        await expect(service.findOne('desig-1')).resolves.toEqual({
          id: 'prisma-row',
        });
        expect(prisma.designation.findFirst).toHaveBeenCalledTimes(1);
      } finally {
        await moduleRef.close();
      }
    });

    it('wired flags + database providers reach the service', async () => {
      const prisma = makePrisma();
      const { database, readTenantPipelined } = makeDatabase([rawRow]);
      const moduleRef = await Test.createTestingModule({
        imports: [prismaStubModule(prisma), DesignationsModule],
      })
        .overrideProvider(DATABASE_SERVICE)
        .useValue(database)
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(listEnabledFlags())
        .compile();
      try {
        const service = moduleRef.get(DesignationsService);
        await expect(
          inTenant(() => service.findOne('desig-1')),
        ).resolves.toEqual(rawRow);
        expect(readTenantPipelined).toHaveBeenCalledTimes(1);
        expect(prisma.designation.findFirst).not.toHaveBeenCalled();
      } finally {
        await moduleRef.close();
      }
    });
  });
});
