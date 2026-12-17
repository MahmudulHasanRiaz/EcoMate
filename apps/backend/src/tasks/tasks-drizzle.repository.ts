import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for tasks (packet7, dual-path flag-off,
 * notifications pattern). Covers ONLY findAll (list + count) and
 * findOne (detail incl. its latest-20 timeEntries include).
 *
 * EXCLUSIONS — deliberately NOT converted, stay on Prisma:
 * - create/update/remove/bulkDelete/bulkUpdate and every timer /
 *   time-entry mutation (start/pause/resume/stop/logTime), including
 *   their internal existence checks and recalcActualMinutes /
 *   generateDisplayId reads. A write closure must never split
 *   across pools, and no write inherits the flipped findOne.
 * - getTimeEntries, getEmployeeTaskList and getProductivityReport:
 *   separate read closures (aggregate/report semantics), not part
 *   of 'tasks.reads' in this batch.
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
 * 'tasks.reads' closure flag off is the rollback. Selection lives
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
}
