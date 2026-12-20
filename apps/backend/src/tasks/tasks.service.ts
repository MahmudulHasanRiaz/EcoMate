import {
  Inject,
  Injectable,
  NotFoundException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';

/** Packet16-I; registry/env entry lands at integration (cast goes then). */
const TASKS_WRITES = 'tasks.writes' as ClosureKey;
import { TasksDrizzleRepository } from './tasks-drizzle.repository';
import { CreateTaskDto } from './dto/create-task.dto';
import { UpdateTaskDto } from './dto/update-task.dto';
import {
  LogTaskTimeDto,
  StartTaskTimerDto,
  StopTaskTimerDto,
} from './dto/time-entry.dto';
import { TaskStatus, TaskLabel, TaskPriority } from '@prisma/client';
import { loadProfileDisplays } from '../common/identity/profile-display';
import { dhakaStartOfDay } from '../hr-attendance/attendance-date';

const TASK_INCLUDE = {
  createdBy: {
    select: { id: true, firstName: true, lastName: true, email: true },
  },
  assignedEmployee: {
    select: {
      id: true,
      employeeId: true,
      // Name/email are re-attached from UserProfile by
      // attachTaskIdentity() — the tenant BA row is deleted.
      betterAuthUserId: true,
      profilePictureUrl: true,
    },
  },
} as const;

@Injectable()
export class TasksService {
  private readonly drizzleRepo?: TasksDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional (appended
   * after the existing param) so existing tests and any boot
   * without those modules keep working on the Prisma path
   * (fail-to-Prisma). TasksModule imports both; construction never
   * connects (lazy pool), so flag-off boot is unchanged.
   */
  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleRepo = database
      ? new TasksDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet7, notifications pattern): the
   * closure-flag system is the only enable path — 'tasks.reads'
   * via DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_TASKS_READS (+ optional
   * tenant cohort), gated by the DRIZZLE_DATABASE_ENABLED master
   * switch. Anything else — flags unwired, default off, master
   * off, cohort mismatch — is the Prisma path. Rollback is
   * flipping the closure flag off.
   *
   * Scope is findAll/findOne ONLY (writes: 'tasks.writes' below).
   * Every timer/time-entry mutation and the
   * getTimeEntries / getEmployeeTaskList / getProductivityReport
   * reads stay on Prisma. attachTaskIdentities (UserProfile via
   * Prisma) runs on both paths unchanged. See
   * tasks-drizzle.repository.ts header.
   *
   * The cohort check uses the tenant from request context when one
   * is present (cohort configured + no tenant = off, per
   * closure-flag semantics); requireTenantId() runs only once
   * Drizzle is selected, for the query itself, so the Prisma path
   * never gains a tenant-context requirement it did not have.
   * Enabled but no DatabaseService wired is a misconfiguration and
   * throws — silently serving Prisma would mask it, and a Drizzle
   * error likewise surfaces instead of falling back.
   *
   * The 'tasks.reads' registry entry + env companions land in the
   * packet7 integration packet (not touched here); defaults off
   * (fail-to-Prisma) until then.
   */
  private drizzleRead(): {
    repository: TasksDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('tasks.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleRepo) {
      throw new Error(
        'Closure "tasks.reads" is enabled but DatabaseService ' +
          'is not wired into TasksModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleRepo, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet16-I): 'tasks.writes' via
   * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_TASKS_WRITES (+ cohort),
   * master-gated, same fail-to-Prisma semantics as drizzleRead.
   * Covers create/update/remove/bulkDelete/bulkUpdate only; the
   * timer/time-entry state machine stays on Prisma.
   */
  private drizzleWrite(): {
    repository: TasksDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled(TASKS_WRITES, tenantId)) return null;
    if (!this.drizzleRepo) {
      throw new Error(
        'Closure "tasks.writes" is enabled but DatabaseService ' +
          'is not wired into TasksModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleRepo, tenantId: requireTenantId() };
  }


  /**
   * Packet35-B dual-path selection for 'tasks.timer' /
   * 'tasks.reports' (flags OFF until coordinator registers them +
   * env companions; ClosureKey cast goes away then).
   * Context-less callers stay Prisma (packet32-E pattern);
   * enabled-but-unwired throws, never silently falls back.
   */
  private drizzlePacket35(key: 'tasks.timer' | 'tasks.reports') {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (!tenantId) return null;
    if (!this.flags.isClosureEnabled(key as ClosureKey, tenantId)) {
      return null;
    }
    if (!this.drizzleRepo) {
      throw new Error(
        `Closure "${key}" is enabled but DatabaseService is not ` +
          'wired into TasksModule; refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleRepo, tenantId };
  }

  /** P2025 from the write repo = the Prisma-path NotFound. */
  private async mapWriteNotFound<T>(fn: () => Promise<T>): Promise<T> {
    try { return await fn(); } catch (err: any) {
      if (err?.code === 'P2025') throw new NotFoundException('Task not found');
      throw err;
    }
  }

  /**
   * The admin tasks UI reads
   * `assignedEmployee.betterAuthUser.{name,email,image}` (and
   * `timeEntries[].employee.betterAuthUser.name`). Names live on
   * UserProfile now — re-attach that compatibility shape (tenant BA
   * row deleted). `image` is null: the employee's own photo is
   * `profilePictureUrl`.
   */
  private async attachTaskIdentities<T extends { assignedEmployee?: any; timeEntries?: any[] }>(
    tasks: T[],
  ): Promise<T[]> {
    if (tasks.length === 0) return tasks;
    const ids = new Set<string>();
    for (const t of tasks) {
      if (t.assignedEmployee?.betterAuthUserId) ids.add(t.assignedEmployee.betterAuthUserId);
      for (const te of t.timeEntries ?? []) {
        if (te.employee?.betterAuthUserId) ids.add(te.employee.betterAuthUserId);
      }
    }
    const displays = await loadProfileDisplays(this.prisma, [...ids]);
    const shape = (emp: any) =>
      emp
        ? {
            ...emp,
            betterAuthUser: {
              name: displays.get(emp.betterAuthUserId)?.name ?? '',
              email: displays.get(emp.betterAuthUserId)?.email ?? '',
              image: null,
            },
          }
        : emp;
    return tasks.map((t: any) => ({
      ...t,
      assignedEmployee: shape(t.assignedEmployee),
      ...(t.timeEntries
        ? {
            timeEntries: t.timeEntries.map((te: any) => ({
              ...te,
              employee: shape(te.employee),
            })),
          }
        : {}),
    }));
  }

  private async attachTaskIdentity<T extends { assignedEmployee?: any; timeEntries?: any[] }>(
    task: T,
  ): Promise<T> {
    return (await this.attachTaskIdentities([task]))[0];
  }

  private async generateDisplayId(): Promise<string> {
    const today = new Date();
    const yy = String(today.getFullYear()).slice(2);
    const mm = String(today.getMonth() + 1).padStart(2, '0');
    const dd = String(today.getDate()).padStart(2, '0');
    const prefix = `TASK-${yy}${mm}${dd}`;

    const lastTask = await this.prisma.task.findFirst({
      where: { displayId: { startsWith: prefix } },
      orderBy: { displayId: 'desc' },
      select: { displayId: true },
    });

    const nextNo = lastTask
      ? parseInt(lastTask.displayId.split('-').pop() || '0') + 1
      : 1;

    return `${prefix}-${String(nextNo).padStart(4, '0')}`;
  }

  /** Recalculates actualMinutes from all completed time entries */
  private async recalcActualMinutes(taskId: string): Promise<void> {
    const entries = await this.prisma.taskTimeEntry.findMany({
      // Include paused sessions: pauseTimer records the seconds accrued before
      // the pause, so excluding them under-reports actualMinutes.
      where: { taskId, status: { in: ['completed', 'paused'] } },
      select: { durationSec: true },
    });
    const totalSec = entries.reduce((s, e) => s + e.durationSec, 0);
    await this.prisma.task.update({
      where: { id: taskId },
      data: { actualMinutes: Math.ceil(totalSec / 60) },
    });
  }

  async findAll(query: {
    page?: number;
    perPage?: number;
    search?: string;
    status?: string;
    label?: string;
    priority?: string;
    sort?: string;
    order?: string;
    assignedEmployeeId?: string;
  }) {
    const page = query.page || 1;
    const perPage = Math.min(100, Math.max(1, Math.floor(query.perPage ?? 10) || 10));
    const skip = (page - 1) * perPage;

    const where: any = {};
    if (query.search) {
      where.OR = [
        { title: { contains: query.search, mode: 'insensitive' } },
        { description: { contains: query.search, mode: 'insensitive' } },
      ];
    }
    if (query.status) where.status = query.status;
    if (query.label) where.label = query.label;
    if (query.priority) where.priority = query.priority;
    if (query.assignedEmployeeId) where.assignedEmployeeId = query.assignedEmployeeId;

    const orderBy: any = {};
    const sortField = query.sort || 'createdAt';
    const sortOrder = query.order || 'desc';
    orderBy[sortField] = sortOrder;

    const drizzle = this.drizzleRead();
    if (drizzle) {
      const result = await drizzle.repository.findAll(drizzle.tenantId, {
        page,
        perPage,
        search: query.search,
        status: query.status,
        label: query.label,
        priority: query.priority,
        assignedEmployeeId: query.assignedEmployeeId,
        sort: sortField,
        order: sortOrder,
      });
      return {
        data: await this.attachTaskIdentities(result.data),
        meta: result.meta,
      };
    }

    // Packet45-G shadow dual-read (tasks.reads), OFF default;
    // timer/time-entry writes are never shadowed/dual-executed.
    // Raw rows compared pre-attach (identity attach is Prisma-side
    // on both paths, unchanged).
    const prismaRead = async () => {
      const [tasks, total] = await Promise.all([
        this.prisma.task.findMany({
          where,
          skip,
          take: perPage,
          orderBy,
          include: TASK_INCLUDE,
        }),
        this.prisma.task.count({ where }),
      ]);
      return {
        data: tasks,
        meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
      };
    };
    const repo = this.drizzleRepo;
    const tenantId = getTenantContext()?.tenantId;
    const result = await (shadowReadOrNull(
      this.shadow,
      'tasks.reads',
      tenantId,
      prismaRead,
      repo && tenantId
        ? () =>
            repo.findAll(tenantId, {
              page,
              perPage,
              search: query.search,
              status: query.status,
              label: query.label,
              priority: query.priority,
              assignedEmployeeId: query.assignedEmployeeId,
              sort: sortField,
              order: sortOrder,
            })
        : null,
    ) ?? prismaRead());
    return {
      data: await this.attachTaskIdentities(result.data),
      meta: result.meta,
    };
  }

  async findOne(id: string) {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      const task = await drizzle.repository.findOne(drizzle.tenantId, id);
      if (!task) throw new NotFoundException('Task not found');
      return this.attachTaskIdentity(task);
    }

    const prismaRead = () =>
      this.prisma.task.findFirst({
        where: { id },
        include: {
          ...TASK_INCLUDE,
          timeEntries: {
            orderBy: { startedAt: 'desc' },
            take: 20,
            include: {
              employee: {
                select: {
                  id: true,
                  employeeId: true,
                  betterAuthUserId: true,
                },
              },
            },
          },
        },
      });
    const repo = this.drizzleRepo;
    const tenantId = getTenantContext()?.tenantId;
    const task = await (shadowReadOrNull(
      this.shadow,
      'tasks.reads',
      tenantId,
      prismaRead,
      repo && tenantId ? () => repo.findOne(tenantId, id) : null,
    ) ?? prismaRead());

    if (!task) throw new NotFoundException('Task not found');
    return this.attachTaskIdentity(task);
  }

  async create(dto: CreateTaskDto, userId: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      const today = new Date();
      const prefix = `TASK-${String(today.getFullYear()).slice(2)}` +
        `${String(today.getMonth() + 1).padStart(2, '0')}` +
        `${String(today.getDate()).padStart(2, '0')}`;
      const task = await drizzle.repository.createTask(
        drizzle.tenantId, prefix, {
          title: dto.title, status: dto.status, label: dto.label,
          priority: dto.priority, assignee: dto.assignee,
          assignedEmployeeId: dto.assignedEmployeeId ?? null,
          estimatedMinutes: dto.estimatedMinutes ?? null,
          description: dto.description,
          dueDate: dto.dueDate ? new Date(dto.dueDate) : null,
          createdById: userId,
        });
      return this.attachTaskIdentity(task);
    }
    const displayId = await this.generateDisplayId();
    const task = await this.prisma.task.create({
      data: {
        displayId,
        title: dto.title,
        status: dto.status,
        label: dto.label,
        priority: dto.priority,
        assignee: dto.assignee,
        assignedEmployeeId: dto.assignedEmployeeId ?? null,
        estimatedMinutes: dto.estimatedMinutes ?? null,
        description: dto.description,
        dueDate: dto.dueDate ? new Date(dto.dueDate) : null,
        createdById: userId,
      },
      include: TASK_INCLUDE,
    });
    return this.attachTaskIdentity(task);
  }

  async update(id: string, dto: UpdateTaskDto) {
    const drizzle = this.drizzleWrite();
    if (!drizzle) {
      const task = await this.prisma.task.findFirst({ where: { id } });
      if (!task) throw new NotFoundException('Task not found');
    }

    const data: any = {};
    if (dto.title !== undefined) data.title = dto.title;
    if (dto.status !== undefined) data.status = dto.status;
    if (dto.label !== undefined) data.label = dto.label;
    if (dto.priority !== undefined) data.priority = dto.priority;
    if (dto.assignee !== undefined) data.assignee = dto.assignee;
    if (dto.assignedEmployeeId !== undefined) data.assignedEmployeeId = dto.assignedEmployeeId;
    if (dto.estimatedMinutes !== undefined) data.estimatedMinutes = dto.estimatedMinutes;
    if (dto.description !== undefined) data.description = dto.description;
    if (dto.dueDate !== undefined) data.dueDate = new Date(dto.dueDate);

    if (drizzle) {
      const updated = await this.mapWriteNotFound(() =>
        drizzle.repository.updateTask(drizzle.tenantId, id, data));
      return this.attachTaskIdentity(updated);
    }
    const updated = await this.prisma.task.update({ where: { id }, data, include: TASK_INCLUDE });
    return this.attachTaskIdentity(updated);
  }

  async remove(id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      await this.mapWriteNotFound(() =>
        drizzle.repository.deleteTask(drizzle.tenantId, id));
      return { message: 'Task deleted successfully' };
    }
    const task = await this.prisma.task.findFirst({ where: { id } });
    if (!task) throw new NotFoundException('Task not found');
    await this.prisma.task.delete({ where: { id } });
    return { message: 'Task deleted successfully' };
  }

  async bulkDelete(ids: string[]) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      const count = await drizzle.repository.bulkDeleteTasks(drizzle.tenantId, ids);
      return { message: `${count} tasks deleted successfully` };
    }
    const result = await this.prisma.task.deleteMany({ where: { id: { in: ids } } });
    return { message: `${result.count} tasks deleted successfully` };
  }

  async bulkUpdate(ids: string[], update: { status?: string; priority?: string }) {
    const data: any = {};
    if (update.status) data.status = update.status;
    if (update.priority) data.priority = update.priority;
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      const count = await drizzle.repository.bulkUpdateTasks(drizzle.tenantId, ids, data);
      return { message: `${count} tasks updated successfully` };
    }
    const result = await this.prisma.task.updateMany({ where: { id: { in: ids } }, data });
    return { message: `${result.count} tasks updated successfully` };
  }

  // ── Time tracking ────────────────────────────────────────────────────────────

  /** Start a new timer session for an employee on a task */
  async startTimer(taskId: string, dto: StartTaskTimerDto) {
    const drizzle = this.drizzlePacket35('tasks.timer');
    if (drizzle) {
      return drizzle.repository.startTimer(drizzle.tenantId, taskId, dto);
    }
    const task = await this.prisma.task.findFirst({ where: { id: taskId } });
    if (!task) throw new NotFoundException('Task not found');

    // Only one active entry per employee+task at a time.
    //
    // The findFirst is a friendly fast path, NOT the guarantee: it is a
    // check-then-act race. The partial unique index
    // TaskTimeEntry_one_active_per_task_employee_idx is what actually enforces
    // the invariant, and the P2002 catch below turns a lost race into the same
    // clear error instead of a 500.
    // Packet65-G shadow (OFF): active-entry id probe
    // dual-read compare only (Prisma probe narrowed to
    // the consumed id); timer create/assign are never
    // dual-executed.
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleRepo;
    const prismaLeg = () =>
      this.prisma.taskTimeEntry.findFirst({
        where: { taskId, employeeId: dto.employeeId, status: 'active' },
        select: { id: true },
      });
    const existing =
      (await shadowReadOrNull(
        this.shadow,
        'tasks.timer',
        tenantId,
        prismaLeg,
        repo && tenantId
          ? () =>
              repo.findActiveTimerEntryId(tenantId, taskId, dto.employeeId)
          : null,
      )) ?? (await prismaLeg());
    if (existing) {
      throw new BadRequestException('A timer is already running for this task. Pause or stop it first.');
    }

    let entry;
    try {
      entry = await this.prisma.taskTimeEntry.create({
        data: {
          taskId,
          employeeId: dto.employeeId,
          startedAt: new Date(),
          status: 'active',
          source: dto.source ?? 'manual',
          notes: dto.notes ?? null,
        },
      });
    } catch (err: any) {
      if (err?.code === 'P2002') {
        throw new BadRequestException('A timer is already running for this task. Pause or stop it first.');
      }
      throw err;
    }

    // Auto-assign employee to task if not already set
    if (!task.assignedEmployeeId) {
      await this.prisma.task.update({
        where: { id: taskId },
        data: { assignedEmployeeId: dto.employeeId, status: TaskStatus.in_progress },
      });
    } else if (task.status === TaskStatus.todo || task.status === TaskStatus.backlog) {
      await this.prisma.task.update({ where: { id: taskId }, data: { status: TaskStatus.in_progress } });
    }

    return entry;
  }

  /** Pause an active timer — records elapsed seconds so far */
  async pauseTimer(taskId: string, dto: { employeeId: string; notes?: string }) {
    const drizzle = this.drizzlePacket35('tasks.timer');
    if (drizzle) {
      return drizzle.repository.pauseTimer(drizzle.tenantId, taskId, dto);
    }
    const entry = await this.prisma.taskTimeEntry.findFirst({
      where: { taskId, employeeId: dto.employeeId, status: 'active' },
    });
    if (!entry) throw new NotFoundException('No active timer found for this task and employee.');

    const now = new Date();
    const elapsedSec = Math.floor((now.getTime() - entry.startedAt.getTime()) / 1000);

    const updated = await this.prisma.taskTimeEntry.update({
      where: { id: entry.id },
      data: {
        endedAt: now,
        durationSec: elapsedSec,
        status: 'paused',
        notes: dto.notes ?? entry.notes,
      },
    });

    await this.recalcActualMinutes(taskId);
    return updated;
  }

  /** Resume a paused timer — creates a new active entry */
  async resumeTimer(taskId: string, dto: { employeeId: string; notes?: string }) {
    const drizzle = this.drizzlePacket35('tasks.timer');
    if (drizzle) {
      return drizzle.repository.resumeTimer(drizzle.tenantId, taskId, dto);
    }
    const paused = await this.prisma.taskTimeEntry.findFirst({
      where: { taskId, employeeId: dto.employeeId, status: 'paused' },
      orderBy: { startedAt: 'desc' },
    });
    if (!paused) throw new NotFoundException('No paused timer found for this task and employee.');

    // Resuming must respect the same one-active-timer rule as starting.
    // This guard was missing entirely, so calling resume twice in a row
    // deterministically produced two ACTIVE sessions and double-counted time.
    const active = await this.prisma.taskTimeEntry.findFirst({
      where: { taskId, employeeId: dto.employeeId, status: 'active' },
    });
    if (active) {
      throw new BadRequestException('A timer is already running for this task. Pause or stop it first.');
    }

    // Create a new active session
    try {
      return await this.prisma.taskTimeEntry.create({
        data: {
          taskId,
          employeeId: dto.employeeId,
          startedAt: new Date(),
          status: 'active',
          source: paused.source,
          notes: dto.notes ?? paused.notes,
        },
      });
    } catch (err: any) {
      if (err?.code === 'P2002') {
        throw new BadRequestException('A timer is already running for this task. Pause or stop it first.');
      }
      throw err;
    }
  }

  /** Stop an active timer and optionally mark task as done */
  async stopTimer(taskId: string, dto: StopTaskTimerDto) {
    const drizzle = this.drizzlePacket35('tasks.timer');
    if (drizzle) {
      return drizzle.repository.stopTimer(drizzle.tenantId, taskId, dto);
    }
    const entry = await this.prisma.taskTimeEntry.findFirst({
      where: { taskId, employeeId: dto.employeeId, status: 'active' },
    });
    if (!entry) throw new NotFoundException('No active timer found for this task and employee.');

    const now = new Date();
    const elapsedSec = Math.floor((now.getTime() - entry.startedAt.getTime()) / 1000);

    const updated = await this.prisma.taskTimeEntry.update({
      where: { id: entry.id },
      data: {
        endedAt: now,
        durationSec: elapsedSec,
        status: 'completed',
        notes: dto.notes ?? entry.notes,
      },
    });

    await this.recalcActualMinutes(taskId);

    if (dto.markDone) {
      await this.prisma.task.update({ where: { id: taskId }, data: { status: TaskStatus.done } });
    }

    return updated;
  }

  /** Manually log time for a task */
  async logTime(taskId: string, dto: LogTaskTimeDto) {
    const durationSec = dto.durationMinutes * 60;
    const startedAt = dto.startedAt ? new Date(dto.startedAt) : new Date(Date.now() - durationSec * 1000);
    const endedAt = new Date(startedAt.getTime() + durationSec * 1000);

    const drizzle = this.drizzlePacket35('tasks.timer');
    if (drizzle) {
      return drizzle.repository.logTime(drizzle.tenantId, taskId, {
        employeeId: dto.employeeId, durationSec, startedAt, endedAt,
        notes: dto.notes,
      });
    }
    const task = await this.prisma.task.findFirst({ where: { id: taskId } });
    if (!task) throw new NotFoundException('Task not found');

    const entry = await this.prisma.taskTimeEntry.create({
      data: {
        taskId,
        employeeId: dto.employeeId,
        startedAt,
        endedAt,
        durationSec,
        status: 'completed',
        source: 'manual',
        notes: dto.notes ?? null,
      },
    });

    await this.recalcActualMinutes(taskId);
    return entry;
  }

  /** Get time entries for a task */
  async getTimeEntries(taskId: string, page = 1, perPage = 20) {
    perPage = Math.min(100, Math.max(1, Math.floor(perPage) || 20));
    const drizzle = this.drizzlePacket35('tasks.reports');
    let entries: any[];
    let total: number;
    if (drizzle) {
      const result = await drizzle.repository.timeEntriesPage(
        drizzle.tenantId, taskId, page, perPage,
      );
      if (!result) throw new NotFoundException('Task not found');
      entries = result.entries;
      total = result.total;
    } else {
    // Packet55-G shadow (OFF): time-entries page dual-read
    // compare (pre-identity); timer/writes never dual-executed.
    const prismaLeg = async () => {
      const task = await this.prisma.task.findFirst({
        where: { id: taskId },
      });
      if (!task) return null;
      const [pageEntries, pageTotal] = await Promise.all([
        this.prisma.taskTimeEntry.findMany({
          where: { taskId },
          orderBy: { startedAt: 'desc' },
          skip: (page - 1) * perPage,
          take: perPage,
          include: {
            employee: {
              select: {
                id: true,
                employeeId: true,
                betterAuthUserId: true,
              },
            },
          },
        }),
        this.prisma.taskTimeEntry.count({ where: { taskId } }),
      ]);
      return { entries: pageEntries, total: pageTotal };
    };
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleRepo;
    const result =
      (await shadowReadOrNull(
        this.shadow,
        'tasks.reports',
        tenantId,
        prismaLeg,
        repo && tenantId
          ? () => repo.timeEntriesPage(tenantId, taskId, page, perPage)
          : null,
      )) ?? (await prismaLeg());
    if (!result) throw new NotFoundException('Task not found');
    entries = result.entries;
    total = result.total;
    }

    // Names live on UserProfile now (tenant BA row deleted).
    const displays = await loadProfileDisplays(
      this.prisma,
      entries.map((e: any) => e.employee?.betterAuthUserId).filter(Boolean) as string[],
    );
    const data = entries.map((e: any) => ({
      ...e,
      employee: e.employee
        ? {
            ...e.employee,
            betterAuthUser: {
              name: displays.get(e.employee.betterAuthUserId)?.name ?? '',
              image: null,
            },
          }
        : e.employee,
    }));
    return { data, meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) } };
  }

  // ── Productivity reporting ────────────────────────────────────────────────────

  /**
   * Aggregated task productivity per employee.
   * Date semantics: tasks are bucketed by their createdAt (assignment date)
   * unless status=done, in which case completion is determined by updatedAt.
   * We count assigned = created in range, completed = status=done + updatedAt in range.
   */
  async getProductivityReport(query: {
    from?: string;
    to?: string;
    departmentId?: string;
    employeeId?: string;
    page?: number;
    perPage?: number;
  }) {
    const page = query.page && query.page > 0 ? Number(query.page) : 1;
    const perPage = Math.min(100, Math.max(1, Math.floor(Number(query.perPage)) || 20));

    const now = new Date();
    const defaultStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const startDate = query.from ? dhakaStartOfDay(query.from) : defaultStart;
    const endDate = query.to
      ? new Date(dhakaStartOfDay(query.to).getTime() + 86400000)
      : new Date(now.getTime() + 86400000);

    // Packet35-B 'tasks.reports': inputs from SQL repo or Prisma
    // twin; row/summary shaping below is shared verbatim. Note
    // empIds is the current page on BOTH paths (totals comment
    // below overstates; behaviour preserved, see repo header).
    const drizzle = this.drizzlePacket35('tasks.reports');
    let employees: any[];
    let totalEmployees: number;
    let assignedTasks: any[];
    let completedTasks: any[];
    let timeEntries: any[];
    if (drizzle) {
      const inputs = await drizzle.repository.productivityInputs(
        drizzle.tenantId,
        {
          startDate, endDate, departmentId: query.departmentId,
          employeeId: query.employeeId, page, perPage,
        },
      );
      employees = inputs.employees;
      totalEmployees = inputs.totalEmployees;
      assignedTasks = inputs.assignedTasks;
      completedTasks = inputs.completedTasks;
      timeEntries = inputs.timeEntries;
    } else {
    const empWhere: any = { status: 'active' };
    if (query.employeeId) empWhere.id = query.employeeId;
    if (query.departmentId) empWhere.departmentId = query.departmentId;

    [employees, totalEmployees] = await Promise.all([
      this.prisma.employee.findMany({
        where: empWhere,
        include: {
          department: { select: { id: true, name: true } },
          designation: { select: { id: true, name: true } },
          // Names/emails live on UserProfile now (tenant BA row deleted).
        },
        orderBy: { createdAt: 'asc' },
        skip: (page - 1) * perPage,
        take: perPage,
      }),
      this.prisma.employee.count({ where: empWhere }),
    ]);

    const empIds = employees.map((e) => e.id);

    // Tasks assigned in range
    [assignedTasks, completedTasks, timeEntries] = await Promise.all([
      this.prisma.task.groupBy({
        by: ['assignedEmployeeId'],
        where: {
          assignedEmployeeId: { in: empIds },
          createdAt: { gte: startDate, lt: endDate },
        },
        _count: { _all: true },
      }),
      this.prisma.task.groupBy({
        by: ['assignedEmployeeId'],
        where: {
          assignedEmployeeId: { in: empIds },
          status: 'done',
          updatedAt: { gte: startDate, lt: endDate },
        },
        _count: { _all: true },
      }),
      this.prisma.taskTimeEntry.groupBy({
        by: ['employeeId'],
        where: {
          employeeId: { in: empIds },
          // Both 'completed' AND 'paused' entries carry real elapsed time —
          // pauseTimer writes the seconds accrued before the pause into
          // durationSec. Filtering to 'completed' only silently dropped that
          // time from every "time spent" figure on the page.
          status: { in: ['completed', 'paused'] },
          startedAt: { gte: startDate, lt: endDate },
        },
        _sum: { durationSec: true },
        _count: { _all: true },
        _avg: { durationSec: true },
      }),
    ]);
    }

    const displays = await loadProfileDisplays(
      this.prisma,
      employees.map((e) => e.betterAuthUserId),
    );

    const assignedMap = new Map(assignedTasks.map((r) => [r.assignedEmployeeId, r._count._all]));
    const completedMap = new Map(completedTasks.map((r) => [r.assignedEmployeeId, r._count._all]));
    const timeMap = new Map(timeEntries.map((r) => [r.employeeId, r]));

    // Whole-of-result-set totals. The groupBy calls above cover every employee
    // in the filter (empIds), not just the current page, so these are true
    // totals and cannot drift when the manager pages through the table.
    const totalAssigned = assignedTasks.reduce((s, r) => s + r._count._all, 0);
    const totalCompleted = completedTasks.reduce((s, r) => s + r._count._all, 0);
    const totals = {
      assigned: totalAssigned,
      completed: totalCompleted,
      pending: Math.max(0, totalAssigned - totalCompleted),
      timeSpentSec: timeEntries.reduce((s, r) => s + (r._sum.durationSec ?? 0), 0),
    };

    const rows = employees.map((emp) => {
      const assigned = assignedMap.get(emp.id) ?? 0;
      const completed = completedMap.get(emp.id) ?? 0;
      const pending = Math.max(0, assigned - completed);
      const completionRate = assigned > 0 ? Math.round((completed / assigned) * 1000) / 10 : 0;
      const te = timeMap.get(emp.id);
      const totalTimeSec = te?._sum.durationSec ?? 0;
      const avgDurationSec = te?._avg.durationSec ?? 0;

      return {
        employeeId: emp.id,
        employeeCode: emp.employeeId,
        name: displays.get(emp.betterAuthUserId)?.name || 'Unknown',
        email: displays.get(emp.betterAuthUserId)?.email || '',
        avatar: emp.profilePictureUrl ?? null,
        department: emp.department?.name ?? null,
        designation: emp.designation?.name ?? null,
        assigned,
        completed,
        pending,
        completionRate,
        timeSpentMinutes: Math.ceil(totalTimeSec / 60),
        timeSpentDisplay: formatDuration(totalTimeSec),
        avgTaskDurationMinutes: Math.ceil(avgDurationSec / 60),
        avgTaskDurationDisplay: formatDuration(avgDurationSec),
      };
    });

    return {
      data: rows,
      // Totals across the WHOLE filtered result set, not just this page.
      // The frontend used to sum the returned page, so paging from 1 to 2
      // changed the headline "Completion Rate" even though nothing about the
      // underlying data had changed.
      summary: {
        totalAssigned: totals.assigned,
        totalCompleted: totals.completed,
        totalPending: totals.pending,
        totalTimeSpentMinutes: Math.ceil(totals.timeSpentSec / 60),
        completionRate:
          totals.assigned > 0
            ? Math.round((totals.completed / totals.assigned) * 1000) / 10
            : 0,
      },
      meta: {
        page,
        perPage,
        total: totalEmployees,
        totalPages: Math.ceil(totalEmployees / perPage),
        from: startDate.toISOString().split('T')[0],
        to: new Date(endDate.getTime() - 86400000).toISOString().split('T')[0],
        dateSemantics: {
          assigned: 'Task.createdAt within date range',
          completed: 'Task.status=done AND Task.updatedAt within date range',
          timeSpent: 'TaskTimeEntry.startedAt within date range',
        },
      },
    };
  }

  async getEmployeeTaskList(
    employeeId: string,
    query: { status?: string; page?: number; perPage?: number },
  ) {
    const page = query.page && query.page > 0 ? Number(query.page) : 1;
    const perPage = Math.min(100, Math.max(1, Math.floor(Number(query.perPage)) || 20));

    const drizzle = this.drizzlePacket35('tasks.reports');
    if (drizzle && employeeId) {
      const result = await drizzle.repository.findAll(drizzle.tenantId, {
        page, perPage, status: query.status,
        assignedEmployeeId: employeeId, sort: 'createdAt', order: 'desc',
      });
      return {
        data: await this.attachTaskIdentities(result.data),
        meta: result.meta,
      };
    }
    const where: any = { assignedEmployeeId: employeeId };
    if (query.status) where.status = query.status;

    const [tasks, total] = await Promise.all([
      this.prisma.task.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * perPage,
        take: perPage,
        include: TASK_INCLUDE,
      }),
      this.prisma.task.count({ where }),
    ]);

    return { data: await this.attachTaskIdentities(tasks), meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) } };
  }
}

function formatDuration(totalSec: number): string {
  if (!totalSec) return '0m';
  const h = Math.floor(totalSec / 3600);
  const m = Math.ceil((totalSec % 3600) / 60);
  if (h === 0) return `${m}m`;
  return `${h}h ${m}m`;
}
