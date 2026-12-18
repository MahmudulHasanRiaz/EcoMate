import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { HrLeaveService } from '../hr-leave.service';
import {
  HrLeaveOverlapGateDrizzleRepository,
  selectHrLeaveOverlapGate,
} from '../hr-leave-overlap-gate-drizzle.repository';

/**
 * Packet60-B unit: 'hr-leave.overlap-gate' selection +
 * SQL shape + assertNoOverlap parity. Flag OFF /
 * context-less = Prisma; enabled-but-unwired throws;
 * id-only select (existence is the only consumed
 * outcome, Prisma already selects id only),
 * tenant_id = $1, status IN ('pending','approved'),
 * boundary-inclusive date predicates, optional
 * id <> exclude, read-only tx. Real-DB equivalence +
 * isolation is the packet60b golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const KEY = 'hr-leave.overlap-gate';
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
const d = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

type Row = {
  id: string;
  employeeId: string;
  status: string;
  startDate: Date;
  endDate: Date;
};
const ROWS: Row[] = [
  {
    id: 'req-pending',
    employeeId: 'emp-1',
    status: 'pending',
    startDate: d('2026-01-10'),
    endDate: d('2026-01-12'),
  },
  {
    id: 'req-approved',
    employeeId: 'emp-2',
    status: 'approved',
    startDate: d('2026-01-10'),
    endDate: d('2026-01-12'),
  },
  {
    id: 'req-rejected',
    employeeId: 'emp-1',
    status: 'rejected',
    startDate: d('2026-02-01'),
    endDate: d('2026-02-03'),
  },
  {
    id: 'req-cancelled',
    employeeId: 'emp-1',
    status: 'cancelled',
    startDate: d('2026-03-01'),
    endDate: d('2026-03-03'),
  },
];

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
          if (!sql.includes('FROM "LeaveRequest"'))
            throw new Error(`unexpected SQL: ${sql}`);
          const [, employeeId, endIso, startIso, excludeId] = params as [
            string,
            string,
            string,
            string,
            string?,
          ];
          const hit = ROWS.find(
            (r) =>
              r.employeeId === employeeId &&
              (r.status === 'pending' || r.status === 'approved') &&
              r.startDate <= new Date(endIso) &&
              r.endDate >= new Date(startIso) &&
              (!sql.includes('r.id <>') || r.id !== excludeId),
          );
          return hit ? [{ id: hit.id }] : [];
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
  const findFirst = jest.fn(
    async (args: {
      where: {
        employeeId: string;
        status: { in: string[] };
        startDate: { lte: Date };
        endDate: { gte: Date };
        id?: { not: string };
      };
      select: { id: true };
    }) => {
      const w = args.where;
      const hit = ROWS.find(
        (r) =>
          r.employeeId === w.employeeId &&
          w.status.in.includes(r.status) &&
          r.startDate <= w.startDate.lte &&
          r.endDate >= w.endDate.gte &&
          (!w.id || r.id !== w.id.not),
      );
      return hit ? { id: hit.id } : null;
    },
  );
  return { prisma: { leaveRequest: { findFirst } }, findFirst };
}

function service(
  prisma: unknown,
  database: unknown,
  on: boolean,
): HrLeaveService {
  return new HrLeaveService(prisma as never, database as never, flags(on));
}

// assertNoOverlap is private; exercised directly
// (packet59b precedent) — its createRequest/
// approveRequest callers are covered by
// hr-leave.service.spec.ts on the Prisma path.
const assertGate = (
  svc: HrLeaveService,
  employeeId: string,
  startDate: Date,
  endDate: Date,
  excludeId?: string,
) =>
  (
    svc as never as {
      assertNoOverlap: (
        e: string,
        s: Date,
        en: Date,
        x?: string,
      ) => Promise<void>;
    }
  ).assertNoOverlap(employeeId, startDate, endDate, excludeId);

const outcome = async (p: Promise<void>): Promise<string> => {
  try {
    await p;
    return 'ok';
  } catch (err) {
    return `err:${(err as Error).message}`;
  }
};
const CONFLICT =
  'err:Overlapping leave request already exists for this employee.';

describe('packet60-B overlap-gate selector', () => {
  it('flag OFF / unwired flags = Prisma (null), even in context', () => {
    const { database } = makeDatabase();
    const repo = new HrLeaveOverlapGateDrizzleRepository(database as never);
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectHrLeaveOverlapGate(flags(false), repo)).toBeNull();
      expect(selectHrLeaveOverlapGate(undefined, repo)).toBeNull();
    });
  });

  it('context-less stays Prisma even with flag ON', () => {
    const { database } = makeDatabase();
    const repo = new HrLeaveOverlapGateDrizzleRepository(database as never);
    expect(selectHrLeaveOverlapGate(flags(true), repo)).toBeNull();
  });

  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { database } = makeDatabase();
    const repo = new HrLeaveOverlapGateDrizzleRepository(database as never);
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectHrLeaveOverlapGate(flags(true), repo)).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
      expect(() => selectHrLeaveOverlapGate(flags(true), undefined)).toThrow(
        /hr-leave\.overlap-gate.*not wired/,
      );
    });
  });
});

describe('packet60-B overlap-gate SQL shape', () => {
  it('id only, tenant_id=$1, status/date predicates, read-only, no sensitive columns', async () => {
    const { database, calls, options } = makeDatabase();
    const repo = new HrLeaveOverlapGateDrizzleRepository(database as never);
    await expect(
      repo.findOverlapId(TENANT, 'emp-1', d('2026-01-11'), d('2026-01-13')),
    ).resolves.toEqual({ id: 'req-pending' });
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('SELECT r.id FROM "LeaveRequest" r');
    expect(calls[0].sql).toContain('WHERE r.tenant_id = $1');
    expect(calls[0].sql).toContain(`r."employeeId" = $2`);
    expect(calls[0].sql).toContain(
      `r.status::text IN ('pending', 'approved')`,
    );
    expect(calls[0].sql).toContain(
      `r."startDate" <= ($3::timestamptz AT TIME ZONE 'UTC')`,
    );
    expect(calls[0].sql).toContain(
      `r."endDate" >= ($4::timestamptz AT TIME ZONE 'UTC')`,
    );
    expect(calls[0].sql).not.toContain('r.id <>');
    for (const col of [
      'reason',
      'decisionNote',
      'approvedById',
      'approvedAt',
      'createdById',
      'typeId',
      'days',
    ])
      expect(calls[0].sql).not.toContain(col);
    // Param order: tenant, employee, END, START (writes-repo parity).
    expect(calls[0].params).toEqual([
      TENANT,
      'emp-1',
      '2026-01-13T00:00:00.000Z',
      '2026-01-11T00:00:00.000Z',
    ]);
  });

  it('excludeId adds id <> $5; missing rows map null', async () => {
    const { database, calls } = makeDatabase();
    const repo = new HrLeaveOverlapGateDrizzleRepository(database as never);
    await expect(
      repo.findOverlapId(
        TENANT,
        'emp-1',
        d('2026-01-10'),
        d('2026-01-12'),
        'req-pending',
      ),
    ).resolves.toBeNull();
    expect(calls[0].sql).toContain('AND r.id <> $5');
    expect(calls[0].params).toEqual([
      TENANT,
      'emp-1',
      '2026-01-12T00:00:00.000Z',
      '2026-01-10T00:00:00.000Z',
      'req-pending',
    ]);
    await expect(
      repo.findOverlapId(TENANT, 'ghost', d('2026-01-10'), d('2026-01-12')),
    ).resolves.toBeNull();
  });
});

describe('packet60-B assertNoOverlap parity', () => {
  it.each([
    // [employee, start, end, excludeId, expected]
    ['emp-1', '2026-01-11', '2026-01-13', undefined, CONFLICT],
    ['emp-2', '2026-01-11', '2026-01-13', undefined, CONFLICT],
    ['emp-1', '2026-02-02', '2026-02-04', undefined, 'ok'], // rejected only
    ['emp-1', '2026-03-02', '2026-03-04', undefined, 'ok'], // cancelled only
    ['emp-1', '2026-01-13', '2026-01-14', undefined, 'ok'], // adjacent after
    ['emp-1', '2026-01-08', '2026-01-09', undefined, 'ok'], // adjacent before
    ['emp-1', '2026-01-12', '2026-01-14', undefined, CONFLICT], // touch end
    ['emp-1', '2026-01-08', '2026-01-10', undefined, CONFLICT], // touch start
    ['emp-1', '2026-01-10', '2026-01-12', 'req-pending', 'ok'], // exclude self
    ['emp-1', '2026-01-10', '2026-01-12', 'other', CONFLICT],
    ['emp-3', '2026-01-10', '2026-01-12', undefined, 'ok'], // other employee
  ] as const)(
    'emp=%s %s..%s exclude=%s -> %s',
    async (employeeId, start, end, excludeId, expected) => {
      const { prisma, findFirst } = prismaFake();
      const off = service(prisma, undefined, false);
      const a = await outcome(
        inTenant(() =>
          assertGate(off, employeeId, d(start), d(end), excludeId),
        ),
      );
      expect(a).toBe(expected);
      expect(findFirst).toHaveBeenCalledTimes(1);
      expect(findFirst).toHaveBeenCalledWith({
        where: {
          employeeId,
          status: { in: ['pending', 'approved'] },
          startDate: { lte: d(end) },
          endDate: { gte: d(start) },
          ...(excludeId ? { id: { not: excludeId } } : {}),
        },
        select: { id: true },
      });

      const { database, calls } = makeDatabase();
      const on = service(boomPrisma, database, true);
      const b = await outcome(
        inTenant(() => assertGate(on, employeeId, d(start), d(end), excludeId)),
      );
      expect(b).toBe(a);
      expect(calls).toHaveLength(1);
      expect(calls[0].params?.[0]).toBe(TENANT);
    },
  );

  it('context-less flag ON stays Prisma', async () => {
    const { prisma, findFirst } = prismaFake();
    const svc = service(prisma, undefined, true);
    await expect(
      assertGate(svc, 'emp-1', d('2026-04-01'), d('2026-04-02')),
    ).resolves.toBeUndefined();
    expect(findFirst).toHaveBeenCalledTimes(1);
  });

  it('flag ON in context but unwired throws, Prisma untouched', async () => {
    const { prisma, findFirst } = prismaFake();
    const svc = service(prisma, undefined, true);
    await expect(
      inTenant(() =>
        assertGate(svc, 'emp-1', d('2026-04-01'), d('2026-04-02')),
      ),
    ).rejects.toThrow(/hr-leave\.overlap-gate.*not wired/);
    expect(findFirst).not.toHaveBeenCalled();
  });
});
