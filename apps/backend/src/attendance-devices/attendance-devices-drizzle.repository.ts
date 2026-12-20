import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle path for attendance-devices (packet9 batch D, dual-path
 * flag-off, settings.writes pattern). Closure
 * 'attendance-devices.crud' covers listDevices, createDevice,
 * updateDevice, deleteDevice, testConnection/syncDevice status
 * writes, listMappings, createMapping, deleteMapping, listEvents
 * and AttendanceSettingsService get/updateSettings.
 *
 * Deliberately NOT in this closure: ingestEvents/persistRaw. Its
 * PROCESSED leg writes through HrAttendanceService.ingestMachineEvent
 * (hr-attendance module, Prisma) between this module's mapping read
 * and raw-event insert; converting only this module's statements
 * would split one logical operation's writes across the two pools
 * (PLAN-v3 §3.6). Ingest converts with the hr-attendance write
 * closure; until then it stays on Prisma even with this flag on.
 * testConnection/syncDevice keep their TCP probe OUTSIDE any tx
 * (no external calls inside a transaction): device read and status
 * write are separate short txs, exactly as separate as the Prisma
 * statements were.
 *
 * Why parameterized pure SQL on tx.query: Boss's SQL-first principle
 * (DECISIONS.md, PLAN-v3 §1.5) — $1-placeholder SQL is the shared
 * truth a future Rust/SQLx service reuses verbatim.
 *
 * Semantics matched to the Prisma calls replaced:
 * - Row shapes are Prisma model order, tenantId first. listDevices
 *   returns the DEVICE_SAFE_SELECT fields (no tenantId, never
 *   credentialsEncrypted) plus mappingCount/unmappedEventCount;
 *   create/update return the full row minus credentialsEncrypted
 *   (stripped in the service, both paths); deleteDevice returns the
 *   FULL row including credentialsEncrypted, as the Prisma delete
 *   did — preserved under THIS flag; packet50-C converts
 *   create/update/delete presence/write-only under the separate
 *   'attendance-devices.credential-presence' flag.
 * - createDevice: undefined DTO fields insert NULL / DB defaults
 *   (enabled false, syncStatus 'IDLE' set by the service), id is
 *   app-generated (Prisma @default(uuid()) is client-side),
 *   createdAt/updatedAt explicit (now() AT TIME ZONE 'UTC') —
 *   TIMESTAMP(3) wall-time-as-UTC; reads cast AT TIME ZONE 'UTC' so
 *   pg returns the instant Prisma would. Date params bind as ISO
 *   strings through ($n::timestamptz AT TIME ZONE 'UTC').
 * - updateDevice: the service strips syncStatus/credentialsEncrypted
 *   first (both paths); here only whitelisted DTO columns can reach
 *   the SET clause (fixed identifiers, bound values), undefined is
 *   stripped, explicit null clears nullable columns, updatedAt
 *   always bumps (Prisma @updatedAt), and 0 RETURNING rows = the
 *   service's NotFoundException. Prisma would reject unknown keys
 *   with a validation error; the whitelist ignores them instead —
 *   unreachable through UpdateAttendanceDeviceDto, noted for golden
 *   proof. Null into a NOT NULL column surfaces as SQLSTATE 23502
 *   where Prisma raised its own validation error.
 * - createMapping runs device check, employee check, both conflict
 *   pre-checks and the insert in ONE read-write tx and returns a
 *   discriminated outcome; the service throws the exact same
 *   NotFound/BadRequest/Conflict messages. A race past the
 *   pre-checks hits the (deviceId, deviceEmployeeId) /
 *   (deviceId, employeeId) unique indexes as SQLSTATE 23505, which
 *   the service maps to the same generic ConflictException the
 *   Prisma P2002 leg produced (idempotency by unique constraint).
 * - listMappings joins Employee for (employeeId, betterAuthUserId)
 *   and batch-reads UserProfile displays in the same tx (the
 *   model is @@map("User") — production table name, packet8 golden
 *   lesson;
 *   loadProfileDisplays query, SQL form); name shaping stays in the
 *   service, shared by both paths.
 * - listEvents: device-exists check, page and count in one
 *   read-only tx. An invalid status string surfaces as SQLSTATE
 *   22P02 (enum cast) where Prisma raised a validation error.
 * - AttendanceSettings upsert conflicts on the composite PK
 *   (tenant_id, id) with id='global'; updatedById undefined inserts
 *   NULL and, on conflict, Prisma strips undefined (keeps stored) —
 *   the $hasUpdatedBy flag carries that distinction. getSettings
 *   never creates; the service's APP default covers a missing row.
 * - List orderings keep Prisma's createdAt/occurredAt DESC and add
 *   id as unique tiebreaker (Prisma left ties unspecified).
 *
 * Tenant isolation is defence-in-depth: withTenant sets the tx-local
 * app.tenant_id GUC (FORCE RLS + tenant_isolation policy) AND every
 * query carries tenant_id = $1. tenantId must come from
 * requireTenantId(), never request input. Selection lives in the
 * services via ClosureFlagsService; this repository is flag-agnostic
 * and errors surface (no silent Prisma fallback).
 *
 * No database/schema/attendance-*.ts yet, so row types are declared
 * here in Prisma model order; check against the schema file when
 * the integration packet adds it (golden proof, DEC-22).
 */

