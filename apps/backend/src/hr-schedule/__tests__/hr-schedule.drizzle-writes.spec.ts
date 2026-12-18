import { NotFoundException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { HrScheduleService } from '../hr-schedule.service';

/** Dual-path writes (packet17-F, 'hr-schedule.writes'). */
function makePrisma() {
  return {
    employee: { findFirst: jest.fn().mockResolvedValue({ id: 'emp-1' }) },
    weeklyOff: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn(),
      createMany: jest.fn(),
    },
    employmentHistory: { createMany: jest.fn() },
    $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        weeklyOff: {
          findMany: jest.fn().mockResolvedValue([]),
          updateMany: jest.fn(),
          createMany: jest.fn(),
        },
        employmentHistory: { createMany: jest.fn() },
      }),
    ),
  };
}

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';
function makeFlags(closure: string, env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: {
      [closure]: {
        owner: 'drizzle-migration',
        description: 'test',
        expiry: 'test',
      },
      // Packet57-B: ensureEmployee queries this key on the
      // Prisma leg; registered here, never enabled in writes tests.
      'hr-schedule.employee-existence': {
        owner: 'drizzle-migration',
        description: 'packet57-B employee-existence closure (off).',
        expiry: 'test',
      },
    },
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = (closure: string) =>
  makeFlags(closure, {
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: closure,
  });
type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(
    async (
      _t: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      opts?: unknown,
    ) => {
      options.push(opts);
      return fn({ query });
    },
  );
  return { database: { withTenant }, withTenant, calls, options };
}
function inTenant<T>(fn: () => Promise<T>, tenantId = TENANT_ID): Promise<T> {
  return runWithTenant({ tenantId, slug: 'test' }, fn);
}
const WRITE_OPTS = { accessMode: 'read-write', operationClass: 'write' };

describe('hr-schedule.writes selection', () => {
  it('default off: setSchedule stays Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(() => []);
    const svc = new HrScheduleService(
      prisma as never,
      database as never,
      makeFlags('hr-schedule.writes', {}),
    );
    await inTenant(() => svc.setSchedule('emp-1', { days: [5] }));
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });
  it('enabled: close + insert + history in one write tx, tenant_id=$1', async () => {
    const { database, calls, options } = makeDatabase((t) =>
      t.includes('"Employee"')
        ? [{ ok: 1 }]
        : t.startsWith('SELECT "dayOfWeek"')
          ? [{ dayOfWeek: 6 }]
          : [],
    );
    const svc = new HrScheduleService(
      makePrisma() as never,
      database as never,
      enabled('hr-schedule.writes'),
    );
    await expect(
      inTenant(() => svc.setSchedule('emp-1', { days: [5], note: 'Fri' })),
    ).resolves.toEqual({ days: [5] });
    expect(options).toEqual([WRITE_OPTS]);
    expect(calls.every((c) => c.params?.[0] === TENANT_ID)).toBe(true);
    expect(calls.some((c) => c.text.includes('"EmploymentHistory"'))).toBe(
      true,
    );
  });
  it('enabled: missing employee 404 before invalid-days 400', async () => {
    const { database } = makeDatabase(() => []);
    const svc = new HrScheduleService(
      makePrisma() as never,
      database as never,
      enabled('hr-schedule.writes'),
    );
    await expect(
      inTenant(() => svc.setSchedule('nope', { days: [9] })),
    ).rejects.toThrow(NotFoundException);
  });
});
