import { NotFoundException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { HrScheduleService } from '../hr-schedule.service';

/**
 * Dual-path read tests (packet15-D, tags pattern). Fakes prove
 * flag selection, SQL/params and shape — NOT golden proof
 * (real-DB golden owed before flag-on). hr-self-service.reads
 * and job-applications.reads were converted in packet13-D and
 * are already in the shipped registry; this packet adds the
 * remaining hr-schedule.reads closure.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';

const REGISTERED = {
  'hr-schedule.reads': {
    owner: 'drizzle-migration',
    description: 'Hr-schedule read closures served by Drizzle.',
    expiry: 'Remove with the Prisma read path at L3.',
  },
  'hr-schedule.writes': {
    owner: 'drizzle-migration',
    description: 'packet17-F write closure (off in read tests).',
    expiry: 'Remove with the hr-schedule Prisma write path at L3.',
  },
  'hr-schedule.employee-existence': {
    owner: 'drizzle-migration',
    description: 'packet57-B employee-existence closure (off in read tests).',
    expiry: 'Remove with the hr-schedule.employee-existence Prisma path at L3.',
  },
};

function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'hr-schedule.reads',
  });

function makePrisma() {
  return {
    employee: { findFirst: jest.fn().mockResolvedValue({ id: 'emp-1' }) },
    weeklyOff: {
      findMany: jest
        .fn()
        .mockResolvedValue([{ dayOfWeek: 5, note: 'Friday off' }]),
    },
    employmentHistory: {
      findMany: jest.fn().mockResolvedValue([{ id: 'h-1' }]),
      count: jest.fn().mockResolvedValue(1),
    },
    $transaction: jest.fn(),
  };
}

function makeDatabase(rowSets: Record<string, unknown>[][]) {
  const queue = [...rowSets];
  const query = jest.fn(async () => queue.shift() ?? []);
  const withTenant = jest.fn(
    async (
      _t: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _opts?: unknown,
    ) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}

const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

describe('HrScheduleService closure-flag selection', () => {
  it('flag off: Prisma path, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([]);
    const svc = new HrScheduleService(
      prisma as never,
      database as never,
      makeFlags({}) as never,
    );
    await expect(inTenant(() => svc.getSchedule('emp-1'))).resolves.toEqual({
      days: [5],
      note: 'Friday off',
    });
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.weeklyOff.findMany).toHaveBeenCalled();
  });

  it('flag on: getSchedule via tenant-bound SQL, exact shape', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([
      [{ ok: 1 }],
      [
        { dayOfWeek: 6, note: null },
        { dayOfWeek: 5, note: 'Friday off' },
        { dayOfWeek: 5, note: null },
      ],
    ]);
    const svc = new HrScheduleService(
      prisma as never,
      database as never,
      enabled() as never,
    );
    await expect(inTenant(() => svc.getSchedule('emp-1'))).resolves.toEqual({
      days: [5, 6],
      note: 'Friday off',
    });
    expect(prisma.employee.findFirst).not.toHaveBeenCalled();
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    const [sql, params] = query.mock.calls[1] as unknown as [string, unknown[]];
    expect(sql).toContain('tenant_id = $1');
    expect(sql).toContain('"effectiveTo" IS NULL');
    expect(sql).toContain('"dayOfWeek", note');
    expect(params).toEqual([TENANT_ID, 'emp-1']);
  });

  it('flag on: missing employee -> NotFound, same as Prisma', async () => {
    const { database } = makeDatabase([[]]);
    const svc = new HrScheduleService(
      makePrisma() as never,
      database as never,
      enabled() as never,
    );
    await expect(inTenant(() => svc.getSchedule('nope'))).rejects.toThrow(
      NotFoundException,
    );
  });

  it('flag on: getHistory page/count, changedBy pinned, meta exact', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([
      [{ ok: 1 }],
      [
        {
          id: 'h-1',
          field: 'weekly_off',
          oldValue: '[5]',
          newValue: '[5,6]',
          effectiveFrom: new Date('2026-12-01T10:00:00.000Z'),
          changedBy__firstName: 'Ayesha',
          changedBy__lastName: 'Rahman',
        },
        {
          id: 'h-2',
          field: 'salary',
          oldValue: null,
          newValue: null,
          effectiveFrom: '2026-11-01T10:00:00.000Z',
          changedBy__firstName: null,
          changedBy__lastName: null,
        },
      ],
      [{ total: '21' }],
    ]);
    const svc = new HrScheduleService(
      prisma as never,
      database as never,
      enabled() as never,
    );
    const result = await inTenant(() => svc.getHistory('emp-1', 2, 20));
    expect(result.meta).toEqual({
      total: 21,
      page: 2,
      perPage: 20,
      totalPages: 2,
    });
    expect(Object.keys(result.data[0])).toEqual([
      'id',
      'field',
      'oldValue',
      'newValue',
      'effectiveFrom',
      'changedBy',
    ]);
    expect(result.data[0].changedBy).toEqual({
      firstName: 'Ayesha',
      lastName: 'Rahman',
    });
    expect(result.data[1].changedBy).toBeNull();
    expect(result.data[1].effectiveFrom).toBeInstanceOf(Date);
    expect(prisma.employmentHistory.findMany).not.toHaveBeenCalled();
    const [sql, params] = query.mock.calls[1] as unknown as [string, unknown[]];
    expect(sql).toContain('h.tenant_id = $1');
    expect(sql).toContain('u.tenant_id = $1');
    expect(sql).toContain(`AT TIME ZONE 'UTC'`);
    expect(params).toEqual([TENANT_ID, 'emp-1', 20, 20]);
  });

  it('flag on but unwired database: throws, no silent Prisma', async () => {
    const svc = new HrScheduleService(
      makePrisma() as never,
      undefined,
      enabled() as never,
    );
    await expect(inTenant(() => svc.getSchedule('emp-1'))).rejects.toThrow(
      /not wired/,
    );
  });
});
