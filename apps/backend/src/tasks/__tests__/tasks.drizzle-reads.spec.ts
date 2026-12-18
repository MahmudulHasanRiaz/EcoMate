import { ForbiddenException, Global, Module, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { TasksModule } from '../tasks.module';
import { TasksService } from '../tasks.service';
import { PrismaService } from '../../prisma/prisma.service';
import { DATABASE_SERVICE } from '../../database/database.module';
import { CLOSURE_FLAGS, ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import {
  mapTaskRow,
  mapTaskTimeEntryRow,
} from '../tasks-drizzle.repository';

/**
 * Dual-path read tests (packet7, notifications pattern). Selection
 * goes through the closure-flag system only ('tasks.reads'); these
 * tests build a real ClosureFlagsService from env objects so the
 * matrix below is the production selection logic, not a stub.
 *
 * Scope under test: ONLY findAll/findOne flip. Every write and
 * timer/time-entry mutation (incl. internal existence checks) and
 * the getTimeEntries / getEmployeeTaskList /
 * getProductivityReport reads stay on Prisma even with the closure
 * enabled — asserted below. attachTaskIdentities (UserProfile via
 * Prisma) runs on both paths, so prisma.userProfile.findMany is
 * expected on the Drizzle path too; prisma.task.* is not.
 *
 * 'tasks.reads' is NOT in the shipped registry yet — its registry
 * entry and env pass-throughs land in the integration packet,
 * which this batch must not touch. Every test therefore passes an
 * injected registry containing the key; there is deliberately no
 * real-shipped-registry test. Fakes only for
 * Prisma/DatabaseService: these prove flag selection, SQL/parameter
 * shape and row shape logic — they are NOT golden/equivalence
 * proof against a real DB (DEC-22), which must pass on staging
 * before the flag is turned on anywhere.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

/** Raw tx.query row: DB enum label 'in progress', prefixed includes. */
const rawTaskRow = {
  tenantId: TENANT_ID,
  id: 'task-1',
  displayId: 'TASK-261217-0001',
  title: 'Fix checkout',
  status: 'in progress',
  label: 'bug',
  priority: 'high',
  assignee: null,
  assignedEmployeeId: 'emp-1',
  description: 'desc',
  dueDate: new Date('2026-12-20T00:00:00.000Z'),
  estimatedMinutes: 90,
  actualMinutes: 45,
  createdById: 'user-1',
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
  createdBy__id: 'user-1',
  createdBy__firstName: 'Ayesha',
  createdBy__lastName: 'Rahman',
  createdBy__email: 'ayesha@example.com',
  assignedEmployee__id: 'emp-1',
  assignedEmployee__employeeId: 'EMP-001',
  assignedEmployee__betterAuthUserId: 'central-1',
  assignedEmployee__profilePictureUrl: null,
};

const rawEntryRow = {
  tenantId: TENANT_ID,
  id: 'te-1',
  taskId: 'task-1',
  employeeId: 'emp-1',
  startedAt: new Date('2026-12-03T09:00:00.000Z'),
  endedAt: null,
  durationSec: 600,
  status: 'active',
  notes: null,
  source: 'manual',
  createdAt: new Date('2026-12-03T09:00:00.000Z'),
  updatedAt: new Date('2026-12-03T09:10:00.000Z'),
  employee__id: 'emp-1',
  employee__employeeId: 'EMP-001',
  employee__betterAuthUserId: 'central-1',
};

/** Prisma-shaped task (status already 'in_progress'). */
const prismaTask = {
  tenantId: TENANT_ID,
  id: 'task-1',
  displayId: 'TASK-261217-0001',
  title: 'Fix checkout',
  status: 'in_progress',
  label: 'bug',
  priority: 'high',
  assignee: null,
  assignedEmployeeId: 'emp-1',
  description: 'desc',
  dueDate: new Date('2026-12-20T00:00:00.000Z'),
  estimatedMinutes: 90,
  actualMinutes: 45,
  createdById: 'user-1',
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
  createdBy: {
    id: 'user-1',
    firstName: 'Ayesha',
    lastName: 'Rahman',
    email: 'ayesha@example.com',
  },
  assignedEmployee: {
    id: 'emp-1',
    employeeId: 'EMP-001',
    betterAuthUserId: 'central-1',
    profilePictureUrl: null,
  },
};

const attachedEmployee = {
  ...prismaTask.assignedEmployee,
  betterAuthUser: { name: 'Ayesha Rahman', email: 'ayesha@example.com', image: null },
};

function makePrisma() {
  return {
    task: {
      findMany: jest.fn().mockResolvedValue([prismaTask]),
      findFirst: jest.fn().mockResolvedValue(prismaTask),
      count: jest.fn().mockResolvedValue(41),
      create: jest.fn().mockResolvedValue(prismaTask),
      update: jest.fn().mockResolvedValue(prismaTask),
      delete: jest.fn().mockResolvedValue(prismaTask),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      groupBy: jest.fn().mockResolvedValue([]),
    },
    taskTimeEntry: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn().mockResolvedValue({ id: 'te-new' }),
      update: jest.fn().mockResolvedValue({ id: 'te-1' }),
      groupBy: jest.fn().mockResolvedValue([]),
    },
    employee: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
    },
    userProfile: {
      findMany: jest.fn().mockResolvedValue([
        {
          betterAuthUserId: 'central-1',
          firstName: 'Ayesha',
          lastName: 'Rahman',
          email: 'ayesha@example.com',
        },
      ]),
    },
  };
}

