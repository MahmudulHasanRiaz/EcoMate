import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { TasksService } from '../tasks.service';
import { WarehousesService } from '../../warehouses/warehouses.service';

/**
 * Packet35-B selector contract: 'tasks.timer', 'tasks.reports',
 * 'warehouses.bin-manage' (proposed keys, unregistered — registry
 * override mirrors coordinator registration). Flag OFF /
 * context-less = Prisma; enabled + tenant = SQL repo;
 * enabled + tenant + unwired throws. Golden twin-path proof is
 * in packet35b-residue.golden.spec.ts.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const KEYS = ['tasks.timer', 'tasks.reports', 'warehouses.bin-manage'];
const REGISTRY = Object.fromEntries(
  KEYS.map((k) => [
    k,
    { owner: 'drizzle-migration', description: 't', expiry: 't' },
  ]),
);
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: KEYS.join(',') }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT, slug: 't' }, fn);

const ENTRY = {
  tenantId: TENANT, id: 'te-1', taskId: 'task-1', employeeId: 'emp-1',
  startedAt: new Date(), endedAt: null, durationSec: 0,
  status: 'active', notes: null, source: 'manual',
  createdAt: new Date(), updatedAt: new Date(),
};
const BIN = {
  tenantId: TENANT, id: 'bin-1', warehouseId: 'wh-1', code: 'A1',
  zoneId: null, rackId: null, shelfId: null, isActive: true,
  createdAt: new Date(),
};

function fakeDb(calls: string[] = []) {
  return {
    calls,
    withTenant: async (_t: string, fn: any) =>
      fn({
        query: async (text: string) => {
          calls.push(text);
          if (text.includes('FROM "Task"') && text.includes('FOR UPDATE'))
            return [{ id: 'task-1', assignedEmployeeId: 'emp-1', status: 'in progress' }];
          if (text.includes('INSERT INTO "TaskTimeEntry"')) return [ENTRY];
          if (text.includes('FROM "BinLocation"')) return [BIN];
          if (text.includes('DELETE FROM "BinLocation"')) return [BIN];
          return [];
        },
      }),
  };
}

function prismaMock() {
  return {
    task: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'task-1', assignedEmployeeId: 'emp-1', status: 'in_progress',
      }),
      update: jest.fn().mockResolvedValue({}),
    },
    taskTimeEntry: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: 'te-prisma' }),
    },
    binLocation: {
      findFirst: jest.fn().mockResolvedValue({ ...BIN, physicalInventories: [], reservationAllocations: [], products: [], variants: [] }),
      delete: jest.fn().mockResolvedValue({ id: 'bin-prisma' }),
    },
    userProfile: { findMany: jest.fn().mockResolvedValue([]) },
  } as any;
}

describe('packet35-B selectors', () => {
  it('flag OFF: timer + bin delete stay Prisma', async () => {
    const prisma = prismaMock();
    const db = fakeDb();
    const tasks = new TasksService(prisma, db as never, flags(false));
    const wh = new WarehousesService(prisma, db as never, flags(false));
    await inTenant(() => tasks.startTimer('task-1', { employeeId: 'emp-1' }));
    await inTenant(() => wh.deleteBinLocation('bin-1'));
    expect(prisma.taskTimeEntry.create).toHaveBeenCalled();
    expect(prisma.binLocation.delete).toHaveBeenCalled();
    expect(db.calls).toHaveLength(0);
  });

  it('context-less: enabled still Prisma (pinned leg)', async () => {
    const prisma = prismaMock();
    const db = fakeDb();
    const tasks = new TasksService(prisma, db as never, flags(true));
    await tasks.startTimer('task-1', { employeeId: 'emp-1' });
    expect(prisma.taskTimeEntry.create).toHaveBeenCalled();
    expect(db.calls).toHaveLength(0);
  });

  it('enabled + tenant: SQL path, Prisma untouched, tenant_id bound', async () => {
    const prisma = prismaMock();
    const db = fakeDb();
    const tasks = new TasksService(prisma, db as never, flags(true));
    const wh = new WarehousesService(prisma, db as never, flags(true));
    const entry: any = await inTenant(() =>
      tasks.startTimer('task-1', { employeeId: 'emp-1' }),
    );
    expect(entry.id).toBe('te-1');
    expect(entry.employee).toBeUndefined();
    const bin: any = await inTenant(() => wh.deleteBinLocation('bin-1'));
    expect(bin.id).toBe('bin-1');
    expect(prisma.taskTimeEntry.create).not.toHaveBeenCalled();
    expect(prisma.binLocation.delete).not.toHaveBeenCalled();
    for (const sql of db.calls) {
      expect(sql).toMatch(/tenant_id = \$1|\(tenant_id,/);
      expect(sql).not.toMatch(/sql\.raw|salary|bankAccount|nidNumber/);
    }
  });

  it('enabled + tenant + unwired: throws, never silent Prisma', async () => {
    const prisma = prismaMock();
    const tasks = new TasksService(prisma, undefined, flags(true));
    const wh = new WarehousesService(prisma, undefined, flags(true));
    await expect(
      inTenant(() => tasks.startTimer('task-1', { employeeId: 'emp-1' })),
    ).rejects.toThrow('refusing to silently fall back to Prisma');
    await expect(
      inTenant(() => wh.deleteBinLocation('bin-1')),
    ).rejects.toThrow('refusing to silently fall back to Prisma');
    expect(prisma.taskTimeEntry.create).not.toHaveBeenCalled();
  });
});
