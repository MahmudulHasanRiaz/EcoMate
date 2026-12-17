import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for HR shifts (packet7, dual-path flag-off,
 * notifications pattern). Covers ONLY the pure preset reads:
 * listPresets + getPreset, including each preset's currently-open
 * assignments exactly as Prisma's `include` returns them today
 * (list: { id, employeeId } select; detail: full assignment rows).
 *
 * EXCLUSIONS — deliberately NOT converted, stay on Prisma:
 * - createPreset / updatePreset / deactivatePreset /
 *   findOrCreateCustomPreset: writes; their internal existence /
 *   uniqueness / active-assignment-count checks stay Prisma too.
 * - setRotationDay / clearRotationDay / bulkSetRotation /
 *   quickAssignPreset: assignment mutations in Prisma transactions.
 *   Never split across pools.
 * - getRotation (assignments read list): NOT a clean read closure
 *   under this batch's rules — its ensureEmployee existence check
 *   is an internal check that stays Prisma, so flipping only the
 *   assignment list would split one logical read across two pools
 *   (employee deleted between the check and the list would return
 *   an empty rotation instead of 404). Presets only; revisit when
 *   the employee-existence check can move into the same tenant
 *   transaction.
 * - resolveFor: internal attendance-derivation read (effective-dated
 *   OR window), not a preset read; stays Prisma.
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle
 * query builder: Boss's SQL-first principle (DECISIONS.md, PLAN-v3
 * §1.5) — $1-placeholder SQL is the shared truth a future Rust/SQLx
 * service reuses verbatim, and it gives exact control over the
 * shape traps here: the tenant_id -> tenantId alias and TIMESTAMP(3)
 * without time zone (pg would otherwise parse in the process time
 * zone; `AT TIME ZONE 'UTC'` reproduces Prisma's wall-time-as-UTC
 * reading on any host TZ). There is no database/schema/shift*.ts
 * yet, so the row types below are declared here in Prisma model
 * order; they must be checked against that schema file when the
 * integration packet adds it (golden proof, DEC-22).
 *
 * startTime/endTime are TEXT wall-clock strings ("09:00", Asia/
 * Dhaka business day) in the schema — passed through untouched,
 * never parsed into Date/time values. No JSON, Decimal or BigInt
 * columns exist on either table; ints/booleans/notes pass through
 * exactly as pg returns them, SQL NULL as null.
 *
 * Parent + open-assignments run as two queries in ONE read-only
 * tenant transaction (categories pattern: parent-first +
 * `= ANY($n::text[])`, never a relational deep join), so the nested
 * assignments come from the same snapshot as their presets. Prisma
 * runs its include as separate pooled queries; one snapshot can
 * only be more consistent.
 *
 * Tenant isolation is defence-in-depth: withTenant sets the
 * tx-local app.tenant_id GUC (RLS FORCE + tenant_isolation policy
 * on "ShiftPreset" and "ShiftAssignment", migration 0002) AND every
 * query — parent and assignments alike — carries an explicit
 * tenant_id = $1 predicate, so a cross-tenant preset or assignment
 * is invisible here exactly as on the Prisma path (RLS alone
 * there). The tenantId argument must come from requireTenantId()
 * (validated request context), never from request input.
 *
 * Failure contract: errors surface to the caller. There is no
 * silent fallback to Prisma on a Drizzle error — flipping the
 * 'hr-shifts.reads' closure flag off is the rollback. Selection
 * lives in ShiftService via ClosureFlagsService; this repository
 * is flag-agnostic.
 */