export interface AttendanceDeviceRow {
  tenantId: string;
  id: string;
  name: string;
  deviceType: string;
  vendor: string | null;
  identifier: string | null;
  location: string | null;
  connectionMethod: string;
  host: string | null;
  port: number | null;
  enabled: boolean;
  syncStatus: string;
  lastSyncAt: Date | null;
  lastSyncError: string | null;
  credentialsEncrypted: string | null;
  createdById: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** listDevices row: DEVICE_SAFE_SELECT order + the two counts. */
export interface AttendanceDeviceListRow {
  id: string;
  name: string;
  deviceType: string;
  vendor: string | null;
  identifier: string | null;
  location: string | null;
  connectionMethod: string;
  host: string | null;
  port: number | null;
  enabled: boolean;
  syncStatus: string;
  lastSyncAt: Date | null;
  lastSyncError: string | null;
  createdById: string | null;
  createdAt: Date;
  updatedAt: Date;
  mappingCount: number;
  unmappedEventCount: number;
}

export interface DeviceEmployeeMappingRow {
  tenantId: string;
  id: string;
  deviceId: string;
  employeeId: string;
  deviceEmployeeId: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface MappingWithEmployeeRow extends DeviceEmployeeMappingRow {
  employee: { employeeId: string; betterAuthUserId: string } | null;
}

export interface ProfileDisplayRow {
  betterAuthUserId: string | null;
  firstName: string;
  lastName: string;
  email: string;
}

export interface RawAttendanceEventRow {
  tenantId: string;
  id: string;
  deviceId: string | null;
  deviceEmployeeId: string | null;
  employeeId: string | null;
  eventType: string;
  occurredAt: Date;
  rawPayload: unknown;
  idempotencyKey: string;
  status: string;
  ingestedAt: Date;
}

export interface AttendanceSettingsRow {
  tenantId: string;
  id: string;
  mode: string;
  updatedById: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export type CreateMappingOutcome =
  | { kind: 'device-not-found' }
  | { kind: 'employee-not-found' }
  | { kind: 'none-method' }
  | { kind: 'conflict-device-employee' }
  | { kind: 'conflict-employee' }
  | { kind: 'created'; mapping: DeviceEmployeeMappingRow };

function ts(alias: string, column: string): string {
  return `(${alias}."${column}" AT TIME ZONE 'UTC') AS "${column}"`;
}

const DEVICE_COLUMNS = [
  'd.tenant_id AS "tenantId"',
  'd.id',
  'd.name',
  'd."deviceType"',
  'd.vendor',
  'd.identifier',
  'd.location',
  'd."connectionMethod"',
  'd.host',
  'd.port',
  'd.enabled',
  'd."syncStatus"',
  ts('d', 'lastSyncAt'),
  'd."lastSyncError"',
  'd."credentialsEncrypted"',
  'd."createdById"',
  ts('d', 'createdAt'),
  ts('d', 'updatedAt'),
].join(', ');

const DEVICE_LIST_COLUMNS = [
  'd.id',
  'd.name',
  'd."deviceType"',
  'd.vendor',
  'd.identifier',
  'd.location',
  'd."connectionMethod"',
  'd.host',
  'd.port',
  'd.enabled',
  'd."syncStatus"',
  ts('d', 'lastSyncAt'),
  'd."lastSyncError"',
  'd."createdById"',
  ts('d', 'createdAt'),
  ts('d', 'updatedAt'),
].join(', ');

const MAPPING_COLUMNS = [
  'm.tenant_id AS "tenantId"',
  'm.id',
  'm."deviceId"',
  'm."employeeId"',
  'm."deviceEmployeeId"',
  ts('m', 'createdAt'),
  ts('m', 'updatedAt'),
].join(', ');

const EVENT_COLUMNS = [
  'e.tenant_id AS "tenantId"',
  'e.id',
  'e."deviceId"',
  'e."deviceEmployeeId"',
  'e."employeeId"',
  'e."eventType"',
  ts('e', 'occurredAt'),
  'e."rawPayload"',
  'e."idempotencyKey"',
  'e.status',
  ts('e', 'ingestedAt'),
].join(', ');

const SETTINGS_COLUMNS = [
  's.tenant_id AS "tenantId"',
  's.id',
  's.mode',
  's."updatedById"',
  ts('s', 'createdAt'),
  ts('s', 'updatedAt'),
].join(', ');

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}

function toDateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

export function mapAttendanceDeviceRow(
  row: Record<string, unknown>,
): AttendanceDeviceRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    name: row.name as string,
    deviceType: row.deviceType as string,
    vendor: row.vendor as string | null,
    identifier: row.identifier as string | null,
    location: row.location as string | null,
    connectionMethod: row.connectionMethod as string,
    host: row.host as string | null,
    port: row.port as number | null,
    enabled: row.enabled as boolean,
    syncStatus: row.syncStatus as string,
    lastSyncAt: toDateOrNull(row.lastSyncAt),
    lastSyncError: row.lastSyncError as string | null,
    credentialsEncrypted: row.credentialsEncrypted as string | null,
    createdById: row.createdById as string | null,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

export function mapAttendanceDeviceListRow(
  row: Record<string, unknown>,
): AttendanceDeviceListRow {
  return {
    id: row.id as string,
    name: row.name as string,
    deviceType: row.deviceType as string,
    vendor: row.vendor as string | null,
    identifier: row.identifier as string | null,
    location: row.location as string | null,
    connectionMethod: row.connectionMethod as string,
    host: row.host as string | null,
    port: row.port as number | null,
    enabled: row.enabled as boolean,
    syncStatus: row.syncStatus as string,
    lastSyncAt: toDateOrNull(row.lastSyncAt),
    lastSyncError: row.lastSyncError as string | null,
    createdById: row.createdById as string | null,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
    mappingCount: row.mappingCount as number,
    unmappedEventCount: row.unmappedEventCount as number,
  };
}

export function mapMappingRow(
  row: Record<string, unknown>,
): DeviceEmployeeMappingRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    deviceId: row.deviceId as string,
    employeeId: row.employeeId as string,
    deviceEmployeeId: row.deviceEmployeeId as string,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

export function mapRawAttendanceEventRow(
  row: Record<string, unknown>,
): RawAttendanceEventRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    deviceId: row.deviceId as string | null,
    deviceEmployeeId: row.deviceEmployeeId as string | null,
    employeeId: row.employeeId as string | null,
    eventType: row.eventType as string,
    occurredAt: toDate(row.occurredAt),
    rawPayload: row.rawPayload ?? null,
    idempotencyKey: row.idempotencyKey as string,
    status: row.status as string,
    ingestedAt: toDate(row.ingestedAt),
  };
}

