import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { HrLedgersService } from '../hr-ledgers.service';
import {
  HrLedgersEmployeeExistenceDrizzleRepository,
  selectHrLedgersEmployeeExistence,
} from '../hr-ledgers-employee-existence-drizzle.repository';

/**
 * Packet57-B unit: 'hr-ledgers.employee-existence'
 * selection + SQL shape + ensureEmployee parity. Flag OFF /
 * context-less = Prisma; enabled-but-unwired throws; id-only
 * select (existence is the only consumed outcome — all
 * callers discard the return), tenant_id = $1, read-only
 * tx. Real-DB equivalence + isolation is the packet58b
 * golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const KEY = 'hr-ledgers.employee-existence';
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
          if (sql.includes('FROM "Employee"')) {
            return params?.[1] === 'emp-1' ? [{ id: 'emp-1' }] : [];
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
  // Full Prisma row shape; callers consume existence only.
  const findFirst = jest.fn(async (args: { where: { id: string } }) =>
    args.where.id === 'emp-1'
      ? {
          id: 'emp-1',
          betterAuthUserId: 'central-1',
          employeeId: 'EMP-1',
          salary: '50000.00',
          bankAccountNo: 'secret-acct',
          nidNumber: 'secret-nid',
        }
      : null,
  );
  return { prisma: { employee: { findFirst } }, findFirst };
}

function service(
  prisma: unknown,
  database: unknown,
  on: boolean,
): HrLedgersService {
  return new HrLedgersService(prisma as never, database as never, flags(on));
}

// ensureEmployee is private; exercised directly (packet56b
// precedent) — its createEarning/createDeduction
// callers are covered by hr-ledgers.service.spec.ts on the
// Prisma path.
const ensure = (svc: HrLedgersService, id: string) =>
  (
    svc as never as {
      ensureEmployee: (id: string) => Promise<{ id: string }>;
    }
  ).ensureEmployee(id);

const outcome = async (p: Promise<{ id: string }>): Promise<string> => {
  try {
    const row = await p;
    return `ok:${row.id}`;
  } catch (err) {
    return `err:${(err as Error).message}`;
  }
};

describe('packet58-B employee-existence selector', () => {
  it('flag OFF / unwired flags = Prisma (null), even in context', () => {
    const { database } = makeDatabase();
    const repo = new HrLedgersEmployeeExistenceDrizzleRepository(
      database as never,
    );
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectHrLedgersEmployeeExistence(flags(false), repo)).toBeNull();
      expect(selectHrLedgersEmployeeExistence(undefined, repo)).toBeNull();
    });
  });

  it('context-less stays Prisma even with flag ON', () => {
    const { database } = makeDatabase();
    const repo = new HrLedgersEmployeeExistenceDrizzleRepository(
      database as never,
    );
    expect(selectHrLedgersEmployeeExistence(flags(true), repo)).toBeNull();
  });

  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { database } = makeDatabase();
    const repo = new HrLedgersEmployeeExistenceDrizzleRepository(
      database as never,
    );
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectHrLedgersEmployeeExistence(flags(true), repo)).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
      expect(() =>
        selectHrLedgersEmployeeExistence(flags(true), undefined),
      ).toThrow(/hr-ledgers\.employee-existence.*not wired/);
    });
  });
});

describe('packet58-B employee-existence SQL shape', () => {
  it('id only, tenant_id=$1, id=$2, read-only, no sensitive columns', async () => {
    const { database, calls, options } = makeDatabase();
    const repo = new HrLedgersEmployeeExistenceDrizzleRepository(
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
      'bankAccountNo',
      'bankName',
      'nidNumber',
      'dateOfBirth',
      'presentAddress',
      'permanentAddress',
      'emergencyContact',
      'notes',
      'createdAt',
      'updatedAt',
    ])
      expect(calls[0].sql).not.toContain(col);
    expect(calls[0].params).toEqual([TENANT, 'emp-1']);
  });

  it('missing row maps null', async () => {
    const { database } = makeDatabase();
    const repo = new HrLedgersEmployeeExistenceDrizzleRepository(
      database as never,
    );
    await expect(repo.findEmployeeId(TENANT, 'ghost')).resolves.toBeNull();
  });
});

describe('packet58-B ensureEmployee parity', () => {
  it.each(['emp-1', 'ghost'])(
    'id=%s: hit/ghost twin parity',
    async (id) => {
      const { prisma, findFirst } = prismaFake();
      const off = service(prisma, undefined, false);
      const a = await outcome(inTenant(() => ensure(off, id)));
      expect(findFirst).toHaveBeenCalledTimes(1);
      expect(findFirst).toHaveBeenCalledWith({
        where: { id },
        select: { id: true }, // packet59-G shadow projection
      });

      const { database, calls } = makeDatabase();
      const on = service(boomPrisma, database, true);
      const b = await outcome(inTenant(() => ensure(on, id)));
      expect(b).toBe(a);
      expect(calls).toHaveLength(1);
      expect(calls[0].params).toEqual([TENANT, id]);
    },
  );

  it('pinned 404 message on the Drizzle path', async () => {
    const { database } = makeDatabase();
    const on = service(boomPrisma, database, true);
    await expect(inTenant(() => ensure(on, 'ghost'))).rejects.toThrow(
      'Employee not found',
    );
  });

  it('context-less flag ON stays Prisma', async () => {
    const { prisma, findFirst } = prismaFake();
    const svc = service(prisma, undefined, true);
    await expect(ensure(svc, 'emp-1')).resolves.toMatchObject({
      id: 'emp-1',
    });
    expect(findFirst).toHaveBeenCalledTimes(1);
  });

  it('flag ON in context but unwired throws, Prisma untouched', async () => {
    const { prisma, findFirst } = prismaFake();
    const svc = service(prisma, undefined, true);
    await expect(inTenant(() => ensure(svc, 'emp-1'))).rejects.toThrow(
      /hr-ledgers\.employee-existence.*not wired/,
    );
    expect(findFirst).not.toHaveBeenCalled();
  });
});
