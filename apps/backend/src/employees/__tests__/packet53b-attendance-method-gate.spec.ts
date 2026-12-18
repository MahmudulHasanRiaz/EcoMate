import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { EmployeesService } from '../employees.service';
import {
  EmployeesAttendanceMethodGateDrizzleRepository,
  selectEmployeesAttendanceMethodGate,
} from '../employees-attendance-method-gate-drizzle.repository';

/**
 * Packet53-B unit: 'employees.attendance-method-gate'
 * selection + SQL shape + validateAttendanceMethod parity.
 * Flag OFF / context-less = Prisma; enabled-but-unwired
 * throws; mode-only select (updatedById/timestamps never
 * selected), tenant_id = $1, read-only tx. Real-DB
 * equivalence + isolation is the packet53b golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const KEY = 'employees.attendance-method-gate';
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

function makeDatabase(mode: string | null) {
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
          if (sql.includes('FROM "AttendanceSettings"'))
            return mode ? [{ mode }] : [];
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

function prismaFake(mode: string | null) {
  const findFirst = jest.fn(async () =>
    mode
      ? {
          tenantId: TENANT,
          id: 'global',
          mode,
          updatedById: 'user-1',
          createdAt: new Date(),
          updatedAt: new Date(),
        }
      : null,
  );
  return { prisma: { attendanceSettings: { findFirst } }, findFirst };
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

// validateAttendanceMethod is private; exercised directly
// (packet34a golden precedent) — create/update callers are
// covered by employees.service.spec.ts on the Prisma path.
const validate = (svc: EmployeesService, method?: string) =>
  (
    svc as never as { validateAttendanceMethod: (m?: string) => Promise<void> }
  ).validateAttendanceMethod(method);

const outcome = async (p: Promise<void>): Promise<string> => {
  try {
    await p;
    return 'ok';
  } catch (err) {
    return `err:${(err as Error).message}`;
  }
};

describe('packet53-B attendance-method-gate selector', () => {
  it('flag OFF / unwired flags = Prisma (null), even in context', () => {
    const { database } = makeDatabase('APP');
    const repo = new EmployeesAttendanceMethodGateDrizzleRepository(
      database as never,
    );
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(
        selectEmployeesAttendanceMethodGate(flags(false), repo),
      ).toBeNull();
      expect(selectEmployeesAttendanceMethodGate(undefined, repo)).toBeNull();
    });
  });

  it('context-less stays Prisma even with flag ON', () => {
    const { database } = makeDatabase('APP');
    const repo = new EmployeesAttendanceMethodGateDrizzleRepository(
      database as never,
    );
    expect(selectEmployeesAttendanceMethodGate(flags(true), repo)).toBeNull();
  });

  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { database } = makeDatabase('APP');
    const repo = new EmployeesAttendanceMethodGateDrizzleRepository(
      database as never,
    );
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectEmployeesAttendanceMethodGate(flags(true), repo)).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
      expect(() =>
        selectEmployeesAttendanceMethodGate(flags(true), undefined),
      ).toThrow(/employees\.attendance-method-gate.*not wired/);
    });
  });
});

describe('packet53-B attendance-method-gate SQL shape', () => {
  it('mode only, tenant_id=$1, id=$2 global, read-only', async () => {
    const { database, calls, options } = makeDatabase('MACHINE');
    const repo = new EmployeesAttendanceMethodGateDrizzleRepository(
      database as never,
    );
    await expect(repo.findMode(TENANT)).resolves.toEqual({
      mode: 'MACHINE',
    });
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('SELECT mode FROM "AttendanceSettings"');
    expect(calls[0].sql).toContain('WHERE tenant_id = $1 AND id = $2');
    for (const col of ['updatedById', 'createdAt', 'updatedAt'])
      expect(calls[0].sql).not.toContain(col);
    expect(calls[0].params).toEqual([TENANT, 'global']);
  });

  it('missing row maps null', async () => {
    const { database } = makeDatabase(null);
    const repo = new EmployeesAttendanceMethodGateDrizzleRepository(
      database as never,
    );
    await expect(repo.findMode(TENANT)).resolves.toBeNull();
  });
});

describe('packet53-B validateAttendanceMethod parity', () => {
  const modes = [null, 'APP', 'MACHINE', 'BOTH'] as const;
  const methods = ['APP', 'MACHINE', 'NONE', undefined] as const;

  it.each(modes)('mode %s: all methods twin parity', async (mode) => {
    for (const method of methods) {
      const { prisma, findFirst } = prismaFake(mode);
      const off = service(prisma, undefined, false);
      const a = await outcome(inTenant(() => validate(off, method)));
      // Method absent short-circuits before any read, both paths.
      expect(findFirst).toHaveBeenCalledTimes(method ? 1 : 0);
      if (method)
        expect(findFirst).toHaveBeenCalledWith({ where: { id: 'global' } });

      const { database, calls } = makeDatabase(mode);
      const on = service(boomPrisma, database, true);
      const b = await outcome(inTenant(() => validate(on, method)));
      expect(b).toBe(a);
      expect(calls).toHaveLength(method ? 1 : 0);
    }
  });

  it('pinned messages: MACHINE under APP, APP under MACHINE', async () => {
    const { database } = makeDatabase('APP');
    const on = service(boomPrisma, database, true);
    await expect(inTenant(() => validate(on, 'MACHINE'))).rejects.toThrow(
      'MACHINE method requires system mode MACHINE or BOTH.',
    );
    const { database: db2 } = makeDatabase('MACHINE');
    const on2 = service(boomPrisma, db2, true);
    await expect(inTenant(() => validate(on2, 'APP'))).rejects.toThrow(
      'APP method requires system mode APP or BOTH.',
    );
  });

  it('context-less flag ON stays Prisma', async () => {
    const { prisma, findFirst } = prismaFake('APP');
    const svc = service(prisma, undefined, true);
    await expect(validate(svc, 'APP')).resolves.toBeUndefined();
    expect(findFirst).toHaveBeenCalledTimes(1);
  });

  it('flag ON in context but unwired throws, Prisma untouched', async () => {
    const { prisma, findFirst } = prismaFake('APP');
    const svc = service(prisma, undefined, true);
    await expect(inTenant(() => validate(svc, 'APP'))).rejects.toThrow(
      /employees\.attendance-method-gate.*not wired/,
    );
    expect(findFirst).not.toHaveBeenCalled();
  });
});
