import { randomUUID } from 'node:crypto';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle path for tasks (packet7 reads; packet16-I writes,
 * dual-path flag-off, notifications/blocked-entries pattern).
 * 'tasks.reads' covers findAll/findOne; 'tasks.writes' covers
 * create (incl. its generateDisplayId read, same tx), update,
 * remove, bulkDelete and bulkUpdate.
 *
 * Packet35-B: 'tasks.timer' converts the timer/time-entry state
 * machine (start/pause/resume/stop/logTime + recalcActualMinutes,
 * each whole op one withTenant tx) and 'tasks.reports' converts
 * getTimeEntries / getProductivityReport inputs /
 * getEmployeeTaskList (via findAll). Flags OFF, fail-to-Prisma;
 * registry + env companions coordinator-owned. Identity display
 * attachment (loadProfileDisplays via Prisma) stays on BOTH paths,
 * exactly as 'tasks.reads'. Pinned hardenings (flag-ON only):
 * pause/stop lock the active entry FOR UPDATE so a concurrent
 * second pause/stop gets the NotFound instead of overwriting
 * durationSec (Prisma check-then-update double-succeeds);
 * start locks the Task row so auto-assign cannot be overwritten
 * by a concurrent start; resume latest-paused order pinned
 * startedAt,id DESC (Prisma unspecified on ties); productivity
 * totals keep the Prisma path's page-scoped empIds semantics
 * verbatim (comment in service claims whole-set — behaviour,
 * not comment, is preserved; fixing totals is a product call).
 *
 * Scope boundary (employees precedent): this repository returns the
 * Task row plus the Prisma includes (createdBy, assignedEmployee,
 * and for findOne timeEntries[].employee). The `betterAuthUser`
 * compatibility shape is still assembled by
 * TasksService.attachTaskIdentities (UserProfile via Prisma) on
 * BOTH paths, unchanged — this closure moves the Task /
 * TaskTimeEntry / include reads, it does not make the read
 * Prisma-free.
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle
 * query builder: Boss's SQL-first principle (DECISIONS.md,
 * PLAN-v3 §1.5) — $1-placeholder SQL is the shared truth a future
 * Rust/SQLx service reuses verbatim, and it gives exact control
 * over the shape traps here: the tenant_id -> tenantId alias,
 * TIMESTAMP(3) without time zone (pg would otherwise parse in the
 * process time zone; `AT TIME ZONE 'UTC'` reproduces Prisma's
 * wall-time-as-UTC reading on any host TZ), and the enum mapping
 * below. There is no database/schema/task.ts yet, so the row types
 * below are declared here in Prisma model order; they must be
 * checked against that schema file when the integration packet
 * adds it (golden proof, DEC-22). No Decimal or JSON column exists
 * on Task/TaskTimeEntry, so no money/JSON mapping arises.
 *
 * Enum trap: TaskStatus.in_progress is stored under the DB label
 * 'in progress' (@map in schema.prisma). pg returns the DB label;
 * the mapper translates it back to Prisma's 'in_progress', and the
 * status filter translates the other way before binding
 * `$n::"TaskStatus"`. label/priority/time-entry status labels are
 * identical on both sides. Filter values are validated against
 * the Prisma enum sets first, so the accept/reject set matches
 * Prisma exactly — notably the literal 'in progress', which
 * Prisma rejects, errors here too instead of matching rows, and
 * an unknown value errors instead of silently matching nothing
 * (the error class differs; both are 500s, never a wrong 200).
 *
 * Sort trap: the Prisma path passes query.sort/query.order
 * straight into orderBy, so any Task scalar field is sortable and
 * anything else is a Prisma validation error. Here the sort field
 * is resolved through a fixed whitelist of the Task scalar columns
 * and the direction through asc/desc only (skill: dynamic
 * identifiers only via whitelist); an unknown field/direction
 * errors instead of silently falling back to a different order.
 * NULL placement pins the Postgres defaults Prisma's bare
 * ASC/DESC produces (ASC NULLS LAST, DESC NULLS FIRST) — the
 * golden corpus must pin that on a real DB before any flip.
 * One deliberate deviation: `id` tiebreaker in the sort direction
 * inside previously-unspecified tie order, keeping pagination
 * stable across pages (notifications precedent).
 *
 * Search: Prisma `contains, mode: 'insensitive'` on title OR
 * description is ILIKE with %, _ and \ escaped (ESCAPE '\') so
 * the needle matches literally. description is nullable:
 * `NULL ILIKE ...` is NULL, so a null-description row matches
 * only via title, exactly as Prisma's OR.
 *
 * Includes are LEFT JOINs with the tenant predicate inside the
 * join condition: Prisma loads relations under RLS, so a
 * cross-tenant (corrupt) createdBy/assignedEmployee/employee is
 * invisible there; here it yields null instead of leaking the
 * other tenant's row (campaigns precedent). A same-tenant FK
 * target — the only reachable case in practice — maps to the
 * exact include select shape. createdBy/employee are required
 * relations, so a corrupt/missing target is null here where
 * Prisma may error; that state is unreachable with FK + RLS
 * intact and is a golden-corpus note, not a shape change.
 *
 * Tenant isolation is defence-in-depth: withTenant sets the
 * tx-local app.tenant_id GUC (RLS FORCE + tenant_isolation policy
 * on "Task", "TaskTimeEntry", "User" and "Employee") AND every
 * query/join carries an explicit tenant_id = $1 predicate. The
 * tenantId argument must come from requireTenantId() (validated
 * request context), never from request input. Note the Prisma
 * path has no tenant filter in the query itself — it relies on
 * RLS alone; the explicit predicates here only narrow to the
 * same rows, so a cross-tenant task id is a 404 here exactly as
 * there.
 *
 * Failure contract: errors surface to the caller. There is no
 * silent fallback to Prisma on a Drizzle error — flipping the
 * 'tasks.reads'/'tasks.writes' closure flag off is the rollback. Selection lives
 * in TasksService via ClosureFlagsService; this repository is
 * flag-agnostic.
 */

/** createdBy include select (UserProfile, table "User"). */
export interface TaskCreatedByRow {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
}

/** assignedEmployee include select (betterAuthUser attached later). */
export interface TaskAssignedEmployeeRow {
  id: string;
  employeeId: string;
  betterAuthUserId: string;
  profilePictureUrl: string | null;
}

/** Task scalars in Prisma model order + TASK_INCLUDE relations. */
export interface TaskRow {
  tenantId: string;
  id: string;
  displayId: string;
  title: string;
  status: string;
  label: string;
  priority: string;
  assignee: string | null;
  assignedEmployeeId: string | null;
  description: string | null;
  dueDate: Date | null;
  estimatedMinutes: number | null;
  actualMinutes: number;
  createdById: string;
  createdAt: Date;
  updatedAt: Date;
  createdBy: TaskCreatedByRow | null;
  assignedEmployee: TaskAssignedEmployeeRow | null;
}

/** timeEntries[].employee include select. */
export interface TaskTimeEntryEmployeeRow {
  id: string;
  employeeId: string;
  betterAuthUserId: string;
}

/** TaskTimeEntry scalars in Prisma model order + employee include. */
export interface TaskTimeEntryRow {
  tenantId: string;
  id: string;
  taskId: string;
  employeeId: string;
  startedAt: Date;
  endedAt: Date | null;
  durationSec: number;
  status: string;
  notes: string | null;
  source: string;
  createdAt: Date;
  updatedAt: Date;
  employee: TaskTimeEntryEmployeeRow | null;
}

export interface TaskDetailRow extends TaskRow {
  timeEntries: TaskTimeEntryRow[];
}

/** findAll inputs after the service's page/perPage normalisation. */
export interface TaskListReadQuery {
  page: number;
  perPage: number;
  search?: string;
  status?: string;
  label?: string;
  priority?: string;
  assignedEmployeeId?: string;
  sort?: string;
  order?: string;
}

/**
 * Task scalar columns in Prisma model order, aliased to Prisma
 * field names so the mapped object (and its JSON key order)
 * matches a Prisma row exactly.
 */
const TASK_COLUMNS = [
  't.tenant_id AS "tenantId"',
  't.id',
  't."displayId"',
  't.title',
  't.status',
  't.label',
  't.priority',
  't.assignee',
  't."assignedEmployeeId"',
  't.description',
  `(t."dueDate" AT TIME ZONE 'UTC') AS "dueDate"`,
  't."estimatedMinutes"',
  't."actualMinutes"',
  't."createdById"',
  `(t."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(t."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

/** TASK_INCLUDE columns, prefixed so the mapper can nest them. */
const INCLUDE_COLUMNS = [
  'cb.id AS "createdBy__id"',
  'cb."firstName" AS "createdBy__firstName"',
  'cb."lastName" AS "createdBy__lastName"',
  'cb.email AS "createdBy__email"',
  'ae.id AS "assignedEmployee__id"',
  'ae."employeeId" AS "assignedEmployee__employeeId"',
  'ae."betterAuthUserId" AS "assignedEmployee__betterAuthUserId"',
  'ae."profilePictureUrl" AS "assignedEmployee__profilePictureUrl"',
].join(', ');

const INCLUDE_JOINS =
  `LEFT JOIN "User" cb ON cb.id = t."createdById" AND cb.tenant_id = $1 ` +
  `LEFT JOIN "Employee" ae ON ae.id = t."assignedEmployeeId" AND ae.tenant_id = $1`;

const TIME_ENTRY_COLUMNS = [
  'te.tenant_id AS "tenantId"',
  'te.id',
  'te."taskId"',
  'te."employeeId"',
  `(te."startedAt" AT TIME ZONE 'UTC') AS "startedAt"`,
  `(te."endedAt" AT TIME ZONE 'UTC') AS "endedAt"`,
  'te."durationSec"',
  'te.status',
  'te.notes',
  'te.source',
  `(te."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(te."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
  'e.id AS "employee__id"',
  'e."employeeId" AS "employee__employeeId"',
  'e."betterAuthUserId" AS "employee__betterAuthUserId"',
].join(', ');


/** Scalar-only entry columns (timer mutations return no include). */
const TIME_ENTRY_SCALAR_COLUMNS = [
  'te.tenant_id AS "tenantId"', 'te.id', 'te."taskId"', 'te."employeeId"',
  `(te."startedAt" AT TIME ZONE 'UTC') AS "startedAt"`,
  `(te."endedAt" AT TIME ZONE 'UTC') AS "endedAt"`,
  'te."durationSec"', 'te.status', 'te.notes', 'te.source',
  `(te."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(te."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

export type TaskTimeEntryScalarRow = Omit<TaskTimeEntryRow, 'employee'>;

export function mapTaskTimeEntryScalarRow(
  row: Record<string, unknown>,
): TaskTimeEntryScalarRow {
  const { employee: _employee, ...scalar } = mapTaskTimeEntryRow(row);
  return scalar;
}

/** Prisma enum value -> DB label (only in_progress differs). */
const STATUS_DB_LABEL: Record<string, string> = {
  backlog: 'backlog',
  todo: 'todo',
  in_progress: 'in progress',
  done: 'done',
  canceled: 'canceled',
};
const LABEL_DB_LABEL: Record<string, string> = {
  bug: 'bug',
  feature: 'feature',
  documentation: 'documentation',
};
const PRIORITY_DB_LABEL: Record<string, string> = {
  low: 'low',
  medium: 'medium',
  high: 'high',
  critical: 'critical',
};

/**
 * Sortable Task scalar fields -> fixed SQL identifier. Mirrors
 * what Prisma's orderBy accepts for this model; relations and
 * unknown fields are rejected, never interpolated.
 */
const SORT_COLUMNS: Record<string, string> = {
  tenantId: 't.tenant_id',
  id: 't.id',
  displayId: 't."displayId"',
  title: 't.title',
  status: 't.status',
  label: 't.label',
  priority: 't.priority',
  assignee: 't.assignee',
  assignedEmployeeId: 't."assignedEmployeeId"',
  description: 't.description',
  dueDate: 't."dueDate"',
  estimatedMinutes: 't."estimatedMinutes"',
  actualMinutes: 't."actualMinutes"',
  createdById: 't."createdById"',
  createdAt: 't."createdAt"',
  updatedAt: 't."updatedAt"',
};

function toDate(value: unknown): Date {
  // pg returns a Date for timestamptz; a string can only arrive
  // from a fake or a future driver change — normalise so callers
  // always get the Date objects Prisma returns, never strings.
  return value instanceof Date ? value : new Date(value as string);
}

function toDateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

/**
 * Escape LIKE/ILIKE metacharacters so search text matches
 * literally (skill: mode 'insensitive' = ILIKE + escaped % _ \).
 * Backslash is the ESCAPE character declared in the SQL.
 */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function enumDbLabel(
  map: Record<string, string>,
  field: string,
  value: string,
): string {
  const label = map[value];
  if (label === undefined) {
    // Prisma rejects an unknown enum filter with a validation
    // error; mirror the rejection (500, no rows) rather than
    // binding it and letting 'in progress' match, or returning
    // a silently empty page.
    throw new Error(`Invalid task ${field} filter: ${value}`);
  }
  return label;
}

/** Map one raw tx.query row to the exact Prisma Task + include shape. */
export function mapTaskRow(row: Record<string, unknown>): TaskRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    displayId: row.displayId as string,
    title: row.title as string,
    // DB label 'in progress' -> Prisma enum value 'in_progress'.
    status:
      row.status === 'in progress' ? 'in_progress' : (row.status as string),
    label: row.label as string,
    priority: row.priority as string,
    assignee: row.assignee as string | null,
    assignedEmployeeId: row.assignedEmployeeId as string | null,
    description: row.description as string | null,
    dueDate: toDateOrNull(row.dueDate),
    estimatedMinutes: row.estimatedMinutes as number | null,
    actualMinutes: row.actualMinutes as number,
    createdById: row.createdById as string,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
    createdBy:
      row.createdBy__id === null || row.createdBy__id === undefined
        ? null
        : {
            id: row.createdBy__id as string,
            firstName: row.createdBy__firstName as string,
            lastName: row.createdBy__lastName as string,
            email: row.createdBy__email as string,
          },
    assignedEmployee:
      row.assignedEmployee__id === null ||
      row.assignedEmployee__id === undefined
        ? null
        : {
            id: row.assignedEmployee__id as string,
            employeeId: row.assignedEmployee__employeeId as string,
            betterAuthUserId:
              row.assignedEmployee__betterAuthUserId as string,
            profilePictureUrl: row.assignedEmployee__profilePictureUrl as
              | string
              | null,
          },
  };
}

/** Map one raw tx.query row to the exact Prisma TaskTimeEntry shape. */
export function mapTaskTimeEntryRow(
  row: Record<string, unknown>,
): TaskTimeEntryRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    taskId: row.taskId as string,
    employeeId: row.employeeId as string,
    startedAt: toDate(row.startedAt),
    endedAt: toDateOrNull(row.endedAt),
    durationSec: row.durationSec as number,
    status: row.status as string,
    notes: row.notes as string | null,
    source: row.source as string,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
    employee:
      row.employee__id === null || row.employee__id === undefined
        ? null
        : {
            id: row.employee__id as string,
            employeeId: row.employee__employeeId as string,
            betterAuthUserId: row.employee__betterAuthUserId as string,
          },
  };
}

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

function p2025(what: string): Error & { code: string } {
  const err = new Error(`Record to update not found (${what})`) as
    Error & { code: string };
  err.code = 'P2025';
  return err;
}

function rethrowUniqueAsP2002(err: unknown): never {
  if ((err as { code?: string })?.code === '23505') {
    const mapped = new Error(
      'Unique constraint failed (Task tenant_id/displayId)',
    ) as Error & { code: string; cause?: unknown };
    mapped.code = 'P2002';
    mapped.cause = err;
    throw mapped;
  }
  throw err;
}


type Tx = {
  query: (
    sql: string,
    params?: unknown[],
  ) => Promise<Record<string, unknown>[]>;
};

const wallTime = (d: Date): string => d.toISOString().replace('Z', '');

/** 23505 on entry insert = lost one-active-timer race (Prisma P2002). */
function rethrowTimerInsert(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505') {
    throw new BadRequestException(
      'A timer is already running for this task. Pause or stop it first.',
    );
  }
  if (code === '23503') {
    const mapped = new Error(
      'Foreign key constraint failed (TaskTimeEntry)',
    ) as Error & { code: string; cause?: unknown };
    mapped.code = 'P2003';
    mapped.cause = err;
    throw mapped;
  }
  throw err;
}

async function insertEntry(
  tx: Tx,
  tenantId: string,
  input: {
    taskId: string;
    employeeId: string;
    startedAt: Date;
    endedAt: Date | null;
    durationSec: number;
    status: string;
    source: string;
    notes: string | null;
  },
): Promise<TaskTimeEntryScalarRow> {
  try {
    const rows = await tx.query(
      `INSERT INTO "TaskTimeEntry" AS te (tenant_id, id, "taskId", ` +
        `"employeeId", "startedAt", "endedAt", "durationSec", status, ` +
        `notes, source, "createdAt", "updatedAt") VALUES ($1, $2, $3, ` +
        `$4, ($5::timestamptz AT TIME ZONE 'UTC'), ` +
        `($6::timestamptz AT TIME ZONE 'UTC'), $7, ` +
        `$8::"TaskTimeEntryStatus", $9, $10, ` +
        `(now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')) ` +
        `RETURNING ${TIME_ENTRY_SCALAR_COLUMNS}`,
      [
        tenantId, randomUUID(), input.taskId, input.employeeId,
        input.startedAt.toISOString(),
        input.endedAt ? input.endedAt.toISOString() : null,
        input.durationSec, input.status, input.notes, input.source,
      ],
    );
    return mapTaskTimeEntryScalarRow(rows[0]);
  } catch (err) {
    rethrowTimerInsert(err);
  }
}

/** recalcActualMinutes in-tx: ceil(sum(completed+paused)/60). */
async function recalcActualMinutes(
  tx: Tx,
  tenantId: string,
  taskId: string,
): Promise<void> {
  const rows = await tx.query(
    `UPDATE "Task" SET "actualMinutes" = CEIL(COALESCE((SELECT ` +
      `SUM("durationSec") FROM "TaskTimeEntry" WHERE tenant_id = $1 ` +
      `AND "taskId" = $2 AND status IN ('completed', 'paused')), 0) ` +
      `/ 60.0)::int, "updatedAt" = (now() AT TIME ZONE 'UTC') ` +
      `WHERE tenant_id = $1 AND id = $2 RETURNING id`,
    [tenantId, taskId],
  );
  if (rows.length === 0) throw p2025('Task actualMinutes recalc');
}

export class TasksDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Paginated task list in one read-only tenant transaction.
   * Mirrors the Prisma findAll exactly: same search OR, same
   * optional equality filters (falsy filter = no predicate, as
   * the service's `if (query.x)`), same { data, meta } shape
   * (page/perPage already normalised by the service, identically
   * on both paths). Data + count run in one transaction (Prisma
   * runs them as two pooled queries; one snapshot can only be
   * more consistent). The count query needs no joins — filters
   * touch Task columns only. Filter values are bound parameters
   * only; the WHERE fragments are fixed strings with internally
   * generated placeholder numbers (notifications precedent).
   */
  async findAll(
    tenantId: string,
    query: TaskListReadQuery,
  ): Promise<{
    data: TaskRow[];
    meta: { total: number; page: number; perPage: number; totalPages: number };
  }> {
    const { page, perPage } = query;
    // Validate enum filters and sort before checkout so an
    // invalid value errors exactly as Prisma's validation does,
    // without opening a transaction.
    const statusLabel = query.status
      ? enumDbLabel(STATUS_DB_LABEL, 'status', query.status)
      : undefined;
    const labelLabel = query.label
      ? enumDbLabel(LABEL_DB_LABEL, 'label', query.label)
      : undefined;
    const priorityLabel = query.priority
      ? enumDbLabel(PRIORITY_DB_LABEL, 'priority', query.priority)
      : undefined;
    const sortField = query.sort || 'createdAt';
    const sortColumn = SORT_COLUMNS[sortField];
    if (sortColumn === undefined) {
      throw new Error(`Invalid task sort field: ${sortField}`);
    }
    const sortOrder = query.order || 'desc';
    if (sortOrder !== 'asc' && sortOrder !== 'desc') {
      throw new Error(`Invalid task sort order: ${sortOrder}`);
    }
    const dir = sortOrder === 'asc' ? 'ASC' : 'DESC';
    const nulls = sortOrder === 'asc' ? 'NULLS LAST' : 'NULLS FIRST';

    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const where = ['t.tenant_id = $1'];
        const bind = (value: unknown): string => {
          params.push(value);
          return `$${params.length}`;
        };
        if (query.search) {
          const p = bind(`%${escapeLike(query.search)}%`);
          where.push(
            `(t.title ILIKE ${p} ESCAPE '\\' ` +
              `OR t.description ILIKE ${p} ESCAPE '\\')`,
          );
        }
        if (statusLabel !== undefined) {
          where.push(`t.status = ${bind(statusLabel)}::"TaskStatus"`);
        }
        if (labelLabel !== undefined) {
          where.push(`t.label = ${bind(labelLabel)}::"TaskLabel"`);
        }
        if (priorityLabel !== undefined) {
          where.push(`t.priority = ${bind(priorityLabel)}::"TaskPriority"`);
        }
        if (query.assignedEmployeeId) {
          where.push(`t."assignedEmployeeId" = ${bind(query.assignedEmployeeId)}`);
        }
        const whereSql = where.join(' AND ');

        const rows = await tx.query(
          `SELECT ${TASK_COLUMNS}, ${INCLUDE_COLUMNS} ` +
            `FROM "Task" t ${INCLUDE_JOINS} ` +
            `WHERE ${whereSql} ` +
            `ORDER BY ${sortColumn} ${dir} ${nulls}, t.id ${dir} ` +
            `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, perPage, (page - 1) * perPage],
        );

        // count(*) is bigint; ::text pins the wire type and
        // Number() restores the JS number Prisma's count returns
        // (exact to 2^53, far beyond any task count).
        const countRows = await tx.query(
          `SELECT count(*)::text AS total FROM "Task" t WHERE ${whereSql}`,
          params,
        );
        const total = Number(countRows[0]?.total ?? 0);

        return {
          data: rows.map(mapTaskRow),
          meta: {
            total,
            page,
            perPage,
            totalPages: Math.ceil(total / perPage),
          },
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * Task detail in one read-only tenant transaction, or null
   * when no such task exists in this tenant (the service throws
   * the same NotFoundException as the Prisma path). Mirrors the
   * Prisma findOne include exactly: TASK_INCLUDE plus the latest
   * 20 timeEntries (startedAt desc, `id DESC` tiebreaker inside
   * previously-unspecified tie order) with their employee
   * select. The entries query runs only when the task exists.
   */
  async findOne(
    tenantId: string,
    id: string,
  ): Promise<TaskDetailRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${TASK_COLUMNS}, ${INCLUDE_COLUMNS} ` +
            `FROM "Task" t ${INCLUDE_JOINS} ` +
            `WHERE t.tenant_id = $1 AND t.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (rows.length === 0) return null;

        const entryRows = await tx.query(
          `SELECT ${TIME_ENTRY_COLUMNS} ` +
            `FROM "TaskTimeEntry" te ` +
            `LEFT JOIN "Employee" e ON e.id = te."employeeId" AND e.tenant_id = $1 ` +
            `WHERE te.tenant_id = $1 AND te."taskId" = $2 ` +
            `ORDER BY te."startedAt" DESC, te.id DESC LIMIT 20`,
          [tenantId, id],
        );

        return {
          ...mapTaskRow(rows[0]),
          timeEntries: entryRows.map(mapTaskTimeEntryRow),
        };
      },
      READ_OPTIONS,
    );
  }

  // ── writes ('tasks.writes', packet16-I) ─────────────────────────
  // One read-write tenant tx per operation; explicit tenant_id=$1;
  // AS alias on INSERT; @updatedAt bumped explicitly (client-side in
  // Prisma, no trigger yet); id app-generated (Prisma uuid() default
  // is client-side). 0-row update/delete synthesises P2025 (the
  // service maps it to its NotFoundException); a displayId race
  // surfaces 23505 rethrown as P2002, as Prisma create would.

  /**
   * create + generateDisplayId in ONE tx (Prisma ran them as two
   * pooled statements; same max+1 rule, same unique(tenant_id,
   * displayId) race outcome). Prefix (TASK-YYMMDD, local date) is
   * computed by the service exactly as generateDisplayId does.
   * Undefined enum fields fall back to the schema defaults, as
   * Prisma strips undefined keys before insert.
   */
  async createTask(
    tenantId: string,
    displayPrefix: string,
    input: {
      title: string;
      status?: string;
      label?: string;
      priority?: string;
      assignee?: string | null;
      assignedEmployeeId: string | null;
      estimatedMinutes: number | null;
      description?: string | null;
      dueDate: Date | null;
      createdById: string;
    },
  ): Promise<TaskRow> {
    const status = input.status
      ? enumDbLabel(STATUS_DB_LABEL, 'status', input.status) : null;
    const label = input.label
      ? enumDbLabel(LABEL_DB_LABEL, 'label', input.label) : null;
    const priority = input.priority
      ? enumDbLabel(PRIORITY_DB_LABEL, 'priority', input.priority) : null;
    try {
      return await this.database.withTenant(tenantId, async (tx) => {
        const last = await tx.query(
          `SELECT t."displayId" FROM "Task" t WHERE t.tenant_id = $1 ` +
            `AND t."displayId" LIKE $2 ESCAPE '\\' ` +
            `ORDER BY t."displayId" DESC LIMIT 1`,
          [tenantId, `${escapeLike(displayPrefix)}%`],
        );
        const nextNo = last.length
          ? parseInt(String(last[0].displayId).split('-').pop() || '0') + 1
          : 1;
        const displayId =
          `${displayPrefix}-${String(nextNo).padStart(4, '0')}`;
        const id = randomUUID();
        await tx.query(
          `INSERT INTO "Task" AS t (tenant_id, id, "displayId", title, ` +
            `status, label, priority, assignee, "assignedEmployeeId", ` +
            `description, "dueDate", "estimatedMinutes", ` +
            `"actualMinutes", "createdById", "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, $4, COALESCE($5::"TaskStatus", 'todo'), ` +
            `COALESCE($6::"TaskLabel", 'feature'), ` +
            `COALESCE($7::"TaskPriority", 'medium'), $8, $9, $10, ` +
            `($11::timestamptz AT TIME ZONE 'UTC'), $12, 0, $13, ` +
            `(now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))`,
          [tenantId, id, displayId, input.title, status, label, priority,
           input.assignee ?? null, input.assignedEmployeeId,
           input.description ?? null,
           input.dueDate ? input.dueDate.toISOString() : null,
           input.estimatedMinutes, input.createdById],
        );
        const rows = await tx.query(
          `SELECT ${TASK_COLUMNS}, ${INCLUDE_COLUMNS} FROM "Task" t ` +
            `${INCLUDE_JOINS} WHERE t.tenant_id = $1 AND t.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        return mapTaskRow(rows[0]);
      }, WRITE_OPTIONS);
    } catch (err) { rethrowUniqueAsP2002(err); }
  }

  /** update; only defined fields set (service strips undefined). */
  async updateTask(
    tenantId: string, id: string,
    data: Record<string, unknown>,
  ): Promise<TaskRow> {
    const sets: string[] = [];
    const params: unknown[] = [tenantId, id];
    const bind = (v: unknown) => { params.push(v); return `$${params.length}`; };
    const plain: Record<string, string> = {
      title: 'title', assignee: 'assignee',
      assignedEmployeeId: '"assignedEmployeeId"',
      estimatedMinutes: '"estimatedMinutes"', description: 'description',
    };
    for (const [field, col] of Object.entries(plain)) {
      if (data[field] !== undefined) sets.push(`${col} = ${bind(data[field])}`);
    }
    if (data.status !== undefined) sets.push(
      `status = ${bind(enumDbLabel(STATUS_DB_LABEL, 'status', data.status as string))}::"TaskStatus"`);
    if (data.label !== undefined) sets.push(
      `label = ${bind(enumDbLabel(LABEL_DB_LABEL, 'label', data.label as string))}::"TaskLabel"`);
    if (data.priority !== undefined) sets.push(
      `priority = ${bind(enumDbLabel(PRIORITY_DB_LABEL, 'priority', data.priority as string))}::"TaskPriority"`);
    if (data.dueDate !== undefined) sets.push(
      `"dueDate" = (${bind((data.dueDate as Date).toISOString())}::timestamptz AT TIME ZONE 'UTC')`);
    sets.push(`"updatedAt" = (now() AT TIME ZONE 'UTC')`);
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `UPDATE "Task" SET ${sets.join(', ')} ` +
          `WHERE tenant_id = $1 AND id = $2 RETURNING id`, params);
      if (rows.length === 0) throw p2025('Task update');
      const full = await tx.query(
        `SELECT ${TASK_COLUMNS}, ${INCLUDE_COLUMNS} FROM "Task" t ` +
          `${INCLUDE_JOINS} WHERE t.tenant_id = $1 AND t.id = $2 LIMIT 1`,
        [tenantId, id]);
      return mapTaskRow(full[0]);
    }, WRITE_OPTIONS);
  }

  /** remove; 0 rows -> P2025. Time entries cascade via FK, as Prisma. */
  async deleteTask(tenantId: string, id: string): Promise<void> {
    await this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `DELETE FROM "Task" WHERE tenant_id = $1 AND id = $2 RETURNING id`,
        [tenantId, id]);
      if (rows.length === 0) throw p2025('Task delete');
    }, WRITE_OPTIONS);
  }

  /** bulkDelete: deleteMany id IN ids -> affected count. */
  async bulkDeleteTasks(tenantId: string, ids: string[]): Promise<number> {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `DELETE FROM "Task" WHERE tenant_id = $1 AND id = ANY($2::text[]) ` +
          `RETURNING id`, [tenantId, ids]);
      return rows.length;
    }, WRITE_OPTIONS);
  }

  /** bulkUpdate: updateMany status/priority -> affected count. */
  async bulkUpdateTasks(
    tenantId: string, ids: string[],
    data: { status?: string; priority?: string },
  ): Promise<number> {
    const sets: string[] = [];
    const params: unknown[] = [tenantId, ids];
    if (data.status) { params.push(enumDbLabel(STATUS_DB_LABEL, 'status', data.status));
      sets.push(`status = $${params.length}::"TaskStatus"`); }
    if (data.priority) { params.push(enumDbLabel(PRIORITY_DB_LABEL, 'priority', data.priority));
      sets.push(`priority = $${params.length}::"TaskPriority"`); }
    sets.push(`"updatedAt" = (now() AT TIME ZONE 'UTC')`);
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `UPDATE "Task" SET ${sets.join(', ')} WHERE tenant_id = $1 ` +
          `AND id = ANY($2::text[]) RETURNING id`, params);
      return rows.length;
    }, WRITE_OPTIONS);
  }

  // ── timer ('tasks.timer', packet35-B) ──────────────────────────
  // Whole op per method, one read-write withTenant tx, explicit
  // tenant_id=$1 on every statement. Error messages/order mirror
  // the Prisma twin. No secret column selected (Employee salary/
  // bank/NID never touched; reports select display fields only).

  /**
   * Packet65-G shadow read leg only: startTimer
   * active-entry probe, read-only tx, id only.
   * Timer create/assign are never dual-executed.
   */
  async findActiveTimerEntryId(
    tenantId: string,
    taskId: string,
    employeeId: string,
  ): Promise<{ id: string } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT id FROM "TaskTimeEntry" WHERE tenant_id = $1 ` +
            `AND "taskId" = $2 AND "employeeId" = $3 ` +
            `AND status = 'active' LIMIT 1`,
          [tenantId, taskId, employeeId],
        );
        return rows[0] ? { id: rows[0].id as string } : null;
      },
      READ_OPTIONS,
    );
  }

  async startTimer(
    tenantId: string,
    taskId: string,
    dto: { employeeId: string; source?: string; notes?: string },
  ): Promise<TaskTimeEntryScalarRow> {
    return this.database.withTenant(tenantId, async (tx) => {
      const tasks = await tx.query(
        `SELECT id, "assignedEmployeeId", status::text AS status ` +
          `FROM "Task" WHERE tenant_id = $1 AND id = $2 LIMIT 1 FOR UPDATE`,
        [tenantId, taskId],
      );
      if (!tasks[0]) throw new NotFoundException('Task not found');
      const existing = await tx.query(
        `SELECT id FROM "TaskTimeEntry" WHERE tenant_id = $1 ` +
          `AND "taskId" = $2 AND "employeeId" = $3 AND status = 'active' ` +
          `LIMIT 1`,
        [tenantId, taskId, dto.employeeId],
      );
      if (existing[0]) {
        throw new BadRequestException(
          'A timer is already running for this task. Pause or stop it first.',
        );
      }
      const entry = await insertEntry(tx, tenantId, {
        taskId, employeeId: dto.employeeId, startedAt: new Date(),
        endedAt: null, durationSec: 0, status: 'active',
        source: dto.source ?? 'manual', notes: dto.notes ?? null,
      });
      const assigned = tasks[0].assignedEmployeeId as string | null;
      const status = tasks[0].status as string;
      if (!assigned) {
        await tx.query(
          `UPDATE "Task" SET "assignedEmployeeId" = $3, ` +
            `status = 'in progress'::"TaskStatus", ` +
            `"updatedAt" = (now() AT TIME ZONE 'UTC') ` +
            `WHERE tenant_id = $1 AND id = $2`,
          [tenantId, taskId, dto.employeeId],
        );
      } else if (status === 'todo' || status === 'backlog') {
        await tx.query(
          `UPDATE "Task" SET status = 'in progress'::"TaskStatus", ` +
            `"updatedAt" = (now() AT TIME ZONE 'UTC') ` +
            `WHERE tenant_id = $1 AND id = $2`,
          [tenantId, taskId],
        );
      }
      return entry;
    }, WRITE_OPTIONS);
  }

  private async finishActiveTimer(
    tenantId: string,
    taskId: string,
    dto: { employeeId: string; notes?: string },
    nextStatus: 'paused' | 'completed',
    markDone: boolean,
  ): Promise<TaskTimeEntryScalarRow> {
    return this.database.withTenant(tenantId, async (tx) => {
      const entries = await tx.query(
        `SELECT ${TIME_ENTRY_SCALAR_COLUMNS} FROM "TaskTimeEntry" te ` +
          `WHERE te.tenant_id = $1 AND te."taskId" = $2 ` +
          `AND te."employeeId" = $3 AND te.status = 'active' ` +
          `ORDER BY te."startedAt" ASC, te.id ASC LIMIT 1 FOR UPDATE`,
        [tenantId, taskId, dto.employeeId],
      );
      if (!entries[0]) {
        throw new NotFoundException(
          'No active timer found for this task and employee.',
        );
      }
      const entry = mapTaskTimeEntryScalarRow(entries[0]);
      const now = new Date();
      const elapsedSec = Math.floor(
        (now.getTime() - entry.startedAt.getTime()) / 1000,
      );
      const rows = await tx.query(
        `UPDATE "TaskTimeEntry" AS te SET ` +
          `"endedAt" = ($3::timestamptz AT TIME ZONE 'UTC'), ` +
          `"durationSec" = $4, status = $5::"TaskTimeEntryStatus", ` +
          `notes = $6, "updatedAt" = (now() AT TIME ZONE 'UTC') ` +
          `WHERE te.tenant_id = $1 AND te.id = $2 AND te.status = 'active' ` +
          `RETURNING ${TIME_ENTRY_SCALAR_COLUMNS}`,
        [
          tenantId, entry.id, now.toISOString(), elapsedSec, nextStatus,
          dto.notes ?? entry.notes,
        ],
      );
      if (!rows[0]) {
        throw new NotFoundException(
          'No active timer found for this task and employee.',
        );
      }
      await recalcActualMinutes(tx, tenantId, taskId);
      if (markDone) {
        await tx.query(
          `UPDATE "Task" SET status = 'done'::"TaskStatus", ` +
            `"updatedAt" = (now() AT TIME ZONE 'UTC') ` +
            `WHERE tenant_id = $1 AND id = $2`,
          [tenantId, taskId],
        );
      }
      return mapTaskTimeEntryScalarRow(rows[0]);
    }, WRITE_OPTIONS);
  }

  async pauseTimer(
    tenantId: string, taskId: string,
    dto: { employeeId: string; notes?: string },
  ) {
    return this.finishActiveTimer(tenantId, taskId, dto, 'paused', false);
  }

  async stopTimer(
    tenantId: string, taskId: string,
    dto: { employeeId: string; notes?: string; markDone?: boolean },
  ) {
    return this.finishActiveTimer(
      tenantId, taskId, dto, 'completed', !!dto.markDone,
    );
  }

  async resumeTimer(
    tenantId: string, taskId: string,
    dto: { employeeId: string; notes?: string },
  ): Promise<TaskTimeEntryScalarRow> {
    return this.database.withTenant(tenantId, async (tx) => {
      const paused = await tx.query(
        `SELECT source, notes FROM "TaskTimeEntry" ` +
          `WHERE tenant_id = $1 AND "taskId" = $2 ` +
          `AND "employeeId" = $3 AND status = 'paused' ` +
          `ORDER BY "startedAt" DESC, id DESC LIMIT 1`,
        [tenantId, taskId, dto.employeeId],
      );
      if (!paused[0]) {
        throw new NotFoundException(
          'No paused timer found for this task and employee.',
        );
      }
      const active = await tx.query(
        `SELECT id FROM "TaskTimeEntry" WHERE tenant_id = $1 ` +
          `AND "taskId" = $2 AND "employeeId" = $3 AND status = 'active' ` +
          `LIMIT 1`,
        [tenantId, taskId, dto.employeeId],
      );
      if (active[0]) {
        throw new BadRequestException(
          'A timer is already running for this task. Pause or stop it first.',
        );
      }
      return insertEntry(tx, tenantId, {
        taskId, employeeId: dto.employeeId, startedAt: new Date(),
        endedAt: null, durationSec: 0, status: 'active',
        source: paused[0].source as string,
        notes: dto.notes ?? (paused[0].notes as string | null),
      });
    }, WRITE_OPTIONS);
  }

  async logTime(
    tenantId: string, taskId: string,
    input: {
      employeeId: string; durationSec: number;
      startedAt: Date; endedAt: Date; notes?: string;
    },
  ): Promise<TaskTimeEntryScalarRow> {
    return this.database.withTenant(tenantId, async (tx) => {
      const tasks = await tx.query(
        `SELECT id FROM "Task" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [tenantId, taskId],
      );
      if (!tasks[0]) throw new NotFoundException('Task not found');
      const entry = await insertEntry(tx, tenantId, {
        taskId, employeeId: input.employeeId,
        startedAt: input.startedAt, endedAt: input.endedAt,
        durationSec: input.durationSec, status: 'completed',
        source: 'manual', notes: input.notes ?? null,
      });
      await recalcActualMinutes(tx, tenantId, taskId);
      return entry;
    }, WRITE_OPTIONS);
  }

  // ── reports ('tasks.reports', packet35-B) ──────────────────────

  /** getTimeEntries inputs; null = task missing (service 404s). */
  async timeEntriesPage(
    tenantId: string, taskId: string, page: number, perPage: number,
  ): Promise<{ entries: TaskTimeEntryRow[]; total: number } | null> {
    return this.database.withTenant(tenantId, async (tx) => {
      const tasks = await tx.query(
        `SELECT id FROM "Task" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [tenantId, taskId],
      );
      if (!tasks[0]) return null;
      const rows = await tx.query(
        `SELECT ${TIME_ENTRY_COLUMNS} FROM "TaskTimeEntry" te ` +
          `LEFT JOIN "Employee" e ON e.id = te."employeeId" ` +
          `AND e.tenant_id = $1 ` +
          `WHERE te.tenant_id = $1 AND te."taskId" = $2 ` +
          `ORDER BY te."startedAt" DESC, te.id DESC ` +
          `LIMIT $3 OFFSET $4`,
        [tenantId, taskId, perPage, (page - 1) * perPage],
      );
      const count = await tx.query(
        `SELECT count(*)::text AS total FROM "TaskTimeEntry" ` +
          `WHERE tenant_id = $1 AND "taskId" = $2`,
        [tenantId, taskId],
      );
      return {
        entries: rows.map(mapTaskTimeEntryRow),
        total: Number(count[0]?.total ?? 0),
      };
    }, READ_OPTIONS);
  }

  /**
   * getProductivityReport inputs in one read-only snapshot.
   * Employee select is display fields only — salary/bank/NID and
   * other Employee scalars Prisma returned but the service never
   * reads are NOT selected. Aggregates keep page-scoped empIds.
   */
  async productivityInputs(
    tenantId: string,
    input: {
      startDate: Date; endDate: Date;
      departmentId?: string; employeeId?: string;
      page: number; perPage: number;
    },
  ) {
    return this.database.withTenant(tenantId, async (tx) => {
      const params: unknown[] = [tenantId];
      const where = [`e.tenant_id = $1`, `e.status = 'active'`];
      const bind = (v: unknown) => {
        params.push(v);
        return `$${params.length}`;
      };
      if (input.employeeId) where.push(`e.id = ${bind(input.employeeId)}`);
      if (input.departmentId) {
        where.push(`e."departmentId" = ${bind(input.departmentId)}`);
      }
      const whereSql = where.join(' AND ');
      const employees = await tx.query(
        `SELECT e.id, e."employeeId", e."betterAuthUserId", ` +
          `e."profilePictureUrl", d.name AS "departmentName", ` +
          `g.name AS "designationName" FROM "Employee" e ` +
          `LEFT JOIN "Department" d ON d.id = e."departmentId" ` +
          `AND d.tenant_id = $1 ` +
          `LEFT JOIN "Designation" g ON g.id = e."designationId" ` +
          `AND g.tenant_id = $1 WHERE ${whereSql} ` +
          `ORDER BY e."createdAt" ASC, e.id ASC ` +
          `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, input.perPage, (input.page - 1) * input.perPage],
      );
      const count = await tx.query(
        `SELECT count(*)::text AS total FROM "Employee" e ` +
          `WHERE ${whereSql}`,
        params,
      );
      const empIds = employees.map((e) => e.id as string);
      const range = [wallTime(input.startDate), wallTime(input.endDate)];
      const assigned = empIds.length
        ? await tx.query(
            `SELECT "assignedEmployeeId" AS id, count(*)::int AS n ` +
              `FROM "Task" WHERE tenant_id = $1 ` +
              `AND "assignedEmployeeId" = ANY($2::text[]) ` +
              `AND "createdAt" >= $3::timestamp ` +
              `AND "createdAt" < $4::timestamp ` +
              `GROUP BY "assignedEmployeeId"`,
            [tenantId, empIds, ...range],
          )
        : [];
      const completed = empIds.length
        ? await tx.query(
            `SELECT "assignedEmployeeId" AS id, count(*)::int AS n ` +
              `FROM "Task" WHERE tenant_id = $1 ` +
              `AND "assignedEmployeeId" = ANY($2::text[]) ` +
              `AND status = 'done'::"TaskStatus" ` +
              `AND "updatedAt" >= $3::timestamp ` +
              `AND "updatedAt" < $4::timestamp ` +
              `GROUP BY "assignedEmployeeId"`,
            [tenantId, empIds, ...range],
          )
        : [];
      const time = empIds.length
        ? await tx.query(
            `SELECT "employeeId" AS id, ` +
              `COALESCE(SUM("durationSec"), 0)::int AS "sumSec", ` +
              `count(*)::int AS n, ` +
              `COALESCE(AVG("durationSec"), 0)::float8 AS "avgSec" ` +
              `FROM "TaskTimeEntry" WHERE tenant_id = $1 ` +
              `AND "employeeId" = ANY($2::text[]) ` +
              `AND status IN ('completed', 'paused') ` +
              `AND "startedAt" >= $3::timestamp ` +
              `AND "startedAt" < $4::timestamp ` +
              `GROUP BY "employeeId"`,
            [tenantId, empIds, ...range],
          )
        : [];
      return {
        employees: employees.map((e) => ({
          id: e.id as string,
          employeeId: e.employeeId as string,
          betterAuthUserId: e.betterAuthUserId as string,
          profilePictureUrl: e.profilePictureUrl as string | null,
          department: e.departmentName
            ? { name: e.departmentName as string }
            : null,
          designation: e.designationName
            ? { name: e.designationName as string }
            : null,
        })),
        totalEmployees: Number(count[0]?.total ?? 0),
        assignedTasks: assigned.map((r) => ({
          assignedEmployeeId: r.id as string,
          _count: { _all: r.n as number },
        })),
        completedTasks: completed.map((r) => ({
          assignedEmployeeId: r.id as string,
          _count: { _all: r.n as number },
        })),
        timeEntries: time.map((r) => ({
          employeeId: r.id as string,
          _sum: { durationSec: r.sumSec as number },
          _count: { _all: r.n as number },
          _avg: { durationSec: r.avgSec as number },
        })),
      };
    }, READ_OPTIONS);
  }
}
