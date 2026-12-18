import { NotFoundException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { ShiftService } from '../hr-shifts.service';

/**
 * Packet44-B unit: 'hr-shifts.rotation-resolution' selector +
 * service dual-path (flag OFF = Prisma, context-less = Prisma,
 * enabled-but-unwired throws, getRotation 404/sort/duplicate-
 * latest shaping, resolveFor window params, explicit tenant_id
 * predicates on every SQL leg).
 */
const TENANT = '11111111-1111-4111-8111-111111111111';
const KEY = 'hr-shifts.rotation-resolution';
const REGISTRY = {
  [KEY]: { owner: 'drizzle-migration', description: 't', expiry: 't' },
  // Packet55-B: ensureEmployee probes this closure (off here,
  // so the Prisma-leg assertions below are unchanged).
  'hr-shifts.employee-existence': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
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

function fakeDb(answers: unknown[][]) {
  const calls: { sql: string; params: unknown[] }[] = [];
  let i = 0;
  const db = {
    withTenant: async (
      _tenantId: string,
      fn: (tx: {
        query: (s: string, p: unknown[]) => Promise<unknown[]>;
      }) => Promise<unknown>,
    ) =>
      fn({
        query: async (sql: string, params: unknown[]) => {
          calls.push({ sql, params });
          return answers[i++] ?? [];
        },
      }),
  };
  return { db: db as never, calls };
}

function service(opts: {
  on: boolean;
  answers?: unknown[][];
  wired?: boolean;
}) {
  const employeeFindFirst = jest.fn().mockResolvedValue({ id: 'emp-1' });
  const assignmentFindMany = jest.fn().mockResolvedValue([
    {
      dayOfWeek: 1,
      shiftPreset: {
        id: 'prisma-gen',
        name: 'General',
        code: 'GEN',
        startTime: '09:00',
        endTime: '17:00',
        graceMinutes: 10,
        breakMinutes: 60,
        standardMinutes: 420,
        overnight: false,
      },
    },
  ]);
  const prisma = {
    employee: { findFirst: employeeFindFirst },
    shiftAssignment: { findMany: assignmentFindMany },
  } as never;
  const { db, calls } = fakeDb(opts.answers ?? []);
  const svc = new ShiftService(
    prisma,
    opts.wired === false ? undefined : db,
    flags(opts.on),
  );
  return { svc, employeeFindFirst, assignmentFindMany, calls };
}

const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT, slug: 't' }, fn);

const DAY = new Date('2026-12-07T00:00:00.000Z'); // Monday

describe('packet44-B hr-shifts.rotation-resolution', () => {
  it('flag OFF serves Prisma even inside tenant context', async () => {
    const { svc, employeeFindFirst, calls } = service({ on: false });
    const result = await inTenant(() => svc.getRotation('emp-1'));
    expect(result.rotation[0].shift.id).toBe('prisma-gen');
    expect(employeeFindFirst).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(0);
  });

  it('flag ON without tenant context stays Prisma (pinned)', async () => {
    const { svc, employeeFindFirst, calls } = service({ on: true });
    const result = await svc.getRotation('emp-1');
    expect(result.rotation[0].shift.id).toBe('prisma-gen');
    expect(employeeFindFirst).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(0);
    const shift = await svc.resolveFor('emp-1', DAY);
    expect(shift?.startTime).toBe('09:00');
    expect(calls).toHaveLength(0);
  });

  it('enabled but unwired throws, no silent Prisma fallback', async () => {
    const { svc } = service({ on: true, wired: false });
    await expect(inTenant(() => svc.getRotation('emp-1'))).rejects.toThrow(
      'hr-shifts.rotation-resolution',
    );
    await expect(inTenant(() => svc.resolveFor('emp-1', DAY))).rejects.toThrow(
      'hr-shifts.rotation-resolution',
    );
  });

  it('flag ON getRotation: one tx, tenant-predicated, sorted, Prisma untouched', async () => {
    const { svc, employeeFindFirst, assignmentFindMany, calls } = service({
      on: true,
      answers: [
        [{ id: 'emp-1' }],
        [
          {
            dayOfWeek: 1,
            presetId: 'gen',
            presetName: 'General',
            presetCode: 'GEN',
          },
          {
            dayOfWeek: 3,
            presetId: 'old',
            presetName: 'Old',
            presetCode: 'OLD',
          },
          {
            dayOfWeek: 3,
            presetId: 'night',
            presetName: 'Night',
            presetCode: 'NGT',
          },
        ],
      ],
    });
    const result = await inTenant(() => svc.getRotation('emp-1'));
    // Duplicate open weekday: latest-effective row (last in the
    // pinned ASC order) wins the byDay fold.
    expect(result).toEqual({
      employeeId: 'emp-1',
      rotation: [
        { dayOfWeek: 1, shift: { id: 'gen', name: 'General', code: 'GEN' } },
        { dayOfWeek: 3, shift: { id: 'night', name: 'Night', code: 'NGT' } },
      ],
    });
    expect(employeeFindFirst).not.toHaveBeenCalled();
    expect(assignmentFindMany).not.toHaveBeenCalled();
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.sql).toContain('tenant_id = $1');
      expect(call.params).toEqual([TENANT, 'emp-1']);
    }
    expect(calls[1].sql).toContain('"effectiveTo" IS NULL');
    expect(calls[1].sql).toContain('ORDER BY a."dayOfWeek" ASC');
  });

  it('flag ON getRotation: missing employee -> identical 404, no list query', async () => {
    const { svc, calls } = service({ on: true, answers: [[]] });
    await expect(
      inTenant(() => svc.getRotation('nope')),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(inTenant(() => svc.getRotation('nope'))).rejects.toThrow(
      'Employee not found',
    );
    expect(calls).toHaveLength(2); // one probe per call, never the list
  });

  it('flag ON resolveFor: window params + DerivableShift shape', async () => {
    const row = {
      startTime: '22:00',
      endTime: '06:00',
      graceMinutes: 5,
      breakMinutes: 30,
      standardMinutes: 450,
      overnight: true,
    };
    const { svc, assignmentFindMany, calls } = service({
      on: true,
      answers: [[row]],
    });
    const result = await inTenant(() => svc.resolveFor('emp-1', DAY));
    expect(result).toEqual(row);
    expect(assignmentFindMany).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('tenant_id = $1');
    expect(calls[0].sql).toContain('ORDER BY a."effectiveFrom" DESC');
    expect(calls[0].sql).toContain('LIMIT 1');
    expect(calls[0].params).toEqual([
      TENANT,
      'emp-1',
      1,
      '2026-12-08T00:00:00.000Z',
      '2026-12-07T00:00:00.000Z',
    ]);
  });

  it('flag ON resolveFor: no assignment -> null', async () => {
    const { svc } = service({ on: true, answers: [[]] });
    await expect(
      inTenant(() => svc.resolveFor('emp-1', DAY)),
    ).resolves.toBeNull();
  });
});