export function mapAttendanceSettingsRow(
  row: Record<string, unknown>,
): AttendanceSettingsRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    mode: row.mode as string,
    updatedById: row.updatedById as string | null,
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

/** DTO columns updateDevice may write (syncStatus/credentials stripped). */
const DEVICE_UPDATE_COLUMNS = [
  'name',
  'deviceType',
  'vendor',
  'identifier',
  'location',
  'connectionMethod',
  'host',
  'port',
  'enabled',
] as const;

export class AttendanceDevicesDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  async listDevices(tenantId: string): Promise<AttendanceDeviceListRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${DEVICE_LIST_COLUMNS}, ` +
            `(SELECT count(*)::int FROM "DeviceEmployeeMapping" m ` +
            `WHERE m.tenant_id = $1 AND m."deviceId" = d.id) ` +
            `AS "mappingCount", ` +
            `(SELECT count(*)::int FROM "RawAttendanceEvent" e ` +
            `WHERE e.tenant_id = $1 AND e."deviceId" = d.id ` +
            `AND e.status = 'UNMAPPED') AS "unmappedEventCount" ` +
            `FROM "AttendanceDevice" d WHERE d.tenant_id = $1 ` +
            `ORDER BY d."createdAt" DESC, d.id DESC`,
          [tenantId],
        );
        return rows.map(mapAttendanceDeviceListRow);
      },
      READ_OPTIONS,
    );
  }

  async createDevice(
    tenantId: string,
    data: {
      name: string;
      deviceType: string;
      vendor?: string | null;
      identifier?: string | null;
      location?: string | null;
      connectionMethod: string;
      host?: string | null;
      port?: number | null;
      enabled?: boolean;
      syncStatus: string;
      credentialsEncrypted?: string | null;
      createdById?: string | null;
    },
  ): Promise<AttendanceDeviceRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `INSERT INTO "AttendanceDevice" AS d ` +
            `(tenant_id, id, name, "deviceType", vendor, identifier, ` +
            `location, "connectionMethod", host, port, enabled, ` +
            `"syncStatus", "lastSyncAt", "lastSyncError", ` +
            `"credentialsEncrypted", "createdById", "createdAt", ` +
            `"updatedAt") VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, ` +
            `$10, $11, $12, NULL, NULL, $13, $14, ` +
            `(now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')) ` +
            `RETURNING ${DEVICE_COLUMNS}`,
          [
            tenantId,
            randomUUID(),
            data.name,
            data.deviceType,
            data.vendor ?? null,
            data.identifier ?? null,
            data.location ?? null,
            data.connectionMethod,
            data.host ?? null,
            data.port ?? null,
            data.enabled ?? false,
            data.syncStatus,
            data.credentialsEncrypted ?? null,
            data.createdById ?? null,
          ],
        );
        return mapAttendanceDeviceRow(rows[0]);
      },
      WRITE_OPTIONS,
    );
  }

  /** Null = no such device (service throws NotFound). */
  async updateDevice(
    tenantId: string,
    id: string,
    fields: Record<string, unknown>,
  ): Promise<AttendanceDeviceRow | null> {
    const sets: string[] = [];
    const params: unknown[] = [tenantId, id];
    for (const column of DEVICE_UPDATE_COLUMNS) {
      if (fields[column] !== undefined) {
        params.push(fields[column]);
        sets.push(`"${column}" = $${params.length}`);
      }
    }
    sets.push(`"updatedAt" = (now() AT TIME ZONE 'UTC')`);
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `UPDATE "AttendanceDevice" d SET ${sets.join(', ')} ` +
            `WHERE d.tenant_id = $1 AND d.id = $2 ` +
            `RETURNING ${DEVICE_COLUMNS}`,
          params,
        );
        return rows.length > 0 ? mapAttendanceDeviceRow(rows[0]) : null;
      },
      WRITE_OPTIONS,
    );
  }

  /** Full deleted row (incl. credentials, as Prisma returned); null = 404. */
  async deleteDevice(
    tenantId: string,
    id: string,
  ): Promise<AttendanceDeviceRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `DELETE FROM "AttendanceDevice" d ` +
            `WHERE d.tenant_id = $1 AND d.id = $2 ` +
            `RETURNING ${DEVICE_COLUMNS}`,
          [tenantId, id],
        );
        return rows.length > 0 ? mapAttendanceDeviceRow(rows[0]) : null;
      },
      WRITE_OPTIONS,
    );
  }

  /** requireDevice leg: full row or null. */
  async findDevice(
    tenantId: string,
    id: string,
  ): Promise<AttendanceDeviceRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${DEVICE_COLUMNS} FROM "AttendanceDevice" d ` +
            `WHERE d.tenant_id = $1 AND d.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        return rows.length > 0 ? mapAttendanceDeviceRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  /**
   * testConnection/syncDevice status write. Only the keys present in
   * `fields` are written (lastSyncError/lastSyncAt may be explicit
   * null); updatedAt always bumps, as Prisma's update did.
   */
  async updateSyncState(
    tenantId: string,
    id: string,
    fields: {
      syncStatus: string;
      lastSyncError?: string | null;
      lastSyncAt?: Date;
    },
  ): Promise<void> {
    const sets = ['"syncStatus" = $3'];
    const params: unknown[] = [tenantId, id, fields.syncStatus];
    if (fields.lastSyncError !== undefined) {
      params.push(fields.lastSyncError);
      sets.push(`"lastSyncError" = $${params.length}`);
    }
    if (fields.lastSyncAt !== undefined) {
      params.push(fields.lastSyncAt.toISOString());
      sets.push(
        `"lastSyncAt" = ($${params.length}::timestamptz AT TIME ZONE 'UTC')`,
      );
    }
    sets.push(`"updatedAt" = (now() AT TIME ZONE 'UTC')`);
    await this.database.withTenant(
      tenantId,
      async (tx) => {
        await tx.query(
          `UPDATE "AttendanceDevice" SET ${sets.join(', ')} ` +
            `WHERE tenant_id = $1 AND id = $2`,
          params,
        );
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * listMappings legs in one read-only tx. Null = device not found.
   * Profile displays are the loadProfileDisplays batch query in SQL
   * form; the service shapes names exactly as on the Prisma path.
   */
  async listMappings(
    tenantId: string,
    deviceId: string,
  ): Promise<{
    mappings: MappingWithEmployeeRow[];
    profiles: ProfileDisplayRow[];
  } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const device = await tx.query(
          `SELECT d.id FROM "AttendanceDevice" d ` +
            `WHERE d.tenant_id = $1 AND d.id = $2 LIMIT 1`,
          [tenantId, deviceId],
        );
        if (device.length === 0) return null;
        const rows = await tx.query(
          `SELECT ${MAPPING_COLUMNS}, ` +
            `e."employeeId" AS "empEmployeeId", ` +
            `e."betterAuthUserId" AS "empBetterAuthUserId" ` +
            `FROM "DeviceEmployeeMapping" m ` +
            `LEFT JOIN "Employee" e ` +
            `ON e.id = m."employeeId" AND e.tenant_id = $1 ` +
            `WHERE m.tenant_id = $1 AND m."deviceId" = $2 ` +
            `ORDER BY m."createdAt" DESC, m.id DESC`,
          [tenantId, deviceId],
        );
        const mappings: MappingWithEmployeeRow[] = rows.map((row) => ({
          ...mapMappingRow(row),
          employee:
            row.empEmployeeId === null || row.empEmployeeId === undefined
              ? null
              : {
                  employeeId: row.empEmployeeId as string,
                  betterAuthUserId: row.empBetterAuthUserId as string,
                },
        }));
        const centralIds = [
          ...new Set(
            mappings
              .map((m) => m.employee?.betterAuthUserId)
              .filter(Boolean) as string[],
          ),
        ];
        const profiles =
          centralIds.length === 0
            ? []
            : (
                await tx.query(
                  `SELECT p."betterAuthUserId", p."firstName", ` +
                    `p."lastName", p.email FROM "User" p ` +
                    `WHERE p.tenant_id = $1 ` +
                    `AND p."betterAuthUserId" = ANY($2::text[])`,
                  [tenantId, centralIds],
                )
              ).map((row) => ({
                betterAuthUserId: row.betterAuthUserId as string | null,
                firstName: row.firstName as string,
                lastName: row.lastName as string,
                email: row.email as string,
              }));
        return { mappings, profiles };
      },
      READ_OPTIONS,
    );
  }

  /**
   * createMapping whole closure in one read-write tx (see header).
   * A unique-index race surfaces as SQLSTATE 23505 to the caller.
   */
  async createMapping(
    tenantId: string,
    deviceId: string,
    employeeId: string,
    deviceEmployeeId: string,
  ): Promise<CreateMappingOutcome> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const device = await tx.query(
          `SELECT d.id FROM "AttendanceDevice" d ` +
            `WHERE d.tenant_id = $1 AND d.id = $2 LIMIT 1`,
          [tenantId, deviceId],
        );
        if (device.length === 0) return { kind: 'device-not-found' };
        const employees = await tx.query(
          `SELECT e.id, e."attendanceMethod" FROM "Employee" e ` +
            `WHERE e.tenant_id = $1 AND e.id = $2 LIMIT 1`,
          [tenantId, employeeId],
        );
        if (employees.length === 0) return { kind: 'employee-not-found' };
        if (employees[0].attendanceMethod === 'NONE') {
          return { kind: 'none-method' };
        }
        const byDeviceEmployee = await tx.query(
          `SELECT m.id FROM "DeviceEmployeeMapping" m ` +
            `WHERE m.tenant_id = $1 AND m."deviceId" = $2 ` +
            `AND m."deviceEmployeeId" = $3 LIMIT 1`,
          [tenantId, deviceId, deviceEmployeeId],
        );
        if (byDeviceEmployee.length > 0) {
          return { kind: 'conflict-device-employee' };
        }
        const byEmployee = await tx.query(
          `SELECT m.id FROM "DeviceEmployeeMapping" m ` +
            `WHERE m.tenant_id = $1 AND m."deviceId" = $2 ` +
            `AND m."employeeId" = $3 LIMIT 1`,
          [tenantId, deviceId, employeeId],
        );
        if (byEmployee.length > 0) return { kind: 'conflict-employee' };
        const rows = await tx.query(
          `INSERT INTO "DeviceEmployeeMapping" AS m ` +
            `(tenant_id, id, "deviceId", "employeeId", ` +
            `"deviceEmployeeId", "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, $4, $5, ` +
            `(now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')) ` +
            `RETURNING ${MAPPING_COLUMNS}`,
          [tenantId, randomUUID(), deviceId, employeeId, deviceEmployeeId],
        );
        return { kind: 'created', mapping: mapMappingRow(rows[0]) };
      },
      WRITE_OPTIONS,
    );
  }

  /** deleteMapping leg; false = nothing deleted (service 404s). */
  async deleteMapping(
    tenantId: string,
    deviceId: string,
    mappingId: string,
  ): Promise<boolean> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `DELETE FROM "DeviceEmployeeMapping" ` +
            `WHERE tenant_id = $1 AND id = $2 AND "deviceId" = $3 ` +
            `RETURNING id`,
          [tenantId, mappingId, deviceId],
        );
        return rows.length > 0;
      },
      WRITE_OPTIONS,
    );
  }

  /** listEvents legs in one read-only tx; null = device not found. */
  async listEvents(
    tenantId: string,
    deviceId: string,
    status: string | undefined,
    skip: number,
    take: number,
  ): Promise<{ items: RawAttendanceEventRow[]; total: number } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const device = await tx.query(
          `SELECT d.id FROM "AttendanceDevice" d ` +
            `WHERE d.tenant_id = $1 AND d.id = $2 LIMIT 1`,
          [tenantId, deviceId],
        );
        if (device.length === 0) return null;
        const where =
          `e.tenant_id = $1 AND e."deviceId" = $2` +
          (status ? ` AND e.status = $3` : '');
        const filterParams: unknown[] = status
          ? [tenantId, deviceId, status]
          : [tenantId, deviceId];
        const items = (
          await tx.query(
            `SELECT ${EVENT_COLUMNS} FROM "RawAttendanceEvent" e ` +
              `WHERE ${where} ` +
              `ORDER BY e."occurredAt" DESC, e.id DESC ` +
              `LIMIT $${filterParams.length + 1} ` +
              `OFFSET $${filterParams.length + 2}`,
            [...filterParams, take, skip],
          )
        ).map(mapRawAttendanceEventRow);
        const counts = await tx.query(
          `SELECT count(*)::int AS count FROM "RawAttendanceEvent" e ` +
            `WHERE ${where}`,
          filterParams,
        );
        return { items, total: counts[0].count as number };
      },
      READ_OPTIONS,
    );
  }

  /** AttendanceSettings getSettings leg; null = no row yet. */
  async findSettings(tenantId: string): Promise<AttendanceSettingsRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${SETTINGS_COLUMNS} FROM "AttendanceSettings" s ` +
            `WHERE s.tenant_id = $1 AND s.id = $2 LIMIT 1`,
          [tenantId, 'global'],
        );
        return rows.length > 0 ? mapAttendanceSettingsRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  /** AttendanceSettings updateSettings upsert on composite PK. */
  async upsertSettings(
    tenantId: string,
    mode: string,
    updatedById?: string | null,
  ): Promise<AttendanceSettingsRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `INSERT INTO "AttendanceSettings" AS s ` +
            `(tenant_id, id, mode, "updatedById", "createdAt", ` +
            `"updatedAt") VALUES ($1, $2, $3, $4, ` +
            `(now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')) ` +
            `ON CONFLICT (tenant_id, id) DO UPDATE SET mode = $3, ` +
            `"updatedById" = CASE WHEN $5 THEN $4 ` +
            `ELSE s."updatedById" END, ` +
            `"updatedAt" = (now() AT TIME ZONE 'UTC') ` +
            `RETURNING ${SETTINGS_COLUMNS}`,
          [
            tenantId,
            'global',
            mode,
            updatedById ?? null,
            updatedById !== undefined,
          ],
        );
        return mapAttendanceSettingsRow(rows[0]);
      },
      WRITE_OPTIONS,
    );
  }
}