/** ShiftPreset scalars in Prisma model order. */
export interface ShiftPresetRow {
  tenantId: string;
  id: string;
  name: string;
  code: string;
  /** Wall-clock "HH:MM" text, not a Date. */
  startTime: string;
  /** Wall-clock "HH:MM" text, not a Date. */
  endTime: string;
  graceMinutes: number;
  breakMinutes: number;
  standardMinutes: number;
  overnight: boolean;
  isActive: boolean;
  notes: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** Open-assignment summary exactly as listPresets' Prisma select. */
export interface ShiftAssignmentSummaryRow {
  id: string;
  employeeId: string;
}

/** ShiftAssignment scalars in Prisma model order (detail include). */
export interface ShiftAssignmentRow {
  tenantId: string;
  id: string;
  employeeId: string;
  shiftPresetId: string;
  dayOfWeek: number;
  effectiveFrom: Date;
  effectiveTo: Date | null;
  createdById: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export type ShiftPresetListRow = ShiftPresetRow & {
  assignments: ShiftAssignmentSummaryRow[];
};

export type ShiftPresetDetailRow = ShiftPresetRow & {
  assignments: ShiftAssignmentRow[];
};

/**
 * Column lists in Prisma model order, aliased to Prisma field names
 * so the mapped object (and its JSON key order) matches a Prisma row
 * exactly. Only tenant_id needs an alias; the rest are already the
 * quoted camelCase column names from the baseline migration.
 */
const PRESET_COLUMNS = [
  'tenant_id AS "tenantId"',
  'id',
  'name',
  'code',
  '"startTime"',
  '"endTime"',
  '"graceMinutes"',
  '"breakMinutes"',
  '"standardMinutes"',
  'overnight',
  '"isActive"',
  'notes',
  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

const ASSIGNMENT_COLUMNS = [
  'tenant_id AS "tenantId"',
  'id',
  '"employeeId"',
  '"shiftPresetId"',
  '"dayOfWeek"',
  `("effectiveFrom" AT TIME ZONE 'UTC') AS "effectiveFrom"`,
  `("effectiveTo" AT TIME ZONE 'UTC') AS "effectiveTo"`,
  '"createdById"',
  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

function toDate(value: unknown): Date {
  // pg returns a Date for timestamptz; a string can only arrive from
  // a fake or a future driver change — normalise so callers always
  // get the Date objects Prisma returns, never strings.
  return value instanceof Date ? value : new Date(value as string);
}

function toDateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

/** Map one raw tx.query row to the exact Prisma ShiftPreset shape. */
export function mapShiftPresetRow(
  row: Record<string, unknown>,
): ShiftPresetRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    name: row.name as string,
    code: row.code as string,
    // TEXT wall-clock strings: pass through, never Date-parsed.
    startTime: row.startTime as string,
    endTime: row.endTime as string,
    graceMinutes: row.graceMinutes as number,
    breakMinutes: row.breakMinutes as number,
    standardMinutes: row.standardMinutes as number,
    overnight: row.overnight as boolean,
    isActive: row.isActive as boolean,
    notes: row.notes as string | null,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

/** Map one raw tx.query row to the exact Prisma ShiftAssignment shape. */
export function mapShiftAssignmentRow(
  row: Record<string, unknown>,
): ShiftAssignmentRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    employeeId: row.employeeId as string,
    shiftPresetId: row.shiftPresetId as string,
    dayOfWeek: row.dayOfWeek as number,
    effectiveFrom: toDate(row.effectiveFrom),
    effectiveTo: toDateOrNull(row.effectiveTo),
    createdById: row.createdById as string | null,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

export class HrShiftsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Preset list with open-assignment summaries, in one read-only
   * tenant transaction. Mirrors the Prisma listPresets exactly:
   * isActive filter unless includeInactive, name asc, assignments
   * restricted to effectiveTo IS NULL with only { id, employeeId }
   * emitted (shiftPresetId is selected solely to group children
   * under their parent and never leaves this method). Two
   * deliberate deviations, both inside previously-unspecified
   * order: `id ASC` tiebreaker after name (name is unique per
   * tenant, so this only pins what Prisma left undefined), and
   * nested assignments ordered `id ASC` where Prisma's include
   * specifies no order.
   */
  async listPresets(
    tenantId: string,
    includeInactive = false,
  ): Promise<ShiftPresetListRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const where = ['tenant_id = $1'];
        if (!includeInactive) {
          params.push(true);
          where.push(`"isActive" = $${params.length}`);
        }
        const rows = await tx.query(
          `SELECT ${PRESET_COLUMNS} FROM "ShiftPreset" ` +
            `WHERE ${where.join(' AND ')} ` +
            `ORDER BY name ASC, id ASC`,
          params,
        );
        if (rows.length === 0) return [];

        const assignmentRows = await tx.query(
          `SELECT id, "employeeId", "shiftPresetId" ` +
            `FROM "ShiftAssignment" ` +
            `WHERE tenant_id = $1 ` +
            `AND "shiftPresetId" = ANY($2::text[]) ` +
            `AND "effectiveTo" IS NULL ` +
            `ORDER BY id ASC`,
          [tenantId, rows.map((r) => r.id as string)],
        );
        const byPreset = new Map<string, ShiftAssignmentSummaryRow[]>();
        for (const assignmentRow of assignmentRows) {
          const summary: ShiftAssignmentSummaryRow = {
            id: assignmentRow.id as string,
            employeeId: assignmentRow.employeeId as string,
          };
          const siblings = byPreset.get(assignmentRow.shiftPresetId as string);
          if (siblings) siblings.push(summary);
          else byPreset.set(assignmentRow.shiftPresetId as string, [summary]);
        }

        return rows.map((row) => ({
          ...mapShiftPresetRow(row),
          assignments: byPreset.get(row.id as string) ?? [],
        }));
      },
      READ_OPTIONS,
    );
  }

  /**
   * Single preset by id within the tenant, with its full
   * open-assignment rows — or null (the service throws the
   * identical 404). The assignments query runs only when the preset
   * exists, in the same read-only tenant transaction. Nested
   * assignments are ordered `id ASC` where Prisma's include
   * specifies no order (deliberate deviation, as in listPresets).
   * effectiveTo is always null in the result (the open-row filter),
   * but the field is emitted exactly as Prisma emits it.
   */
  async getPreset(
    tenantId: string,
    id: string,
  ): Promise<ShiftPresetDetailRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${PRESET_COLUMNS} FROM "ShiftPreset" ` +
            `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (rows.length === 0) return null;

        const assignmentRows = await tx.query(
          `SELECT ${ASSIGNMENT_COLUMNS} FROM "ShiftAssignment" ` +
            `WHERE tenant_id = $1 AND "shiftPresetId" = $2 ` +
            `AND "effectiveTo" IS NULL ` +
            `ORDER BY id ASC`,
          [tenantId, id],
        );

        return {
          ...mapShiftPresetRow(rows[0]),
          assignments: assignmentRows.map(mapShiftAssignmentRow),
        };
      },
      READ_OPTIONS,
    );
  }
}
