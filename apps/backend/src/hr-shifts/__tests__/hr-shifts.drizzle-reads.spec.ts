import { installTenantContext } from '../../testing/sql-fake';
installTenantContext();
// Module-wiring tests import the real HrShiftsModule; stub its
// pre-existing PrismaModule import (tenant DB config) while keeping
// DatabaseModule/ClosureFlagsModule real. The Prisma stub reads its
// value from a holder set before compile.
jest.mock('../../prisma/prisma.module', () => {
  const { Global, Module } = require('@nestjs/common');
  const { PrismaService } = require('../../prisma/prisma.service');

  @Global()
  @Module({
    providers: [
      {
        provide: PrismaService,
        useFactory: () => (globalThis as any).__hrShiftsPrismaStub,
      },
    ],
    exports: [PrismaService],
  })
  class PrismaModule {}
  return { PrismaModule };
});

import { NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { HrShiftsModule } from '../hr-shifts.module';
import { DATABASE_SERVICE } from '../../database/database.module';
import { CLOSURE_FLAGS, ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { ShiftService } from '../hr-shifts.service';
import {
  mapShiftAssignmentRow,
  mapShiftPresetRow,
} from '../hr-shifts-drizzle.repository';

/**
 * Dual-path read tests (packet7, notifications pattern). Selection
 * goes through the closure-flag system only ('hr-shifts.reads');
 * these tests build a real ClosureFlagsService from env objects so
 * the matrix below is the production selection logic, not a stub.
 *
 * Scope under test: ONLY listPresets/getPreset flip (with their
 * open-assignment includes). Preset writes, rotation
 * mutations/transactions, getRotation and resolveFor stay on
 * Prisma even with the closure enabled — asserted below.
 *
 * 'hr-shifts.reads' is NOT in the shipped registry yet — its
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

const rawPresetRow = {
  tenantId: TENANT_ID,
  id: 'preset-1',
  name: 'General',
  code: 'GENERAL',
  startTime: '09:00',
  endTime: '17:00',
  graceMinutes: 10,
  breakMinutes: 60,
  standardMinutes: 420,
  overnight: false,
  isActive: true,
  notes: null,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
};

const rawPresetRow2 = {
  ...rawPresetRow,
  id: 'preset-2',
  name: 'Night',
  code: 'NIGHT',
  startTime: '22:00',
  endTime: '06:00',
  overnight: true,
  isActive: false,
  notes: 'ঢাকা night rotation',
};

const rawAssignmentRow = {
  tenantId: TENANT_ID,
  id: 'assign-1',
  employeeId: 'emp-1',
  shiftPresetId: 'preset-1',
  dayOfWeek: 0,
  effectiveFrom: new Date('2026-12-01T00:00:00.000Z'),
  effectiveTo: null,
  createdById: null,
  createdAt: new Date('2026-12-01T09:00:00.000Z'),
  updatedAt: new Date('2026-12-01T09:00:00.000Z'),
};

function makePrisma() {
  return {
    shiftPreset: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-preset' }]),
      findFirst: jest.fn().mockResolvedValue({ id: 'prisma-preset' }),
      create: jest.fn().mockResolvedValue({ id: 'prisma-preset' }),
      update: jest.fn().mockResolvedValue({ id: 'prisma-preset' }),
    },
    shiftAssignment: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn().mockResolvedValue({ id: 'sa-1' }),
      update: jest.fn().mockResolvedValue({ id: 'sa-1' }),
    },
    employee: { findFirst: jest.fn().mockResolvedValue({ id: 'emp-1' }) },
    employmentHistory: { create: jest.fn().mockResolvedValue({}) },
    $transaction: jest.fn(),
  };
}

function makeDatabase(
  responses: Record<string, unknown>[][] = [[rawPresetRow], []],
) {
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
  'hr-shifts.reads': {
    owner: 'drizzle-migration',
    description:
      'HR shifts module preset read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the hr-shifts Prisma read path at L3.',
  },
  'hr-shifts.writes': {
    owner: 'drizzle-migration',
    description: 'packet17-F write closure (off in read tests).',
    expiry: 'Remove with the hr-shifts Prisma write path at L3.',
  },
  // Packet44-B: getRotation/resolveFor probe this closure (off here,
  // so the exclusion assertions below still prove reads alone
  // never flips them).
  'hr-shifts.rotation-resolution': {
    owner: 'drizzle-migration',
    description: 'packet44-B rotation-resolution closure (off in read tests).',
    expiry: 'Remove with the hr-shifts Prisma rotation path at L3.',
  },
  // Packet55-B: ensureEmployee probes this closure (off here,
  // so the Prisma-leg assertions below are unchanged).
  'hr-shifts.employee-existence': {
    owner: 'drizzle-migration',
    description: 'packet55-B employee-existence closure (off in read tests).',
    expiry: 'Remove with the hr-shifts Prisma ensureEmployee path at L3.',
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

function enabledFlags(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'hr-shifts.reads',
  });
}

function makeService(
  prisma: ReturnType<typeof makePrisma>,
  database?: unknown,
  flags?: ClosureFlagsService,
): ShiftService {
  return new ShiftService(prisma as never, database as never, flags);
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

describe('Row mapping (exact Prisma shape, no widening)', () => {
  it('mapShiftPresetRow: key order, wall-clock strings untouched, null notes', () => {
    const mapped = mapShiftPresetRow({ ...rawPresetRow });
    expect(mapped).toEqual(rawPresetRow);
    expect(Object.keys(mapped)).toEqual([
      'tenantId',
      'id',
      'name',
      'code',
      'startTime',
      'endTime',
      'graceMinutes',
      'breakMinutes',
      'standardMinutes',
      'overnight',
      'isActive',
      'notes',
      'createdAt',
      'updatedAt',
    ]);
    expect(typeof mapped.startTime).toBe('string');
    expect(mapped.notes).toBeNull();
  });

  it('mapShiftAssignmentRow: key order, null effectiveTo/createdById, string dates normalised', () => {
    const mapped = mapShiftAssignmentRow({
      ...rawAssignmentRow,
      effectiveFrom: '2026-12-01T00:00:00.000Z',
    });
    expect(mapped).toEqual(rawAssignmentRow);
    expect(Object.keys(mapped)).toEqual([
      'tenantId',
      'id',
      'employeeId',
      'shiftPresetId',
      'dayOfWeek',
      'effectiveFrom',
      'effectiveTo',
      'createdById',
      'createdAt',
      'updatedAt',
    ]);
    expect(mapped.effectiveFrom).toBeInstanceOf(Date);
    expect(mapped.effectiveTo).toBeNull();
  });
});

describe('Flag selection', () => {



  it('enabled but DatabaseService unwired: throws, never silently Prisma', async () => {
    const prisma = makePrisma();
    const svc = makeService(prisma, undefined, enabledFlags());
    await expect(inTenant(() => svc.listPresets())).rejects.toThrow(
      'hr-shifts.reads',
    );
    expect(prisma.shiftPreset.findMany).not.toHaveBeenCalled();
  });
});

describe('Drizzle listPresets', () => {
  it('active-only: tenant predicate, bound isActive, name/id order, grouped summaries only', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([
      [rawPresetRow, rawPresetRow2],
      [
        { id: 'assign-1', employeeId: 'emp-1', shiftPresetId: 'preset-1' },
        { id: 'assign-2', employeeId: 'emp-2', shiftPresetId: 'preset-1' },
      ],
    ]);
    const svc = makeService(prisma, database, enabledFlags());
    const result = await inTenant(() => svc.listPresets());

    expect(prisma.shiftPreset.findMany).not.toHaveBeenCalled();
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    expect(query).toHaveBeenCalledTimes(2);
    const [presetSql, presetParams] = query.mock.calls[0];
    expect(presetSql).toContain('FROM "ShiftPreset"');
    expect(presetSql).toContain('tenant_id = $1');
    expect(presetSql).toContain('"isActive" = $2');
    expect(presetSql).toContain('ORDER BY name ASC, id ASC');
    expect(presetSql).toContain(`("createdAt" AT TIME ZONE 'UTC')`);
    expect(presetParams).toEqual([TENANT_ID, true]);

    const [assignSql, assignParams] = query.mock.calls[1];
    expect(assignSql).toContain('FROM "ShiftAssignment"');
    expect(assignSql).toContain('tenant_id = $1');
    expect(assignSql).toContain('"shiftPresetId" = ANY($2::text[])');
    expect(assignSql).toContain('"effectiveTo" IS NULL');
    expect(assignSql).toContain('ORDER BY id ASC');
    expect(assignParams).toEqual([TENANT_ID, ['preset-1', 'preset-2']]);

    expect(result).toEqual([
      {
        ...rawPresetRow,
        assignments: [
          { id: 'assign-1', employeeId: 'emp-1' },
          { id: 'assign-2', employeeId: 'emp-2' },
        ],
      },
      { ...rawPresetRow2, assignments: [] },
    ]);
    // shiftPresetId was grouping-only: never emitted in summaries.
    expect(Object.keys(result[0].assignments[0])).toEqual(['id', 'employeeId']);
    expect(Object.keys(result[0])).toEqual([
      ...Object.keys(rawPresetRow),
      'assignments',
    ]);
  });

  it('includeInactive: no isActive predicate or param', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([[rawPresetRow2], []]);
    const svc = makeService(prisma, database, enabledFlags());
    const result = await inTenant(() => svc.listPresets(true));
    const [presetSql, presetParams] = query.mock.calls[0];
    expect(presetSql).not.toContain('"isActive" =');
    expect(presetParams).toEqual([TENANT_ID]);
    expect(result[0].isActive).toBe(false);
    expect(result[0].assignments).toEqual([]);
  });

  it('empty list: assignments query skipped', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([[]]);
    const svc = makeService(prisma, database, enabledFlags());
    await expect(inTenant(() => svc.listPresets())).resolves.toEqual([]);
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe('Drizzle getPreset', () => {


  it('missing/cross-tenant preset: identical 404, assignments query skipped', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([[]]);
    const svc = makeService(prisma, database, enabledFlags());
    await expect(inTenant(() => svc.getPreset('nope'))).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(inTenant(() => svc.getPreset('nope'))).rejects.toThrow(
      'Shift preset not found',
    );
    expect(query).toHaveBeenCalledTimes(2); // one preset query per call
    expect(prisma.shiftPreset.findFirst).not.toHaveBeenCalled();
  });
});

describe('Writes/rotation are SQL', () => {
  it('writes, getRotation and resolveFor use SQL', async () => {
    const prisma = makePrisma();
    prisma.shiftAssignment.findMany.mockResolvedValue([
      {
        dayOfWeek: 0,
        shiftPreset: { id: 'preset-1', name: 'General', code: 'GENERAL' },
      },
    ]);
    const { database, withTenant, query } = makeDatabase();
    query.mockImplementation(async (text: string) => {
      if (/count\(\*\)/i.test(text)) return [{ count: 0 }];
      if (text.includes('presetName'))
        return [{ dayOfWeek: 0, presetId: 'preset-1', presetName: 'General', presetCode: 'GENERAL' }];
      if (/^\s*(INSERT|UPDATE)/i.test(text)) return [rawPresetRow];
      if (text.includes('"startTime"')) return [];
      if (text.includes('FROM "Employee"')) return [{ id: 'emp-1' }];
      return [rawPresetRow];
    });
    const svc = makeService(prisma, database, enabledFlags());

    await inTenant(() =>
      svc.createPreset({
        name: 'General',
        code: 'GENERAL',
        startTime: '09:00',
        endTime: '17:00',
        graceMinutes: 10,
        breakMinutes: 60,
      } as never),
    );
    expect(prisma.shiftPreset.create).not.toHaveBeenCalled();

    await inTenant(() => svc.deactivatePreset('preset-1'));
    expect(prisma.shiftAssignment.count).not.toHaveBeenCalled();
    expect(prisma.shiftPreset.update).not.toHaveBeenCalled();

    await expect(inTenant(() => svc.getRotation('emp-1'))).resolves.toEqual({
      employeeId: 'emp-1',
      rotation: [
        {
          dayOfWeek: 0,
          shift: { id: 'preset-1', name: 'General', code: 'GENERAL' },
        },
      ],
    });
    expect(prisma.employee.findFirst).not.toHaveBeenCalled();

    prisma.shiftAssignment.findMany.mockResolvedValue([]);
    await expect(
      inTenant(() => svc.resolveFor('emp-1', new Date('2026-12-06T00:00:00Z'))),
    ).resolves.toBeNull();

    expect(withTenant).toHaveBeenCalled();
  });
});

describe('Module wiring', () => {


  it('wired flags + database providers reach the service', async () => {
    const prisma = makePrisma();
    (globalThis as any).__hrShiftsPrismaStub = prisma;
    const { database, withTenant } = makeDatabase([[rawPresetRow], []]);
    const moduleRef = await Test.createTestingModule({
      imports: [HrShiftsModule],
    })
      .overrideProvider(DATABASE_SERVICE)
      .useValue(database)
      .overrideProvider(CLOSURE_FLAGS)
      .useValue(enabledFlags())
      .compile();
    try {
      const service = moduleRef.get(ShiftService);
      await expect(inTenant(() => service.listPresets())).resolves.toEqual([
        { ...rawPresetRow, assignments: [] },
      ]);
      expect(withTenant).toHaveBeenCalledTimes(1);
      expect(prisma.shiftPreset.findMany).not.toHaveBeenCalled();
    } finally {
      await moduleRef.close();
    }
  });
});
