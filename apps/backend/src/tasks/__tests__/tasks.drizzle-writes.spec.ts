import { NotFoundException } from '@nestjs/common';
import { TasksService } from '../tasks.service';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';

/** Packet16-I 'tasks.writes': flag selection + SQL shape (fakes; golden = real-DB proof). */
const TENANT = '11111111-2222-4333-8444-555555555555';
const rawRow = {
  tenantId: TENANT, id: 'task-1', displayId: 'TASK-261217-0008',
  title: 'T', status: 'in progress', label: 'bug', priority: 'high',
  assignee: null, assignedEmployeeId: null, description: null,
  dueDate: null, estimatedMinutes: null, actualMinutes: 0,
  createdById: 'user-1', createdAt: new Date(), updatedAt: new Date(),
  createdBy__id: 'user-1', createdBy__firstName: 'A',
  createdBy__lastName: 'B', createdBy__email: 'a@b.c',
  assignedEmployee__id: null, assignedEmployee__employeeId: null,
  assignedEmployee__betterAuthUserId: null,
  assignedEmployee__profilePictureUrl: null,
};

function makePrisma() {
  return {
    task: {
      findFirst: jest.fn().mockResolvedValue({ id: 'task-1', displayId: 'TASK-261217-0007' }),
      create: jest.fn().mockResolvedValue({ id: 'prisma' }),
      update: jest.fn().mockResolvedValue({ id: 'prisma' }),
      delete: jest.fn().mockResolvedValue({}),
      deleteMany: jest.fn().mockResolvedValue({ count: 2 }),
      updateMany: jest.fn().mockResolvedValue({ count: 3 }),
    },
    taskTimeEntry: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: 'te-1' }),
    },
    userProfile: { findMany: jest.fn().mockResolvedValue([]) },
  } as any;
}

/** Queue of row-sets returned per tx.query call, in order. */
function makeDb(queue: Record<string, unknown>[][]) {
  const calls: { sql: string; params?: unknown[] }[] = [];
  const query = jest.fn(async (sql: string, params?: unknown[]) => {
    calls.push({ sql, params });
    return queue.length ? queue.shift() : [];
  });
  const withTenant = jest.fn(async (_t: string, fn: any, _o?: unknown) =>
    fn({ query }));
  return { database: { withTenant } as any, withTenant, calls };
}

const REG = {
  'tasks.writes': { owner: 'drizzle-migration', description: 'x', expiry: 'y' },
  'tasks.reports': { owner: 'drizzle-migration', description: 'x', expiry: 'y' },
  'tasks.timer': { owner: 'drizzle-migration', description: 'x', expiry: 'y' },
} as any;
const flagsOn = () => new ClosureFlagsService({
  env: { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'tasks.writes' } as any,
  registry: REG, auditLog: () => {}, warnLog: () => {},
});
const flagsOff = () => new ClosureFlagsService({
  env: {} as any, registry: REG, auditLog: () => {}, warnLog: () => {},
});
const inTenant = <T,>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT, slug: 't' }, fn);
const dto: any = { title: 'T', status: 'in_progress', label: 'bug', priority: 'high' };

describe('tasks.writes selection', () => {
  it('flag off: create/update/remove/bulk stay Prisma, db untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDb([]);
    const svc = new TasksService(prisma, database, flagsOff());
    await inTenant(async () => {
      await svc.create(dto, 'user-1');
      await svc.update('task-1', { title: 'X' } as any);
      await svc.remove('task-1');
      expect(await svc.bulkDelete(['a'])).toEqual({ message: '2 tasks deleted successfully' });
      expect(await svc.bulkUpdate(['a'], { status: 'done' }))
        .toEqual({ message: '3 tasks updated successfully' });
    });
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.task.create).toHaveBeenCalled();
  });

  it('flag on create: displayId max+1 in rw tx, AS alias, enum label, tenant $1', async () => {
    const prisma = makePrisma();
    const { database, withTenant, calls } = makeDb([
      [{ displayId: 'TASK-261217-0007' }], [], [rawRow],
    ]);
    const svc = new TasksService(prisma, database, flagsOn());
    const out: any = await inTenant(() => svc.create(dto, 'user-1'));
    expect(out.displayId).toBe('TASK-261217-0008');
    expect(out.status).toBe('in_progress'); // DB label mapped back
    expect(withTenant).toHaveBeenCalledWith(TENANT, expect.any(Function),
      { accessMode: 'read-write', operationClass: 'write' });
    expect(calls[0].sql).toContain('t.tenant_id = $1');
    expect(calls[1].sql).toContain('INSERT INTO "Task" AS t');
    expect(calls[1].params).toContain('in progress');
    expect(calls[1].params?.[0]).toBe(TENANT);
    expect(prisma.task.create).not.toHaveBeenCalled();
  });

  it('flag on update/remove: P2025 0-rows maps to NotFound; bulk counts', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDb([[], [], [{ id: 'a' }, { id: 'b' }], [{ id: 'a' }]]);
    const svc = new TasksService(prisma, database, flagsOn());
    await inTenant(async () => {
      await expect(svc.update('missing', { title: 'X' } as any))
        .rejects.toBeInstanceOf(NotFoundException);
      await expect(svc.remove('missing')).rejects.toBeInstanceOf(NotFoundException);
      expect(await svc.bulkDelete(['a', 'b', 'a']))
        .toEqual({ message: '2 tasks deleted successfully' });
      expect(await svc.bulkUpdate(['a'], { status: 'in_progress' }))
        .toEqual({ message: '1 tasks updated successfully' });
    });
    expect(calls[2].sql).toContain('id = ANY($2::text[])');
    expect(calls[3].params).toContain('in progress');
    expect(prisma.task.update).not.toHaveBeenCalled();
  });

  it('flag on: timer stays Prisma (exactly-once exclusion)', async () => {
    const prisma = makePrisma();
    prisma.task.findFirst.mockResolvedValue({ id: 'task-1', assignedEmployeeId: 'emp-1', status: 'in_progress' });
    const { database, withTenant } = makeDb([]);
    const svc = new TasksService(prisma, database, flagsOn());
    await inTenant(() => svc.startTimer('task-1', { employeeId: 'emp-1' } as any));
    expect(prisma.taskTimeEntry.create).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled but db unwired throws, no silent Prisma fallback', async () => {
    const svc = new TasksService(makePrisma(), undefined, flagsOn());
    await expect(inTenant(() => svc.bulkDelete(['a'])))
      .rejects.toThrow('tasks.writes');
  });
});
