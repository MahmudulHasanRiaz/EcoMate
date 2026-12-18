import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { HrAttendanceService } from '../hr-attendance.service';
import {
  HrAttendanceSettingsModeDrizzleRepository,
  selectHrAttendanceSettingsMode,
} from '../hr-attendance-settings-mode-drizzle.repository';

/**
 * Packet51-B unit: 'hr-attendance.settings-mode' selection +
 * SQL shape + getSettings/effectiveMethod parity. Flag OFF /
 * context-less = Prisma; enabled-but-unwired throws; mode
 * column only (updatedById/timestamps never selected),
 * missing row -> identical 'APP' default. Real-DB
 * equivalence + isolation is the packet51b golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const KEY = 'hr-attendance.settings-mode';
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

function makeRepo(mode: string | null) {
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
          return mode ? [{ mode }] : [];
        },
      });
    },
  };
  return {
    repo: new HrAttendanceSettingsModeDrizzleRepository(database as never),
    database,
    calls,
    options,
  };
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
): HrAttendanceService {
  return new HrAttendanceService(
    prisma as never,
    {} as never,
    database as never,
    flags(on),
  );
}

describe('packet51-B settings-mode selector', () => {
  it('flag OFF / unwired flags = Prisma (null), even in context', () => {
    const { repo } = makeRepo('APP');
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectHrAttendanceSettingsMode(flags(false), repo)).toBeNull();
      expect(selectHrAttendanceSettingsMode(undefined, repo)).toBeNull();
    });
  });

  it('context-less stays Prisma even with flag ON', () => {
    const { repo } = makeRepo('APP');
    expect(selectHrAttendanceSettingsMode(flags(true), repo)).toBeNull();
  });

  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { repo } = makeRepo('APP');
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectHrAttendanceSettingsMode(flags(true), repo)).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
      expect(() =>
        selectHrAttendanceSettingsMode(flags(true), undefined),
      ).toThrow(/hr-attendance\.settings-mode.*not wired/);
    });
  });
});

describe('packet51-B settings-mode SQL shape', () => {
  it('mode only, tenant_id=$1, id=$2 global, read-only', async () => {
    const { repo, calls, options } = makeRepo('MACHINE');
    await expect(repo.findMode(TENANT)).resolves.toEqual({ mode: 'MACHINE' });
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('SELECT mode FROM "AttendanceSettings"');
    expect(calls[0].sql).toContain('WHERE tenant_id = $1 AND id = $2');
    expect(calls[0].sql).not.toContain('updatedById');
    expect(calls[0].sql).not.toContain('createdAt');
    expect(calls[0].params).toEqual([TENANT, 'global']);
  });

  it('missing row maps null', async () => {
    const { repo } = makeRepo(null);
    await expect(repo.findMode(TENANT)).resolves.toBeNull();
  });
});

describe('packet51-B getSettings/effectiveMethod parity', () => {
  it.each([null, 'APP', 'MACHINE', 'BOTH'] as const)(
    'mode %s: Drizzle result equals Prisma result',
    async (mode) => {
      const { prisma, findFirst } = prismaFake(mode);
      const off = service(prisma, undefined, false);
      const a = await inTenant(() => off.getSettings());
      expect(findFirst).toHaveBeenCalledWith({ where: { id: 'global' } });

      const { database, calls } = makeRepo(mode);
      const on = service(boomPrisma, database, true);
      const b = await inTenant(() => on.getSettings());
      expect(b).toEqual(a);
      expect(b).toEqual({ mode: mode ?? 'APP' });
      expect(calls).toHaveLength(1);
    },
  );

  it.each([
    ['MACHINE', 'APP'],
    ['MACHINE', 'MACHINE'],
    ['BOTH', 'APP'],
    ['BOTH', 'MACHINE'],
    ['BOTH', 'NONE'],
    ['APP', 'MACHINE'],
    [null, null],
  ] as const)(
    'effectiveMethod parity mode=%s employee=%s',
    async (mode, attendanceMethod) => {
      const { prisma } = prismaFake(mode);
      const off = service(prisma, undefined, false);
      const a = await inTenant(() =>
        off.effectiveMethod({ attendanceMethod }),
      );
      const { database } = makeRepo(mode);
      const on = service(boomPrisma, database, true);
      const b = await inTenant(() => on.effectiveMethod({ attendanceMethod }));
      expect(b).toEqual(a);
    },
  );

  it('context-less flag ON stays Prisma', async () => {
    const { prisma, findFirst } = prismaFake('BOTH');
    const svc = service(prisma, undefined, true);
    await expect(svc.getSettings()).resolves.toEqual({ mode: 'BOTH' });
    expect(findFirst).toHaveBeenCalledTimes(1);
  });

  it('flag ON in context but unwired throws, Prisma untouched', async () => {
    const { prisma, findFirst } = prismaFake('APP');
    const svc = service(prisma, undefined, true);
    await expect(inTenant(() => svc.getSettings())).rejects.toThrow(
      /hr-attendance\.settings-mode.*not wired/,
    );
    expect(findFirst).not.toHaveBeenCalled();
  });
});
