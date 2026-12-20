import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { JobPostingsService } from '../job-postings.service';
import {
  JobPostingsDepartmentDesignationExistenceDrizzleRepository,
  selectJobPostingsDepartmentDesignationExistence,
} from '../job-postings-department-designation-existence-drizzle.repository';

/**
 * Packet59-B unit: 'job-postings.department-designation-
 * existence' selection + SQL shape +
 * assertDepartmentAndDesignation parity. Flag OFF /
 * context-less = Prisma; enabled-but-unwired throws;
 * id-only select (existence is the only consumed outcome,
 * Prisma already selects id only), tenant_id = $1,
 * read-only tx, department short-circuits designation.
 * Real-DB equivalence + isolation is the packet59b golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const KEY = 'job-postings.department-designation-existence';
const REGISTRY = {
  [KEY]: { owner: 'drizzle-migration', description: 't', expiry: 't' },
};
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: KEY }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT, slug: 't' }, fn);

function makeDatabase() {
  const calls: { sql: string; params?: unknown[] }[] = [];
  const options: unknown[] = [];
  const database = {
    withTenant: async (
      _tenantId: string,
      fn: (tx: {
        query: (sql: string, params?: unknown[]) => Promise<unknown[]>;
      }) => Promise<unknown>,
      opts?: unknown,
    ) => {
      options.push(opts);
      return fn({
        query: async (sql: string, params?: unknown[]) => {
          calls.push({ sql, params });
          if (sql.includes('FROM "Department"')) {
            return params?.[1] === 'dept-1' ? [{ id: 'dept-1' }] : [];
          }
          if (sql.includes('FROM "Designation"')) {
            return params?.[1] === 'des-1' ? [{ id: 'des-1' }] : [];
          }
          throw new Error(`unexpected SQL: ${sql}`);
        },
      });
    },
  };
  return { database, calls, options };
}

const boomPrisma = new Proxy(
  {},
  {
    get: () => {
      throw new Error('Prisma must not be touched on the Drizzle path');
    },
  },
) as never;

function prismaFake() {
  const deptFindFirst = jest.fn(
    async (args: { where: { id: string }; select: { id: true } }) =>
      args.where.id === 'dept-1' ? { id: 'dept-1' } : null,
  );
  const desFindFirst = jest.fn(
    async (args: { where: { id: string }; select: { id: true } }) =>
      args.where.id === 'des-1' ? { id: 'des-1' } : null,
  );
  return {
    prisma: {
      department: { findFirst: deptFindFirst },
      designation: { findFirst: desFindFirst },
    },
    deptFindFirst,
    desFindFirst,
  };
}

function service(
  prisma: unknown,
  database: unknown,
  on: boolean,
): JobPostingsService {
  return new JobPostingsService(
    prisma as never,
    { canUse: () => true } as never,
    database as never,
    flags(on),
  );
}

// assertDepartmentAndDesignation is private; exercised
// directly (packet58b precedent) — its create/update
// callers are covered by job-postings.service.spec.ts on
// the Prisma path.
const assertGate = (
  svc: JobPostingsService,
  departmentId?: string | null,
  designationId?: string | null,
) =>
  (
    svc as never as {
      assertDepartmentAndDesignation: (
        d?: string | null,
        e?: string | null,
      ) => Promise<void>;
    }
  ).assertDepartmentAndDesignation(departmentId, designationId);

const outcome = async (p: Promise<void>): Promise<string> => {
  try {
    await p;
    return 'ok';
  } catch (err) {
    return `err:${(err as Error).message}`;
  }
};

describe('packet59-B department-designation-existence selector', () => {
  it('flag OFF / unwired flags = Prisma (null), even in context', () => {
    const { database } = makeDatabase();
    const repo = new JobPostingsDepartmentDesignationExistenceDrizzleRepository(
      database as never,
    );
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(
        selectJobPostingsDepartmentDesignationExistence(flags(false), repo),
      ).toBeNull();
      expect(
        selectJobPostingsDepartmentDesignationExistence(undefined, repo),
      ).toBeNull();
    });
  });

  it('context-less stays Prisma even with flag ON', () => {
    const { database } = makeDatabase();
    const repo = new JobPostingsDepartmentDesignationExistenceDrizzleRepository(
      database as never,
    );
    expect(
      selectJobPostingsDepartmentDesignationExistence(flags(true), repo),
    ).toBeNull();
  });

  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { database } = makeDatabase();
    const repo = new JobPostingsDepartmentDesignationExistenceDrizzleRepository(
      database as never,
    );
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(
        selectJobPostingsDepartmentDesignationExistence(flags(true), repo),
      ).toEqual({ repository: repo, tenantId: TENANT });
      expect(() =>
        selectJobPostingsDepartmentDesignationExistence(flags(true), undefined),
      ).toThrow(/job-postings\.department-designation-existence.*not wired/);
    });
  });
});

describe('packet59-B department-designation-existence SQL shape', () => {
  it('department: id only, tenant_id=$1, id=$2, read-only, no other columns', async () => {
    const { database, calls, options } = makeDatabase();
    const repo = new JobPostingsDepartmentDesignationExistenceDrizzleRepository(
      database as never,
    );
    await expect(repo.findDepartmentId(TENANT, 'dept-1')).resolves.toEqual({
      id: 'dept-1',
    });
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('SELECT id FROM "Department"');
    expect(calls[0].sql).toContain('WHERE tenant_id = $1 AND id = $2');
    for (const col of [
      'name',
      'slug',
      'description',
      'isActive',
      'createdAt',
      'updatedAt',
    ])
      expect(calls[0].sql).not.toContain(col);
    expect(calls[0].params).toEqual([TENANT, 'dept-1']);
  });

  it('designation: id only, tenant_id=$1, id=$2, read-only, no other columns', async () => {
    const { database, calls, options } = makeDatabase();
    const repo = new JobPostingsDepartmentDesignationExistenceDrizzleRepository(
      database as never,
    );
    await expect(repo.findDesignationId(TENANT, 'des-1')).resolves.toEqual({
      id: 'des-1',
    });
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('SELECT id FROM "Designation"');
    expect(calls[0].sql).toContain('WHERE tenant_id = $1 AND id = $2');
    for (const col of ['name', 'slug', 'level', 'isActive', 'createdAt'])
      expect(calls[0].sql).not.toContain(col);
    expect(calls[0].params).toEqual([TENANT, 'des-1']);
  });

  it('missing rows map null', async () => {
    const { database } = makeDatabase();
    const repo = new JobPostingsDepartmentDesignationExistenceDrizzleRepository(
      database as never,
    );
    await expect(repo.findDepartmentId(TENANT, 'ghost')).resolves.toBeNull();
    await expect(repo.findDesignationId(TENANT, 'ghost')).resolves.toBeNull();
  });
});

describe('packet59-B assertDepartmentAndDesignation parity', () => {
  it.each([
    ['dept-1', 'des-1', 'ok', 2],
    ['ghost', 'des-1', 'err:Department not found', 1],
    ['dept-1', 'ghost', 'err:Designation not found', 2],
    ['ghost', 'ghost', 'err:Department not found', 1],
    [undefined, 'des-1', 'ok', 1],
    ['dept-1', null, 'ok', 1],
    ['', '', 'ok', 0],
    [null, undefined, 'ok', 0],
  ] as const)(
    'dept=%s des=%s -> %s (queries=%s, short-circuit parity)',
    async (deptId, desId, expected, queryCount) => {
      const { prisma, deptFindFirst, desFindFirst } = prismaFake();
      const off = service(prisma, undefined, false);
      const a = await outcome(inTenant(() => assertGate(off, deptId, desId)));
      expect(a).toBe(expected);
      expect(
        deptFindFirst.mock.calls.length + desFindFirst.mock.calls.length,
      ).toBe(queryCount);
      if (deptId)
        expect(deptFindFirst).toHaveBeenCalledWith({
          where: { id: deptId },
          select: { id: true },
        });

      const { database, calls } = makeDatabase();
      const on = service(boomPrisma, database, true);
      const b = await outcome(inTenant(() => assertGate(on, deptId, desId)));
      expect(b).toBe(a);
      expect(calls).toHaveLength(queryCount);
      for (const call of calls) expect(call.params?.[0]).toBe(TENANT);
    },
  );

  it('context-less flag ON stays Prisma', async () => {
    const { prisma, deptFindFirst, desFindFirst } = prismaFake();
    const svc = service(prisma, undefined, true);
    await expect(assertGate(svc, 'dept-1', 'des-1')).resolves.toBeUndefined();
    expect(deptFindFirst).toHaveBeenCalledTimes(1);
    expect(desFindFirst).toHaveBeenCalledTimes(1);
  });

  it('flag ON in context but unwired throws, Prisma untouched', async () => {
    const { prisma, deptFindFirst } = prismaFake();
    const svc = service(prisma, undefined, true);
    await expect(inTenant(() => assertGate(svc, 'dept-1'))).rejects.toThrow(
      /job-postings\.department-designation-existence.*not wired/,
    );
    expect(deptFindFirst).not.toHaveBeenCalled();
  });

  it('id-less gate is a no-op even flag ON unwired in context', async () => {
    const { prisma, deptFindFirst, desFindFirst } = prismaFake();
    const svc = service(prisma, undefined, true);
    await expect(
      inTenant(() => assertGate(svc, undefined, null)),
    ).resolves.toBeUndefined();
    expect(deptFindFirst).not.toHaveBeenCalled();
    expect(desFindFirst).not.toHaveBeenCalled();
  });
});