function makeDatabase(responses: Record<string, unknown>[][] = [[rawTaskRow]]) {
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
  'tasks.timer': { owner: 'drizzle-migration', description: 'x', expiry: 'y' },
  'tasks.reports': { owner: 'drizzle-migration', description: 'x', expiry: 'y' },
  'tasks.writes': {
    owner: 'drizzle-migration',
    description: 'Packet16-I write closure (default off in read tests).',
    expiry: 'Remove with the tasks Prisma write path at L3.',
  },
  'tasks.reads': {
    owner: 'drizzle-migration',
    description: 'Tasks module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the tasks Prisma read path at L3.',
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
    DRIZZLE_CLOSURES: 'tasks.reads',
  });
}

function makeService(
  prisma: ReturnType<typeof makePrisma>,
  database?: unknown,
  flags?: ClosureFlagsService,
): TasksService {
  return new TasksService(prisma as never, database as never, flags);
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

describe('Row mapping (exact Prisma shape, no widening)', () => {
  it('mapTaskRow: key order, in-progress label, nested includes', () => {
    const mapped = mapTaskRow({ ...rawTaskRow });
    expect(mapped).toEqual(prismaTask);
    expect(Object.keys(mapped)).toEqual([
      'tenantId', 'id', 'displayId', 'title', 'status', 'label',
      'priority', 'assignee', 'assignedEmployeeId', 'description',
      'dueDate', 'estimatedMinutes', 'actualMinutes', 'createdById',
      'createdAt', 'updatedAt', 'createdBy', 'assignedEmployee',
    ]);
    expect(mapped.status).toBe('in_progress');
    expect(Object.keys(mapped.createdBy!)).toEqual([
      'id', 'firstName', 'lastName', 'email',
    ]);
    expect(Object.keys(mapped.assignedEmployee!)).toEqual([
      'id', 'employeeId', 'betterAuthUserId', 'profilePictureUrl',
    ]);
  });

  it('mapTaskRow: null includes and nullable scalars stay null', () => {
    const mapped = mapTaskRow({
      ...rawTaskRow,
      status: 'todo',
      assignedEmployeeId: null,
      description: null,
      dueDate: null,
      estimatedMinutes: null,
      createdBy__id: null,
      assignedEmployee__id: null,
    });
    expect(mapped.status).toBe('todo');
    expect(mapped.dueDate).toBeNull();
    expect(mapped.estimatedMinutes).toBeNull();
    expect(mapped.createdBy).toBeNull();
    expect(mapped.assignedEmployee).toBeNull();
  });

  it('mapTaskTimeEntryRow: key order, null endedAt, nested employee', () => {
    const mapped = mapTaskTimeEntryRow({ ...rawEntryRow });
    expect(Object.keys(mapped)).toEqual([
      'tenantId', 'id', 'taskId', 'employeeId', 'startedAt', 'endedAt',
      'durationSec', 'status', 'notes', 'source', 'createdAt',
      'updatedAt', 'employee',
    ]);
    expect(mapped.endedAt).toBeNull();
    expect(mapped.employee).toEqual({
      id: 'emp-1',
      employeeId: 'EMP-001',
      betterAuthUserId: 'central-1',
    });
    expect(
      mapTaskTimeEntryRow({ ...rawEntryRow, employee__id: null }).employee,
    ).toBeNull();
  });
});

describe('TasksService closure-flag read selection', () => {
  it('default off: findAll/findOne stay on Prisma with exact args, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database, makeFlags({}));

    const list = await service.findAll({
      page: 2, perPage: 20, search: 'fix', status: 'in_progress',
      label: 'bug', priority: 'high', assignedEmployeeId: 'emp-1',
      sort: 'dueDate', order: 'asc',
    });
    expect(prisma.task.findMany).toHaveBeenCalledWith({
      where: {
        OR: [
          { title: { contains: 'fix', mode: 'insensitive' } },
          { description: { contains: 'fix', mode: 'insensitive' } },
        ],
        status: 'in_progress',
        label: 'bug',
        priority: 'high',
        assignedEmployeeId: 'emp-1',
      },
      skip: 20,
      take: 20,
      orderBy: { dueDate: 'asc' },
      include: expect.anything(),
    });
    expect(list.meta).toEqual({ total: 41, page: 2, perPage: 20, totalPages: 3 });
    expect(list.data[0].assignedEmployee).toEqual(attachedEmployee);

    const detail: any = await service.findOne('task-1');
    expect(prisma.task.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'task-1' } }),
    );
    expect(detail.assignedEmployee).toEqual(attachedEmployee);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('default off: missing task still throws the Prisma-path 404', async () => {
    const prisma = makePrisma();
    prisma.task.findFirst.mockResolvedValue(null);
    const service = makeService(prisma, undefined, makeFlags({}));
    await expect(service.findOne('nope')).rejects.toThrow(NotFoundException);
    await expect(service.findOne('nope')).rejects.toThrow('Task not found');
  });

  it('flags/database unwired: Prisma path still works (existing constructor shape)', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma);
    await expect(service.findAll({})).resolves.toMatchObject({
      meta: { total: 41, page: 1, perPage: 10, totalPages: 5 },
    });
    expect(prisma.task.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ skip: 0, take: 10, orderBy: { createdAt: 'desc' } }),
    );
  });

  it('master off: list entry and override alone never enable Drizzle', async () => {
    for (const env of [
      { DRIZZLE_CLOSURES: 'tasks.reads' },
      { DRIZZLE_CLOSURE_TASKS_READS: 'true' },
    ]) {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase();
      const service = makeService(prisma, database, makeFlags(env));
      await expect(inTenant(() => service.findAll({}))).resolves.toMatchObject({
        meta: { total: 41 },
      });
      expect(withTenant).not.toHaveBeenCalled();
    }
  });

  it('list enable: findAll filters/search/sort/paginates in one tx, exact data/meta', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([
      [rawTaskRow],
      [{ total: '41' }],
    ]);
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() =>
      service.findAll({
        page: 2, perPage: 20, search: 'a%b_c\\d', status: 'in_progress',
        label: 'bug', priority: 'high', assignedEmployeeId: 'emp-1',
        sort: 'dueDate', order: 'asc',
      }),
    );

    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    expect(query).toHaveBeenCalledTimes(2);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "Task" t');
    expect(sql).toContain('t.tenant_id AS "tenantId"');
    expect(sql).toContain(`(t."dueDate" AT TIME ZONE 'UTC')`);
    expect(sql).toContain(
      'LEFT JOIN "User" cb ON cb.id = t."createdById" AND cb.tenant_id = $1',
    );
    expect(sql).toContain(
      'LEFT JOIN "Employee" ae ON ae.id = t."assignedEmployeeId" AND ae.tenant_id = $1',
    );
    expect(sql).toContain('WHERE t.tenant_id = $1');
    expect(sql).toContain(`t.title ILIKE $2 ESCAPE '\\'`);
    expect(sql).toContain(`t.description ILIKE $2 ESCAPE '\\'`);
    expect(sql).toContain('t.status = $3::"TaskStatus"');
    expect(sql).toContain('t.label = $4::"TaskLabel"');
    expect(sql).toContain('t.priority = $5::"TaskPriority"');
    expect(sql).toContain('t."assignedEmployeeId" = $6');
    expect(sql).toContain('ORDER BY t."dueDate" ASC NULLS LAST, t.id ASC');
    expect(sql).toContain('LIMIT $7 OFFSET $8');
    // Search/filter values bound, never interpolated; ILIKE needle
    // escaped; status bound as the DB label 'in progress'.
    expect(sql).not.toContain('a%b');
    expect(params).toEqual([
      TENANT_ID, '%a\\%b\\_c\\\\d%', 'in progress', 'bug', 'high',
      'emp-1', 20, 20,
    ]);

    const [countSql, countParams] = query.mock.calls[1];
    expect(countSql).toContain('SELECT count(*)::text AS total FROM "Task" t');
    expect(countSql).not.toContain('JOIN');
    expect(countParams).toEqual([
      TENANT_ID, '%a\\%b\\_c\\\\d%', 'in progress', 'bug', 'high', 'emp-1',
    ]);

    expect(result.meta).toEqual({ total: 41, page: 2, perPage: 20, totalPages: 3 });
    expect(result.data).toEqual([
      { ...prismaTask, assignedEmployee: attachedEmployee },
    ]);
    // Task read moved; identity attach still Prisma on both paths.
    expect(prisma.task.findMany).not.toHaveBeenCalled();
    expect(prisma.task.count).not.toHaveBeenCalled();
    expect(prisma.userProfile.findMany).toHaveBeenCalledTimes(1);
  });

  it('list enable: findAll defaults (createdAt desc, no filters) + perPage clamp', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([[], [{ total: '0' }]]);
    const service = makeService(prisma, database, listEnabledFlags());

    const empty = await inTenant(() => service.findAll({ perPage: 500 }));
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('WHERE t.tenant_id = $1 ORDER BY');
    expect(sql).toContain('ORDER BY t."createdAt" DESC NULLS FIRST, t.id DESC');
    expect(sql).toContain('LIMIT $2 OFFSET $3');
    expect(params).toEqual([TENANT_ID, 100, 0]);
    expect(query.mock.calls[1][1]).toEqual([TENANT_ID]);
    expect(empty).toEqual({
      data: [],
      meta: { total: 0, page: 1, perPage: 100, totalPages: 0 },
    });
  });

  it('list enable: invalid enum/sort/order errors like Prisma validation, no query', async () => {
    for (const queryInput of [
      { status: 'in progress' }, // DB label: Prisma rejects it
      { status: 'nope' },
      { label: 'nope' },
      { priority: 'urgent' },
      { sort: 'createdBy' }, // relation, not a scalar
      { sort: 'id; DROP TABLE "Task"' },
      { order: 'sideways' },
    ]) {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase();
      const service = makeService(prisma, database, listEnabledFlags());
      await expect(
        inTenant(() => service.findAll(queryInput)),
      ).rejects.toThrow(/Invalid task/);
      expect(withTenant).not.toHaveBeenCalled();
      expect(prisma.task.findMany).not.toHaveBeenCalled();
    }
  });

  it('list enable: findOne detail + latest-20 entries in one tx, exact shape', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([
      [rawTaskRow],
      [rawEntryRow],
    ]);
    const service = makeService(prisma, database, listEnabledFlags());

    const result: any = await inTenant(() => service.findOne('task-1'));

    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    expect(query).toHaveBeenCalledTimes(2);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('WHERE t.tenant_id = $1 AND t.id = $2 LIMIT 1');
    expect(params).toEqual([TENANT_ID, 'task-1']);

    const [entrySql, entryParams] = query.mock.calls[1];
    expect(entrySql).toContain('FROM "TaskTimeEntry" te');
    expect(entrySql).toContain(
      'LEFT JOIN "Employee" e ON e.id = te."employeeId" AND e.tenant_id = $1',
    );
    expect(entrySql).toContain('WHERE te.tenant_id = $1 AND te."taskId" = $2');
    expect(entrySql).toContain('ORDER BY te."startedAt" DESC, te.id DESC LIMIT 20');
    expect(entryParams).toEqual([TENANT_ID, 'task-1']);

    expect(result.status).toBe('in_progress');
    expect(result.assignedEmployee).toEqual(attachedEmployee);
    expect(result.timeEntries).toHaveLength(1);
    expect(result.timeEntries[0].id).toBe('te-1');
    expect(result.timeEntries[0].employee).toEqual({
      id: 'emp-1',
      employeeId: 'EMP-001',
      betterAuthUserId: 'central-1',
      betterAuthUser: {
        name: 'Ayesha Rahman',
        email: 'ayesha@example.com',
        image: null,
      },
    });
    expect(prisma.task.findFirst).not.toHaveBeenCalled();
  });

  it('list enable: findOne missing/cross-tenant task throws the same 404, entries not queried', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([[]]);
    const service = makeService(prisma, database, listEnabledFlags());

    await expect(inTenant(() => service.findOne('nope'))).rejects.toThrow(
      NotFoundException,
    );
    await expect(inTenant(() => service.findOne('nope'))).rejects.toThrow(
      'Task not found',
    );
    expect(query).toHaveBeenCalledTimes(2); // one task query per call
    expect(prisma.task.findFirst).not.toHaveBeenCalled();
  });

  it('override true enables; override false beats list entry (rollback lever)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([[rawTaskRow], [{ total: '1' }]]);
    const enabled = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURE_TASKS_READS: 'true',
      }),
    );
    await expect(inTenant(() => enabled.findAll({}))).resolves.toMatchObject({
      meta: { total: 1 },
    });
    expect(withTenant).toHaveBeenCalledTimes(1);

    const rolledBack = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'tasks.reads',
        DRIZZLE_CLOSURE_TASKS_READS: 'false',
      }),
    );
    await expect(inTenant(() => rolledBack.findAll({}))).resolves.toMatchObject({
      meta: { total: 41 },
    });
    expect(withTenant).toHaveBeenCalledTimes(1);
  });

  it('cohort match reads via Drizzle; mismatch/no-context stays Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([[rawTaskRow], [{ total: '1' }]]);
    const cohort = (tenants: string) =>
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'tasks.reads',
        DRIZZLE_CLOSURE_TASKS_READS_TENANTS: tenants,
      });

    const matched = makeService(prisma, database, cohort(`${OTHER_TENANT_ID},${TENANT_ID}`));
    await expect(inTenant(() => matched.findAll({}))).resolves.toMatchObject({
      meta: { total: 1 },
    });
    expect(withTenant).toHaveBeenCalledTimes(1);

    const mismatched = makeService(prisma, database, cohort(OTHER_TENANT_ID));
    await expect(inTenant(() => mismatched.findAll({}))).resolves.toMatchObject({
      meta: { total: 41 },
    });

    const noContext = makeService(prisma, database, cohort(TENANT_ID));
    await expect(noContext.findAll({})).resolves.toMatchObject({
      meta: { total: 41 },
    });
    expect(withTenant).toHaveBeenCalledTimes(1);
  });

  it('enabled but DatabaseService not wired: throws, no silent Prisma fallback', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma, undefined, listEnabledFlags());
    await expect(inTenant(() => service.findAll({}))).rejects.toThrow(
      /not wired into TasksModule/,
    );
    await expect(inTenant(() => service.findOne('task-1'))).rejects.toThrow(
      /not wired into TasksModule/,
    );
    expect(prisma.task.findMany).not.toHaveBeenCalled();
    expect(prisma.task.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: Drizzle error surfaces, never falls back to Prisma', async () => {
    const prisma = makePrisma();
    const boom = new Error('connection refused');
    const database = { withTenant: jest.fn().mockRejectedValue(boom) };
    const service = makeService(prisma, database, listEnabledFlags());

    await expect(inTenant(() => service.findAll({}))).rejects.toBe(boom);
    await expect(inTenant(() => service.findOne('task-1'))).rejects.toBe(boom);
    expect(prisma.task.findMany).not.toHaveBeenCalled();
    expect(prisma.task.findFirst).not.toHaveBeenCalled();
  });

  it('enabled without tenant context: fails before any query', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database, listEnabledFlags());

    const err = await service.findAll({}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toMatchObject({
      code: 'TENANT_CONTEXT_REQUIRED',
      message: 'Tenant context is required',
    });
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.task.findMany).not.toHaveBeenCalled();
  });

  it('enabled: writes, timers and excluded reads stay on Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database, listEnabledFlags());

    await inTenant(() => service.update('task-1', { title: 'New' } as never));
    expect(prisma.task.update).toHaveBeenCalledTimes(1);

    await inTenant(() => service.remove('task-1'));
    expect(prisma.task.delete).toHaveBeenCalledWith({ where: { id: 'task-1' } });

    await inTenant(() => service.bulkDelete(['task-1']));
    expect(prisma.task.deleteMany).toHaveBeenCalledTimes(1);

    await inTenant(() => service.bulkUpdate(['task-1'], { status: 'done' }));
    expect(prisma.task.updateMany).toHaveBeenCalledTimes(1);

    // Timer mutation: existence checks + create stay Prisma.
    prisma.task.findFirst.mockResolvedValue({
      id: 'task-1', assignedEmployeeId: 'emp-1', status: 'in_progress',
    });
    await inTenant(() =>
      service.startTimer('task-1', { employeeId: 'emp-1' } as never),
    );
    expect(prisma.taskTimeEntry.create).toHaveBeenCalledTimes(1);

    await inTenant(() =>
      service.logTime('task-1', { employeeId: 'emp-1', durationMinutes: 30 } as never),
    );
    expect(prisma.taskTimeEntry.create).toHaveBeenCalledTimes(2);

    // Excluded reads stay Prisma in this batch.
    prisma.task.findFirst.mockResolvedValue(prismaTask);
    await inTenant(() => service.getTimeEntries('task-1'));
    // 1 from logTime's recalcActualMinutes + 1 from getTimeEntries.
    expect(prisma.taskTimeEntry.findMany).toHaveBeenCalledTimes(2);

    await inTenant(() => service.getEmployeeTaskList('emp-1', {}));
    expect(prisma.task.findMany).toHaveBeenCalledTimes(1);

    await inTenant(() => service.getProductivityReport({}));
    expect(prisma.employee.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.task.groupBy).toHaveBeenCalledTimes(2);

    expect(withTenant).not.toHaveBeenCalled();
  });

  describe('module wiring', () => {
    const savedEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...savedEnv };
    });

    function stubModule(prisma: ReturnType<typeof makePrisma>) {
      // PrismaModule is @Global in the real app.
      @Global()
      @Module({
        providers: [{ provide: PrismaService, useValue: prisma }],
        exports: [PrismaService],
      })
      class StubModule {}
      return StubModule;
    }

    it('flag-off boot needs no DB URL and reads via Prisma', async () => {
      delete process.env.DATABASE_URL;
      delete process.env.TENANT_DATABASE_URL;
      delete process.env.DRIZZLE_DATABASE_ENABLED;
      delete process.env.DRIZZLE_CLOSURES;
      delete process.env.DRIZZLE_CLOSURE_TASKS_READS;
      const prisma = makePrisma();
      // Flags overridden with the injected registry: 'tasks.reads'
      // is not in the shipped registry until the integration
      // packet, so the real provider would (correctly) throw on
      // the unknown key in test env. Everything else is the real
      // module wiring.
      const moduleRef = await Test.createTestingModule({
        imports: [stubModule(prisma), TasksModule],
      })
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(makeFlags({}))
        .compile();
      try {
        const service = moduleRef.get(TasksService);
        await expect(service.findAll({})).resolves.toMatchObject({
          meta: { total: 41 },
        });
        expect(prisma.task.findMany).toHaveBeenCalledTimes(1);
      } finally {
        await moduleRef.close();
      }
    });

    it('wired flags + database providers reach the service', async () => {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase([
        [rawTaskRow],
        [{ total: '1' }],
      ]);
      const moduleRef = await Test.createTestingModule({
        imports: [stubModule(prisma), TasksModule],
      })
        .overrideProvider(DATABASE_SERVICE)
        .useValue(database)
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(listEnabledFlags())
        .compile();
      try {
        const service = moduleRef.get(TasksService);
        await expect(inTenant(() => service.findAll({}))).resolves.toMatchObject({
          meta: { total: 1 },
        });
        expect(withTenant).toHaveBeenCalledTimes(1);
        expect(prisma.task.findMany).not.toHaveBeenCalled();
      } finally {
        await moduleRef.close();
      }
    });
  });
});
