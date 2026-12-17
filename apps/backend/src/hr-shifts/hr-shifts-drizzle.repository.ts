import { randomUUID } from 'node:crypto';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for HR shifts (packet7, dual-path flag-off,
 * notifications pattern). Covers ONLY the pure preset reads:
 * listPresets + getPreset, including each preset's currently-open
 * assignments exactly as Prisma's `include` returns them today
 * (list: { id, employeeId } select; detail: full assignment rows).
 *
 * Writes (packet17-F, 'hr-shifts.writes'): preset CRUD +
 * findOrCreateCustomPreset + setRotationDay/clearRotationDay/
 * bulkSetRotation (quickAssignPreset delegates to bulk), each one
 * read-write withTenant tx (see write section below).
 *
 * EXCLUSIONS — deliberately NOT converted, stay on Prisma:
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
 * Packet44-B converted both legs whole-op as the separate
 * 'hr-shifts.rotation-resolution' closure (flag OFF) in
 * hr-shifts-rotation-resolution-drizzle.repository.ts; they are
 * still NOT served by 'hr-shifts.reads'/'hr-shifts.writes'.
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

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

type TxQuery = {
  query: (
    sql: string,
    params?: unknown[],
  ) => Promise<Record<string, unknown>[]>;
};

/** PRESET_COLUMNS with the write alias p (INSERT/UPDATE RETURNING). */
const PRESET_RETURNING = [
  'p.tenant_id AS "tenantId"',
  'p.id',
  'p.name',
  'p.code',
  'p."startTime"',
  'p."endTime"',
  'p."graceMinutes"',
  'p."breakMinutes"',
  'p."standardMinutes"',
  'p.overnight',
  'p."isActive"',
  'p.notes',
  `(p."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(p."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

/** Prisma-shaped coded error (P2002/P2003/P2025 parity). */
function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

/** pg 23505->P2002, 23503->P2003; anything else rethrows raw. */
function rethrowMapped(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505') {
    throw codedError('P2002', 'Unique constraint failed (ShiftPreset)', err);
  }
  if (code === '23503') {
    throw codedError('P2003', 'Foreign key constraint failed (hr-shifts)', err);
  }
  throw err;
}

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

  // ── Writes (packet17-F, 'hr-shifts.writes') ────────────────────
  // Preset CRUD + rotation mutations, each ONE read-write
  // withTenant tx folding the Prisma path's pre-checks in
  // (designations.writes pattern): check order, messages and
  // return shapes unchanged. Derived standardMinutes/overnight
  // stay computed by the service (single source); where the
  // derivation needs the existing row or must not run before a
  // find-or-create hit, the service passes a pure callback the
  // repository invokes inside the tx at the Prisma path's point.
  // Pre-check outcomes throw identical Nest exceptions; races
  // carry Prisma codes (23505->P2002, 23503->P2003, RETURNING
  // 0 rows->P2025). id app-generated; createdAt=updatedAt=
  // (now() AT TIME ZONE 'UTC') on insert, updatedAt bumped on
  // update (@updatedAt client-side). effectiveFrom/effectiveTo
  // use the tx now() — one instant for the whole rotation
  // change, as the Prisma path's single `now` Date.

  async createPreset(
    tenantId: string,
    input: {
      name: string;
      code: string;
      startTime: string;
      endTime: string;
      graceMinutes: number;
      breakMinutes: number;
      standardMinutes: number;
      overnight: boolean;
      notes: string | null;
    },
  ): Promise<ShiftPresetRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          const rows = await tx.query(
            `INSERT INTO "ShiftPreset" AS p ` +
              `(tenant_id, id, name, code, "startTime", "endTime", ` +
              `"graceMinutes", "breakMinutes", "standardMinutes", ` +
              `overnight, "isActive", notes, "createdAt", "updatedAt") ` +
              `VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, ` +
              `true, $11, ${NOW_UTC}, ${NOW_UTC}) ` +
              `RETURNING ${PRESET_RETURNING}`,
            [
              tenantId,
              randomUUID(),
              input.name,
              input.code,
              input.startTime,
              input.endTime,
              input.graceMinutes,
              input.breakMinutes,
              input.standardMinutes,
              input.overnight,
              input.notes,
            ],
          );
          return mapShiftPresetRow(rows[0]);
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  async updatePreset(
    tenantId: string,
    id: string,
    dto: {
      name?: string;
      graceMinutes?: number;
      isActive?: boolean;
      notes?: string;
    },
    derive: (existing: ShiftPresetRow) => {
      startTime: string;
      endTime: string;
      breakMinutes: number;
      standardMinutes: number;
      overnight: boolean;
    },
  ): Promise<ShiftPresetRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const current = await tx.query(
          `SELECT ${PRESET_COLUMNS} FROM "ShiftPreset" ` +
            `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (current.length === 0) {
          throw new NotFoundException('Shift preset not found');
        }
        const derived = derive(mapShiftPresetRow(current[0]));
        const sets: string[] = [];
        const params: unknown[] = [tenantId, id];
        const bind = (value: unknown): string => {
          params.push(value);
          return `$${params.length}`;
        };
        if (dto.name !== undefined) sets.push(`name = ${bind(dto.name)}`);
        sets.push(`"startTime" = ${bind(derived.startTime)}`);
        sets.push(`"endTime" = ${bind(derived.endTime)}`);
        sets.push(`"breakMinutes" = ${bind(derived.breakMinutes)}`);
        sets.push(`"standardMinutes" = ${bind(derived.standardMinutes)}`);
        sets.push(`overnight = ${bind(derived.overnight)}`);
        if (dto.graceMinutes !== undefined) {
          sets.push(`"graceMinutes" = ${bind(dto.graceMinutes)}`);
        }
        if (dto.isActive !== undefined) {
          sets.push(`"isActive" = ${bind(dto.isActive)}`);
        }
        if (dto.notes !== undefined) sets.push(`notes = ${bind(dto.notes)}`);
        sets.push(`"updatedAt" = ${NOW_UTC}`);
        try {
          const rows = await tx.query(
            `UPDATE "ShiftPreset" AS p SET ${sets.join(', ')} ` +
              `WHERE p.tenant_id = $1 AND p.id = $2 ` +
              `RETURNING ${PRESET_RETURNING}`,
            params,
          );
          if (rows.length === 0) {
            throw codedError(
              'P2025',
              'Record to update not found (ShiftPreset)',
            );
          }
          return mapShiftPresetRow(rows[0]);
        } catch (err) {
          if ((err as { code?: string })?.code === 'P2025') throw err;
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  async deactivatePreset(
    tenantId: string,
    id: string,
  ): Promise<ShiftPresetRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const counts = await tx.query<{ count: number }>(
          `SELECT count(*)::int AS count FROM "ShiftAssignment" a ` +
            `WHERE a.tenant_id = $1 AND a."shiftPresetId" = $2 ` +
            `AND a."effectiveTo" IS NULL`,
          [tenantId, id],
        );
        const active = counts[0].count;
        if (active > 0) {
          throw new BadRequestException(
            `Cannot remove this preset — ${active} employee rotation${
              active === 1 ? '' : 's'
            } still use${active === 1 ? 's' : ''} it. Reassign those first.`,
          );
        }
        // No existence pre-check on the Prisma path: a missing id
        // surfaces as raw P2025 there, and coded P2025 here.
        const rows = await tx.query(
          `UPDATE "ShiftPreset" AS p SET "isActive" = false, ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE p.tenant_id = $1 AND p.id = $2 ` +
            `RETURNING ${PRESET_RETURNING}`,
          [tenantId, id],
        );
        if (rows.length === 0) {
          throw codedError('P2025', 'Record to update not found (ShiftPreset)');
        }
        return mapShiftPresetRow(rows[0]);
      },
      WRITE_OPTIONS,
    );
  }

  async findOrCreateCustomPreset(
    tenantId: string,
    input: {
      startTime: string;
      endTime: string;
      graceMinutes: number;
      breakMinutes: number;
      name: string;
      baseCode: string;
      overnight: boolean;
    },
    makeStandardMinutes: () => number,
  ): Promise<ShiftPresetRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const existing = await tx.query(
          `SELECT ${PRESET_COLUMNS} FROM "ShiftPreset" ` +
            `WHERE tenant_id = $1 AND "startTime" = $2 ` +
            `AND "endTime" = $3 AND "graceMinutes" = $4 ` +
            `AND "breakMinutes" = $5 AND "isActive" = true ` +
            `ORDER BY id ASC LIMIT 1`,
          [
            tenantId,
            input.startTime,
            input.endTime,
            input.graceMinutes,
            input.breakMinutes,
          ],
        );
        if (existing.length > 0) return mapShiftPresetRow(existing[0]);

        let code = input.baseCode;
        let counter = 1;
        for (;;) {
          const clash = await tx.query(
            `SELECT p.id FROM "ShiftPreset" p ` +
              `WHERE p.tenant_id = $1 AND p.code = $2 LIMIT 1`,
            [tenantId, code],
          );
          if (clash.length === 0) break;
          code = `${input.baseCode}_${counter++}`;
        }

        const standardMinutes = makeStandardMinutes();
        try {
          const rows = await tx.query(
            `INSERT INTO "ShiftPreset" AS p ` +
              `(tenant_id, id, name, code, "startTime", "endTime", ` +
              `"graceMinutes", "breakMinutes", "standardMinutes", ` +
              `overnight, "isActive", notes, "createdAt", "updatedAt") ` +
              `VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, ` +
              `true, $11, ${NOW_UTC}, ${NOW_UTC}) ` +
              `RETURNING ${PRESET_RETURNING}`,
            [
              tenantId,
              randomUUID(),
              input.name,
              code,
              input.startTime,
              input.endTime,
              input.graceMinutes,
              input.breakMinutes,
              standardMinutes,
              input.overnight,
              'Auto-created custom shift for staff scheduling',
            ],
          );
          return mapShiftPresetRow(rows[0]);
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  private async ensureEmployeeTx(
    tx: TxQuery,
    tenantId: string,
    employeeId: string,
  ): Promise<void> {
    const rows = await tx.query(
      `SELECT e.id FROM "Employee" e ` +
        `WHERE e.tenant_id = $1 AND e.id = $2 LIMIT 1`,
      [tenantId, employeeId],
    );
    if (rows.length === 0) throw new NotFoundException('Employee not found');
  }

  /** Open assignment for one weekday + its preset name, or null. */
  private async openAssignmentTx(
    tx: TxQuery,
    tenantId: string,
    employeeId: string,
    dayOfWeek: number,
  ): Promise<{ id: string; shiftPresetId: string; presetName: string } | null> {
    const rows = await tx.query(
      `SELECT a.id, a."shiftPresetId", p.name AS "presetName" ` +
        `FROM "ShiftAssignment" a ` +
        `LEFT JOIN "ShiftPreset" p ON p.id = a."shiftPresetId" ` +
        `AND p.tenant_id = $1 ` +
        `WHERE a.tenant_id = $1 AND a."employeeId" = $2 ` +
        `AND a."dayOfWeek" = $3 AND a."effectiveTo" IS NULL ` +
        `ORDER BY a.id ASC LIMIT 1`,
      [tenantId, employeeId, dayOfWeek],
    );
    if (rows.length === 0) return null;
    return {
      id: rows[0].id as string,
      shiftPresetId: rows[0].shiftPresetId as string,
      presetName: rows[0].presetName as string,
    };
  }

  private async closeAssignmentTx(
    tx: TxQuery,
    tenantId: string,
    assignmentId: string,
  ): Promise<void> {
    await tx.query(
      `UPDATE "ShiftAssignment" SET "effectiveTo" = ${NOW_UTC}, ` +
        `"updatedAt" = ${NOW_UTC} ` +
        `WHERE tenant_id = $1 AND id = $2`,
      [tenantId, assignmentId],
    );
  }

  private async openAssignmentRowTx(
    tx: TxQuery,
    tenantId: string,
    employeeId: string,
    shiftPresetId: string,
    dayOfWeek: number,
    actorId?: string | null,
  ): Promise<void> {
    try {
      await tx.query(
        `INSERT INTO "ShiftAssignment" ` +
          `(tenant_id, id, "employeeId", "shiftPresetId", "dayOfWeek", ` +
          `"effectiveFrom", "effectiveTo", "createdById", ` +
          `"createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, ` +
          `${NOW_UTC}, NULL, $6, ${NOW_UTC}, ${NOW_UTC})`,
        [
          tenantId,
          randomUUID(),
          employeeId,
          shiftPresetId,
          dayOfWeek,
          actorId ?? null,
        ],
      );
    } catch (err) {
      rethrowMapped(err);
    }
  }

  private async historyTx(
    tx: TxQuery,
    tenantId: string,
    employeeId: string,
    oldValue: string | null,
    newValue: string | null,
    actorId?: string | null,
  ): Promise<void> {
    try {
      await tx.query(
        `INSERT INTO "EmploymentHistory" ` +
          `(tenant_id, id, "employeeId", field, "oldValue", "newValue", ` +
          `"effectiveFrom", "changedById", "createdAt") ` +
          `VALUES ($1, $2, $3, 'shift'::"EmploymentHistoryField", ` +
          `$4, $5, ${NOW_UTC}, $6, ${NOW_UTC})`,
        [
          tenantId,
          randomUUID(),
          employeeId,
          oldValue,
          newValue,
          actorId ?? null,
        ],
      );
    } catch (err) {
      rethrowMapped(err);
    }
  }

  async setRotationDay(
    tenantId: string,
    employeeId: string,
    dayOfWeek: number,
    shiftPresetId: string,
    actorId?: string | null,
  ): Promise<{
    employeeId: string;
    dayOfWeek: number;
    shiftPresetId: string;
    changed: boolean;
  }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        await this.ensureEmployeeTx(tx, tenantId, employeeId);
        const preset = await tx.query(
          `SELECT p.name, p."isActive" FROM "ShiftPreset" p ` +
            `WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1`,
          [tenantId, shiftPresetId],
        );
        if (preset.length === 0) {
          throw new NotFoundException('Shift preset not found');
        }
        if (!preset[0].isActive) {
          throw new BadRequestException(
            'That shift preset is retired and cannot be assigned',
          );
        }
        const open = await this.openAssignmentTx(
          tx,
          tenantId,
          employeeId,
          dayOfWeek,
        );
        if (open?.shiftPresetId === shiftPresetId) {
          return { employeeId, dayOfWeek, shiftPresetId, changed: false };
        }
        if (open) await this.closeAssignmentTx(tx, tenantId, open.id);
        await this.openAssignmentRowTx(
          tx,
          tenantId,
          employeeId,
          shiftPresetId,
          dayOfWeek,
          actorId,
        );
        await this.historyTx(
          tx,
          tenantId,
          employeeId,
          open ? `${dayOfWeek}:${open.presetName}` : null,
          `${dayOfWeek}:${preset[0].name as string}`,
          actorId,
        );
        return { employeeId, dayOfWeek, shiftPresetId, changed: true };
      },
      WRITE_OPTIONS,
    );
  }

  async clearRotationDay(
    tenantId: string,
    employeeId: string,
    dayOfWeek: number,
    actorId?: string | null,
  ): Promise<{ employeeId: string; dayOfWeek: number; changed: boolean }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        await this.ensureEmployeeTx(tx, tenantId, employeeId);
        const open = await this.openAssignmentTx(
          tx,
          tenantId,
          employeeId,
          dayOfWeek,
        );
        if (!open) return { employeeId, dayOfWeek, changed: false };
        await this.closeAssignmentTx(tx, tenantId, open.id);
        await this.historyTx(
          tx,
          tenantId,
          employeeId,
          `${dayOfWeek}:${open.presetName}`,
          null,
          actorId,
        );
        return { employeeId, dayOfWeek, changed: true };
      },
      WRITE_OPTIONS,
    );
  }

  async bulkSetRotation(
    tenantId: string,
    employeeId: string,
    rotations: { dayOfWeek: number; shiftPresetId?: string | null }[],
    actorId?: string | null,
  ): Promise<{ employeeId: string; changedCount: number; total: number }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        await this.ensureEmployeeTx(tx, tenantId, employeeId);
        let changedCount = 0;
        for (const item of rotations) {
          const { dayOfWeek, shiftPresetId } = item;
          const open = await this.openAssignmentTx(
            tx,
            tenantId,
            employeeId,
            dayOfWeek,
          );
          if (!shiftPresetId) {
            if (open) {
              await this.closeAssignmentTx(tx, tenantId, open.id);
              await this.historyTx(
                tx,
                tenantId,
                employeeId,
                `${dayOfWeek}:${open.presetName}`,
                null,
                actorId,
              );
              changedCount++;
            }
            continue;
          }
          if (open?.shiftPresetId === shiftPresetId) continue;
          const preset = await tx.query(
            `SELECT p.name, p."isActive" FROM "ShiftPreset" p ` +
              `WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1`,
            [tenantId, shiftPresetId],
          );
          if (preset.length === 0 || !preset[0].isActive) {
            throw new BadRequestException(
              `Shift preset ${shiftPresetId} is invalid or retired`,
            );
          }
          if (open) await this.closeAssignmentTx(tx, tenantId, open.id);
          await this.openAssignmentRowTx(
            tx,
            tenantId,
            employeeId,
            shiftPresetId,
            dayOfWeek,
            actorId,
          );
          await this.historyTx(
            tx,
            tenantId,
            employeeId,
            open ? `${dayOfWeek}:${open.presetName}` : null,
            `${dayOfWeek}:${preset[0].name as string}`,
            actorId,
          );
          changedCount++;
        }
        return { employeeId, changedCount, total: rotations.length };
      },
      WRITE_OPTIONS,
    );
  }
}
