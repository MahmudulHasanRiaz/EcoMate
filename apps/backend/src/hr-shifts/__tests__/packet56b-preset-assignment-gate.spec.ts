import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { ShiftService } from '../hr-shifts.service';
import {
  HrShiftsPresetAssignmentGateDrizzleRepository,
  selectHrShiftsPresetAssignmentGate,
} from '../hr-shifts-preset-assignment-gate-drizzle.repository';

/**
 * Packet56-B unit: 'hr-shifts.preset-assignment-gate'
 * selection + SQL shape + ensureAssignablePreset parity.
 * Flag OFF / context-less = Prisma; enabled-but-unwired
 * throws; name+isActive-only select (the two fields the
 * gate consumes), tenant_id = $1, read-only tx. Real-DB
 * equivalence + isolation is the packet56b golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const KEY = 'hr-shifts.preset-assignment-gate';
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

type GateRow = { name: string; isActive: boolean };
const ROWS: Record<string, GateRow> = {
  'sp-1': { name: 'General', isActive: true },
  'sp-ret': { name: 'Retired', isActive: false },
};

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
          if (sql.includes('FROM "ShiftPreset"')) {
            const row = ROWS[params?.[1] as string];
            return row ? [{ ...row }] : [];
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
  // Full Prisma row shape; the gate consumes name + isActive.
  const findFirst = jest.fn(async (args: { where: { id: string } }) => {
    const row = ROWS[args.where.id];
    return row
      ? {
          id: args.where.id,
          code: 'GENERAL',
          startTime: '09:00',
          endTime: '17:00',
          graceMinutes: 10,
          breakMinutes: 60,
          standardMinutes: 420,
          overnight: false,
          notes: null,
          ...row,
        }
      : null;
  });
  return { prisma: { shiftPreset: { findFirst } }, findFirst };
}

function service(
  prisma: unknown,
  database: unknown,
  on: boolean,
): ShiftService {
  return new ShiftService(prisma as never, database as never, flags(on));
}

// ensureAssignablePreset is private; exercised directly
// (packet55b precedent) — its setRotationDay caller is
// covered by hr-shifts.service.spec.ts on the Prisma path.
const ensure = (svc: ShiftService, id: string) =>
  (
    svc as never as {
      ensureAssignablePreset: (id: string) => Promise<GateRow>;
    }
  ).ensureAssignablePreset(id);

const outcome = async (p: Promise<GateRow>): Promise<string> => {
  try {
    const row = await p;
    return `ok:${row.name}:${row.isActive}`;
  } catch (err) {
    return `err:${(err as Error).message}`;
  }
};

describe('packet56-B preset-assignment-gate selector', () => {
  it('flag OFF / unwired flags = Prisma (null), even in context', () => {
    const { database } = makeDatabase();
    const repo = new HrShiftsPresetAssignmentGateDrizzleRepository(
      database as never,
    );
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectHrShiftsPresetAssignmentGate(flags(false), repo)).toBeNull();
      expect(selectHrShiftsPresetAssignmentGate(undefined, repo)).toBeNull();
    });
  });

  it('context-less stays Prisma even with flag ON', () => {
    const { database } = makeDatabase();
    const repo = new HrShiftsPresetAssignmentGateDrizzleRepository(
      database as never,
    );
    expect(selectHrShiftsPresetAssignmentGate(flags(true), repo)).toBeNull();
  });

  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { database } = makeDatabase();
    const repo = new HrShiftsPresetAssignmentGateDrizzleRepository(
      database as never,
    );
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectHrShiftsPresetAssignmentGate(flags(true), repo)).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
      expect(() =>
        selectHrShiftsPresetAssignmentGate(flags(true), undefined),
      ).toThrow(/hr-shifts\.preset-assignment-gate.*not wired/);
    });
  });
});

describe('packet56-B preset-assignment-gate SQL shape', () => {
  it('name+isActive only, tenant_id=$1, id=$2, read-only', async () => {
    const { database, calls, options } = makeDatabase();
    const repo = new HrShiftsPresetAssignmentGateDrizzleRepository(
      database as never,
    );
    await expect(repo.findPresetGate(TENANT, 'sp-1')).resolves.toEqual({
      name: 'General',
      isActive: true,
    });
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain(
      'SELECT name, "isActive" FROM "ShiftPreset"',
    );
    expect(calls[0].sql).toContain('WHERE tenant_id = $1 AND id = $2');
    for (const col of [
      'code',
      'startTime',
      'endTime',
      'graceMinutes',
      'breakMinutes',
      'standardMinutes',
      'overnight',
      'notes',
      'createdAt',
      'updatedAt',
    ])
      expect(calls[0].sql).not.toContain(col);
    expect(calls[0].params).toEqual([TENANT, 'sp-1']);
  });

  it('missing row maps null', async () => {
    const { database } = makeDatabase();
    const repo = new HrShiftsPresetAssignmentGateDrizzleRepository(
      database as never,
    );
    await expect(repo.findPresetGate(TENANT, 'ghost')).resolves.toBeNull();
  });
});

describe('packet56-B ensureAssignablePreset parity', () => {
  it.each(['sp-1', 'sp-ret', 'ghost'])(
    'id=%s: active/retired/ghost twin parity',
    async (id) => {
      const { prisma, findFirst } = prismaFake();
      const off = service(prisma, undefined, false);
      const a = await outcome(inTenant(() => ensure(off, id)));
      expect(findFirst).toHaveBeenCalledTimes(1);
      expect(findFirst).toHaveBeenCalledWith({ where: { id } });

      const { database, calls } = makeDatabase();
      const on = service(boomPrisma, database, true);
      const b = await outcome(inTenant(() => ensure(on, id)));
      expect(b).toBe(a);
      expect(calls).toHaveLength(1);
      expect(calls[0].params).toEqual([TENANT, id]);
    },
  );

  it('pinned 404 and retired messages on the Drizzle path', async () => {
    const { database } = makeDatabase();
    const on = service(boomPrisma, database, true);
    await expect(inTenant(() => ensure(on, 'ghost'))).rejects.toThrow(
      'Shift preset not found',
    );
    await expect(inTenant(() => ensure(on, 'sp-ret'))).rejects.toThrow(
      'That shift preset is retired and cannot be assigned',
    );
  });

  it('context-less flag ON stays Prisma', async () => {
    const { prisma, findFirst } = prismaFake();
    const svc = service(prisma, undefined, true);
    await expect(ensure(svc, 'sp-1')).resolves.toMatchObject({
      name: 'General',
      isActive: true,
    });
    expect(findFirst).toHaveBeenCalledTimes(1);
  });

  it('flag ON in context but unwired throws, Prisma untouched', async () => {
    const { prisma, findFirst } = prismaFake();
    const svc = service(prisma, undefined, true);
    await expect(inTenant(() => ensure(svc, 'sp-1'))).rejects.toThrow(
      /hr-shifts\.preset-assignment-gate.*not wired/,
    );
    expect(findFirst).not.toHaveBeenCalled();
  });
});
