import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { EmployeesService } from '../employees.service';
import {
  EmployeesEmployeeExistenceDrizzleRepository,
  selectEmployeesEmployeeExistence,
} from '../employees-employee-existence-drizzle.repository';

/**
 * Packet54-B unit: 'employees.employee-existence'
 * selection + SQL shape + ensureEmployeeExists parity.
 * Flag OFF / context-less = Prisma; enabled-but-unwired
 * throws; id-only select (no personal/salary/bank column
 * ever selected), tenant_id = $1, read-only tx. Real-DB
 * equivalence + isolation is the packet54b golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const KEY = 'employees.employee-existence';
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

function makeDatabase(existing: string | null) {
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
          if (sql.includes('FROM "Employee"'))
            return existing && params?.[1] === existing
              ? [{ id: existing }]
              : [];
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

function prismaFake(existing: string | null) {
  const findFirst = jest.fn(async (args: { where: { id: string } }) =>
    existing && args.where.id === existing ? { id: existing } : null,
  );
  return { prisma: { employee: { findFirst } }, findFirst };
}

function service(
  prisma: unknown,
  database: unknown,
  on: boolean,
): EmployeesService {
  return new EmployeesService(
    prisma as never,
    undefined,
    database as never,
    flags(on),
  );
}

// ensureEmployeeExists is private; exercised directly
// (packet53b precedent) — its listBankAccounts /
// createBankAccount callers are covered by
// employees.service.spec.ts on the Prisma path.
const ensure = (svc: EmployeesService, id: string) =>
  (
    svc as never as {
      ensureEmployeeExists: (id: string) => Promise<{ id: string }>;
    }
  ).ensureEmployeeExists(id);

const outcome = async (p: Promise<{ id: string }>): Promise<string> => {
  try {
    return `ok:${(await p).id}`;
  } catch (err) {
    return `err:${(err as Error).message}`;
  }
};

describe('packet54-B employee-existence selector', () => {
  it('flag OFF / unwired flags = Prisma (null), even in context', () => {
    const { database } = makeDatabase('emp-1');
    const repo = new EmployeesEmployeeExistenceDrizzleRepository(
      database as never,
    );
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectEmployeesEmployeeExistence(flags(false), repo)).toBeNull();
      expect(selectEmployeesEmployeeExistence(undefined, repo)).toBeNull();
    });
  });

  it('context-less stays Prisma even with flag ON', () => {
    const { database } = makeDatabase('emp-1');
    const repo = new EmployeesEmployeeExistenceDrizzleRepository(
      database as never,
    );
    expect(selectEmployeesEmployeeExistence(flags(true), repo)).toBeNull();
  });

  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { database } = makeDatabase('emp-1');
    const repo = new EmployeesEmployeeExistenceDrizzleRepository(
      database as never,
    );
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectEmployeesEmployeeExistence(flags(true), repo)).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
      expect(() =>
        selectEmployeesEmployeeExistence(flags(true), undefined),
      ).toThrow(/employees\.employee-existence.*not wired/);
    });
  });
});

describe('packet54-B employee-existence SQL shape', () => {
  it('id only, tenant_id=$1, id=$2, read-only', async () => {
    const { database, calls, options } = makeDatabase('emp-1');
    const repo = new EmployeesEmployeeExistenceDrizzleRepository(
      database as never,
    );
    await expect(repo.findEmployeeId(TENANT, 'emp-1')).resolves.toEqual({
      id: 'emp-1',
    });
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('SELECT id FROM "Employee"');
    expect(calls[0].sql).toContain('WHERE tenant_id = $1 AND id = $2');
    for (const col of [
      'betterAuthUserId',
      'employeeId',
      'salary',
      'nidNumber',
      'bankAccount',
      'createdAt',
      'updatedAt',
    ])
      expect(calls[0].sql).not.toContain(col);
    expect(calls[0].params).toEqual([TENANT, 'emp-1']);
  });

  it('missing row maps null', async () => {
    const { database } = makeDatabase(null);
    const repo = new EmployeesEmployeeExistenceDrizzleRepository(
      database as never,
    );
    await expect(repo.findEmployeeId(TENANT, 'ghost')).resolves.toBeNull();
  });
});

describe('packet54-B ensureEmployeeExists parity', () => {
  it.each(['emp-1', null] as const)(
    'existing=%s: hit and ghost twin parity',
    async (existing) => {
      for (const id of ['emp-1', 'ghost']) {
        const { prisma, findFirst } = prismaFake(existing);
        const off = service(prisma, undefined, false);
        const a = await outcome(inTenant(() => ensure(off, id)));
        expect(findFirst).toHaveBeenCalledTimes(1);
        expect(findFirst).toHaveBeenCalledWith({
          where: { id },
          select: { id: true },
        });

        const { database, calls } = makeDatabase(existing);
        const on = service(boomPrisma, database, true);
        const b = await outcome(inTenant(() => ensure(on, id)));
        expect(b).toBe(a);
        expect(calls).toHaveLength(1);
        expect(calls[0].params).toEqual([TENANT, id]);
      }
    },
  );

  it('pinned 404 message on the Drizzle path', async () => {
    const { database } = makeDatabase(null);
    const on = service(boomPrisma, database, true);
    await expect(inTenant(() => ensure(on, 'ghost'))).rejects.toThrow(
      'Employee not found',
    );
  });

  it('context-less flag ON stays Prisma', async () => {
    const { prisma, findFirst } = prismaFake('emp-1');
    const svc = service(prisma, undefined, true);
    await expect(ensure(svc, 'emp-1')).resolves.toEqual({ id: 'emp-1' });
    expect(findFirst).toHaveBeenCalledTimes(1);
  });

  it('flag ON in context but unwired throws, Prisma untouched', async () => {
    const { prisma, findFirst } = prismaFake('emp-1');
    const svc = service(prisma, undefined, true);
    await expect(inTenant(() => ensure(svc, 'emp-1'))).rejects.toThrow(
      /employees\.employee-existence.*not wired/,
    );
    expect(findFirst).not.toHaveBeenCalled();
  });
});
