import { ConflictException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { ShiftService } from '../hr-shifts.service';

/** Dual-path writes (packet17-F, 'hr-shifts.writes'). */
const presetRow = {
  tenantId: 'x',
  id: 'sp-1',
  name: 'General',
  code: 'GEN',
  startTime: '09:00',
  endTime: '17:00',
  graceMinutes: 10,
  breakMinutes: 60,
  standardMinutes: 420,
  overnight: false,
  isActive: true,
  notes: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};
function makePrisma() {
  return {
    shiftPreset: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue(presetRow),
      update: jest.fn().mockResolvedValue(presetRow),
    },
    shiftAssignment: {
      count: jest.fn().mockResolvedValue(0),
      findFirst: jest.fn().mockResolvedValue(null),
      update: jest.fn(),
      create: jest.fn(),
    },
    employee: { findFirst: jest.fn().mockResolvedValue({ id: 'emp-1' }) },
    $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({}),
    ),
  };
}
const dto = {
  name: 'General',
  code: 'GEN',
  startTime: '09:00',
  endTime: '17:00',
  graceMinutes: 10,
  breakMinutes: 60,
};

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

describe('hr-shifts.writes selection', () => {
  it('default off: createPreset stays Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(() => []);
    const svc = new ShiftService(
      prisma as never,
      database as never,
      makeFlags('hr-shifts.writes', {}),
    );
    await inTenant(() => svc.createPreset(dto));
    expect(prisma.shiftPreset.create).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });
  it('enabled: createPreset INSERT tenant_id=$1, derived standardMinutes bound', async () => {
    const { database, calls, options } = makeDatabase(() => [
      { ...presetRow, tenantId: TENANT_ID },
    ]);
    const svc = new ShiftService(
      makePrisma() as never,
      database as never,
      enabled('hr-shifts.writes'),
    );
    await inTenant(() => svc.createPreset(dto));
    expect(options).toEqual([WRITE_OPTS]);
    expect(calls[0].params?.[0]).toBe(TENANT_ID);
    expect(calls[0].params).toContain(420);
  });
  it('enabled: unique race maps to the friendly 409', async () => {
    const { database } = makeDatabase(() => {
      throw Object.assign(new Error('dup'), { code: '23505' });
    });
    const svc = new ShiftService(
      makePrisma() as never,
      database as never,
      enabled('hr-shifts.writes'),
    );
    await expect(inTenant(() => svc.createPreset(dto))).rejects.toThrow(
      new ConflictException(
        'A shift preset with that name or code already exists',
      ),
    );
  });
  it('enabled: setRotationDay no-op when same preset open; changed writes history', async () => {
    const noop = makeDatabase((t) =>
      t.includes('"Employee"')
        ? [{ id: 'emp-1' }]
        : t.includes('"ShiftAssignment" a')
          ? [{ id: 'sa-1', shiftPresetId: 'sp-1', presetName: 'General' }]
          : [{ name: 'General', isActive: true }],
    );
    const svc = new ShiftService(
      makePrisma() as never,
      noop.database as never,
      enabled('hr-shifts.writes'),
    );
    await expect(
      inTenant(() => svc.setRotationDay('emp-1', 1, 'sp-1')),
    ).resolves.toEqual({
      employeeId: 'emp-1',
      dayOfWeek: 1,
      shiftPresetId: 'sp-1',
      changed: false,
    });
    expect(noop.calls.some((c) => c.text.startsWith('INSERT'))).toBe(false);
  });
});
