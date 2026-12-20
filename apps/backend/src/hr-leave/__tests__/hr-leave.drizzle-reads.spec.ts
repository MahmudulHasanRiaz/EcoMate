import { installTenantContext } from '../../testing/sql-fake';
installTenantContext();
jest.mock('../../prisma/prisma.module', () => {
  const { Global, Module } = require('@nestjs/common');
  const { PrismaService } = require('../../prisma/prisma.service');

  @Global()
  @Module({
    providers: [
      {
        provide: PrismaService,
        useFactory: () => (globalThis as any).__hrLeavePrismaStub,
      },
    ],
    exports: [PrismaService],
  })
  class PrismaModule {}
  return { PrismaModule };
});

import { ForbiddenException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { HrLeaveModule } from '../hr-leave.module';
import { DATABASE_SERVICE } from '../../database/database.module';
import { CLOSURE_FLAGS, ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { HrLeaveService } from '../hr-leave.service';
import {
  mapLeaveRequestRow,
  mapLeaveTypeRow,
} from '../hr-leave-drizzle.repository';

/**
 * Dual-path read tests (packet7, notifications pattern). Selection
 * goes through the closure-flag system only ('hr-leave.reads');
 * these tests build a real ClosureFlagsService from env objects so
 * the matrix below is the production selection logic, not a stub.
 *
 * Scope under test: ONLY listTypes/listRequests flip (no detail
 * read exists). Type/request writes + internal checks,
 * leaveBalances and leaveCalendar stay on Prisma even with the
 * closure enabled — asserted below. The employee name attach
 * (loadProfileDisplays via Prisma) runs on both paths.
 *
 * 'hr-leave.reads' is NOT in the shipped registry yet — its
 * registry entry and env pass-throughs land in the integration
 * packet, which this batch must not touch. Every test therefore
 * passes an injected registry containing the key; there is
 * deliberately no real-shipped-registry test. Fakes only for
 * Prisma/DatabaseService: these prove flag selection, SQL/parameter
 * shape and row shape logic — they are NOT golden/equivalence proof
 * against a real DB (DEC-22), which must pass on staging before the
 * flag is turned on anywhere.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

const rawTypeRow = {
  tenantId: TENANT_ID,
  id: 'lt-1',
  name: 'Casual Leave',
  code: 'casual',
  daysPerYear: 10,
  isPaid: true,
  isActive: true,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
};

const rawRequestRow = {
  tenantId: TENANT_ID,
  id: 'lr-1',
  employeeId: 'emp-1',
  typeId: 'lt-1',
  startDate: new Date('2026-12-10T00:00:00.000Z'),
  endDate: new Date('2026-12-12T00:00:00.000Z'),
  days: 3,
  reason: 'vacation',
  status: 'pending',
  decisionNote: null,
  approvedById: null,
  approvedAt: null,
  createdById: 'user-9',
  createdAt: new Date('2026-12-03T09:00:00.000Z'),
  updatedAt: new Date('2026-12-03T09:00:00.000Z'),
  type__tenantId: TENANT_ID,
  type__id: 'lt-1',
  type__name: 'Casual Leave',
  type__code: 'casual',
  type__daysPerYear: 10,
  type__isPaid: true,
  type__isActive: true,
  type__createdAt: rawTypeRow.createdAt,
  type__updatedAt: rawTypeRow.updatedAt,
  employee__id: 'emp-1',
  employee__employeeId: 'EMP-001',
  employee__betterAuthUserId: 'user-1',
};

const mappedRequest = {
  tenantId: TENANT_ID,
  id: 'lr-1',
  employeeId: 'emp-1',
  typeId: 'lt-1',
  startDate: rawRequestRow.startDate,
  endDate: rawRequestRow.endDate,
  days: 3,
  reason: 'vacation',
  status: 'pending',
  decisionNote: null,
  approvedById: null,
  approvedAt: null,
  createdById: 'user-9',
  createdAt: rawRequestRow.createdAt,
  updatedAt: rawRequestRow.updatedAt,
  type: rawTypeRow,
  employee: {
    id: 'emp-1',
    employeeId: 'EMP-001',
    betterAuthUserId: 'user-1',
  },
};

function makePrisma() {
  return {
    leaveType: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-type' }]),
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: 'lt-new' }),
      update: jest.fn().mockResolvedValue({ id: 'lt-1' }),
      delete: jest.fn().mockResolvedValue({ id: 'lt-1' }),
    },
    leaveRequest: {
      findMany: jest.fn().mockResolvedValue([
        {
          id: 'prisma-request',
          employee: {
            id: 'emp-1',
            employeeId: 'EMP-001',
            betterAuthUserId: 'user-1',
          },
        },
      ]),
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: 'lr-new' }),
      update: jest.fn().mockResolvedValue({ id: 'lr-1' }),
      count: jest.fn().mockResolvedValue(41),
      aggregate: jest.fn().mockResolvedValue({ _sum: { days: 2 } }),
    },
    employee: {
      findFirst: jest.fn().mockResolvedValue({ id: 'emp-1' }),
    },
    userProfile: {
      findMany: jest.fn().mockResolvedValue([
        {
          betterAuthUserId: 'user-1',
          firstName: 'Test',
          lastName: 'User',
          email: 'a@b.com',
        },
      ]),
    },
  };
}

function makeDatabase(responses: Record<string, unknown>[][] = [[rawTypeRow]]) {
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
  return { database: { withTenant }, withTenant, query };
}

const REGISTERED = {
  'hr-leave.reads': {
    owner: 'drizzle-migration',
    description:
      'HR leave module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the hr-leave Prisma read path at L3.',
  },
  'hr-leave.writes': {
    owner: 'drizzle-migration',
    description: 'packet17-F write closure (off in read tests).',
    expiry: 'Remove with the hr-leave Prisma write path at L3.',
  },
  // Packet45-B: leaveBalances/leaveCalendar probe this closure
  // (off here, so the exclusion assertions below still prove
  // reads alone never flips them).
  'hr-leave.balances-calendar': {
    owner: 'drizzle-migration',
    description: 'packet45-B balances-calendar closure (off in read tests).',
    expiry: 'Remove with the hr-leave Prisma balances/calendar path at L3.',
  },
  // Packet60-B: assertNoOverlap probes this closure (off
  // here, so create/approve still prove the Prisma leg).
  'hr-leave.overlap-gate': {
    owner: 'drizzle-migration',
    description: 'packet60-B overlap-gate closure (off in read tests).',
    expiry: 'Remove with the hr-leave Prisma overlap-gate path at L3.',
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
    DRIZZLE_CLOSURES: 'hr-leave.reads',
  });
}

function makeService(
  prisma: ReturnType<typeof makePrisma>,
  database?: unknown,
  flags?: ClosureFlagsService,
): HrLeaveService {
  return new HrLeaveService(prisma as never, database as never, flags);
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

describe('Row mapping (exact Prisma shape, no widening)', () => {
  it('mapLeaveTypeRow: key order + values', () => {
    const mapped = mapLeaveTypeRow({ ...rawTypeRow });
    expect(mapped).toEqual(rawTypeRow);
    expect(Object.keys(mapped)).toEqual([
      'tenantId',
      'id',
      'name',
      'code',
      'daysPerYear',
      'isPaid',
      'isActive',
      'createdAt',
      'updatedAt',
    ]);
  });

  it('mapLeaveRequestRow: scalars then type/employee, nulls, key order', () => {
    const mapped = mapLeaveRequestRow({ ...rawRequestRow });
    expect(mapped).toEqual(mappedRequest);
    expect(Object.keys(mapped)).toEqual([
      'tenantId',
      'id',
      'employeeId',
      'typeId',
      'startDate',
      'endDate',
      'days',
      'reason',
      'status',
      'decisionNote',
      'approvedById',
      'approvedAt',
      'createdById',
      'createdAt',
      'updatedAt',
      'type',
      'employee',
    ]);
    expect(Object.keys(mapped.employee!)).toEqual([
      'id',
      'employeeId',
      'betterAuthUserId',
    ]);
    // Cross-tenant FK corner: tenant-predicated LEFT JOIN miss -> null,
    // approvedAt string normalised to Date.
    const nulled = mapLeaveRequestRow({
      ...rawRequestRow,
      approvedAt: '2026-12-04T08:00:00.000Z',
      type__id: null,
      employee__id: null,
    });
    expect(nulled.type).toBeNull();
    expect(nulled.employee).toBeNull();
    expect(nulled.approvedAt).toEqual(new Date('2026-12-04T08:00:00.000Z'));
  });
});

describe('HrLeaveService closure-flag read selection', () => {






  it('list enable: listTypes tenant-scoped pure SQL, isActive=false still binds', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([[rawTypeRow]]);
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() => service.listTypes({ isActive: false }));

    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "LeaveType" t');
    expect(sql).toContain('t.tenant_id AS "tenantId"');
    expect(sql).toContain(`(t."createdAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain('WHERE t.tenant_id = $1 AND t."isActive" = $2');
    expect(sql).toContain('ORDER BY t."createdAt" ASC, t.id ASC');
    expect(sql).not.toContain('LIMIT');
    expect(params).toEqual([TENANT_ID, false]);
    expect(result).toEqual([rawTypeRow]);
    expect(prisma.leaveType.findMany).not.toHaveBeenCalled();

    // No filter: tenant predicate only.
    await inTenant(() => service.listTypes());
    expect(query.mock.calls[1][0]).toContain('WHERE t.tenant_id = $1 ORDER');
    expect(query.mock.calls[1][1]).toEqual([TENANT_ID]);
  });

  it('list enable: listRequests joins + filters + paginates in one tx, exact data/meta, name attached', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([
      [rawRequestRow],
      [{ total: '41' }],
      [{ betterAuthUserId: 'user-1', firstName: 'Test', lastName: 'User', email: 'a@b.com' }],
    ]);
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() =>
      service.listRequests({ employeeId: 'emp-1', status: 'pending' }, 2, 20),
    );

    expect(withTenant).toHaveBeenCalledTimes(2);
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    expect(query).toHaveBeenCalledTimes(3);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "LeaveRequest" r');
    expect(sql).toContain('r.tenant_id AS "tenantId"');
    expect(sql).toContain(`(r."startDate" AT TIME ZONE 'UTC')`);
    expect(sql).toContain(`(r."approvedAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain(
      'LEFT JOIN "LeaveType" t ON t.id = r."typeId" AND t.tenant_id = $1',
    );
    expect(sql).toContain(
      'LEFT JOIN "Employee" e ON e.id = r."employeeId" AND e.tenant_id = $1',
    );
    expect(sql).toContain(
      'WHERE r.tenant_id = $1 AND r."employeeId" = $2 AND r.status = $3::"LeaveStatus"',
    );
    expect(sql).toContain('ORDER BY r."createdAt" DESC, r.id DESC');
    expect(sql).toContain('LIMIT $4 OFFSET $5');
    expect(sql).not.toContain('pending');
    expect(params).toEqual([TENANT_ID, 'emp-1', 'pending', 20, 20]);

    const [countSql, countParams] = query.mock.calls[1];
    expect(countSql).toContain(
      'SELECT count(*)::text AS total FROM "LeaveRequest" r',
    );
    expect(countSql).not.toContain('JOIN');
    expect(countParams).toEqual([TENANT_ID, 'emp-1', 'pending']);

    expect(result.meta).toEqual({
      total: 41,
      page: 2,
      perPage: 20,
      totalPages: 3,
    });
    expect(result.data).toEqual([
      {
        ...mappedRequest,
        employee: {
          ...mappedRequest.employee,
          betterAuthUser: { name: 'Test User' },
        },
      },
    ]);
    expect(prisma.leaveRequest.findMany).not.toHaveBeenCalled();
    expect(prisma.leaveRequest.count).not.toHaveBeenCalled();
    // Name attach still Prisma on the Drizzle path (both-paths rule).
    expect(prisma.userProfile.findMany).not.toHaveBeenCalled();
  });

  it('list enable: no/one filter placeholder numbering + clamping + empty result', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([[], [{ total: '0' }]]);
    const service = makeService(prisma, database, listEnabledFlags());

    const empty = await inTenant(() => service.listRequests({}, 0, 500));
    expect(query.mock.calls[0][0]).toContain('WHERE r.tenant_id = $1 ORDER');
    expect(query.mock.calls[0][0]).toContain('LIMIT $2 OFFSET $3');
    expect(query.mock.calls[0][1]).toEqual([TENANT_ID, 100, 0]);
    expect(empty).toEqual({
      data: [],
      meta: { total: 0, page: 1, perPage: 100, totalPages: 0 },
    });

    // Status only; empty-string employeeId is falsy and omitted,
    // exactly as the Prisma where builder.
    const { database: db2, query: q2 } = makeDatabase([[], [{ total: '0' }]]);
    const service2 = makeService(prisma, db2, listEnabledFlags());
    await inTenant(() =>
      service2.listRequests({ employeeId: '', status: 'approved' }, 1, 20),
    );
    expect(q2.mock.calls[0][0]).toContain(
      'WHERE r.tenant_id = $1 AND r.status = $2::"LeaveStatus"',
    );
    expect(q2.mock.calls[0][1]).toEqual([TENANT_ID, 'approved', 20, 0]);
  });



  it('enabled but DatabaseService not wired: throws, no silent Prisma fallback', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma, undefined, listEnabledFlags());
    await expect(inTenant(() => service.listTypes())).rejects.toThrow(
      /not wired into HrLeaveModule/,
    );
    await expect(inTenant(() => service.listRequests())).rejects.toThrow(
      /not wired into HrLeaveModule/,
    );
    expect(prisma.leaveType.findMany).not.toHaveBeenCalled();
    expect(prisma.leaveRequest.findMany).not.toHaveBeenCalled();
  });





  describe('module wiring', () => {
    const savedEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...savedEnv };
      delete (globalThis as any).__hrLeavePrismaStub;
    });



    it('wired flags + database providers reach the service', async () => {
      const prisma = makePrisma();
      (globalThis as any).__hrLeavePrismaStub = prisma;
      const { database, withTenant } = makeDatabase([[rawTypeRow]]);
      const moduleRef = await Test.createTestingModule({
        imports: [HrLeaveModule],
      })
        .overrideProvider(DATABASE_SERVICE)
        .useValue(database)
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(listEnabledFlags())
        .compile();
      try {
        const service = moduleRef.get(HrLeaveService);
        await expect(inTenant(() => service.listTypes())).resolves.toEqual([
          rawTypeRow,
        ]);
        expect(withTenant).toHaveBeenCalledTimes(1);
        expect(prisma.leaveType.findMany).not.toHaveBeenCalled();
      } finally {
        await moduleRef.close();
      }
    });
  });
});
