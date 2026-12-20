import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet50-C secret residue —
 * 'attendance-devices.credential-presence' (flag OFF,
 * fail-to-Prisma): the AttendanceDevice create / update /
 * delete legs in AttendanceDevicesService. The device
 * credential is write-only by design today — supplied at
 * create, encrypted in the service, stripped from the
 * create/update responses, and never decrypted anywhere —
 * yet every leg still loads the ciphertext into the
 * process: Prisma create/update return the full row (the
 * service strips credentialsEncrypted afterwards), the
 * Prisma update/delete pre-reads load it, the
 * 'attendance-devices.crud' RETURNING lists it, and
 * deleteDevice returns it to the API caller outright
 * (packet9 header: "preserved, not fixed").
 *
 * SECRET RULE (stricter than Prisma): the stored
 * credential value is never selected. It appears only as
 * the INSERT target column bound to the service-computed
 * ciphertext parameter, and inside the hasCredentials
 * presence boolean computed in SQL
 * (IS NOT NULL AND <> '' mirrors JS truthiness). Every
 * RETURNING list carries the safe device projection +
 * hasCredentials in the credential's model-order slot.
 * Nothing logs; no error names a value. Golden sentinel
 * asserts seeded + supplied secrets appear in no result
 * or log; unit spec asserts the SQL shape.
 *
 * Scope is exactly those three write legs, taking
 * precedence over 'attendance-devices.crud' for them when
 * this flag is on; list/mappings/events/settings stay on
 * their existing paths. The testConnection/syncDevice
 * requireDevice read pinned here converted in packet51-C
 * ('attendance-devices.sync-status-presence'); the
 * mappings/events/ingest requireDevice existence reads on
 * the Prisma path remain pinned there.
 * Update keeps today's surface exactly: a supplied
 * credentialsEncrypted is stripped by the service on both
 * paths, so rotation stays impossible until a designed
 * write leg exists — not widened here.
 *
 * Parity / pinned divergences (flag-ON only):
 * - Responses gain hasCredentials (additive presence);
 *   delete no longer returns credentialsEncrypted
 *   (redacted, the packet44-C response convention).
 * - Update/delete are one statement; Prisma pre-reads
 *   then writes (a concurrent delete between them errors
 *   there, reads NotFound here — same 404 surface).
 * - Update writes only the crud whitelist columns;
 *   unknown dto keys are ignored where Prisma raises a
 *   validation error (packet9 pin, unreachable via DTO).
 * Context-less / flags-unwired stays Prisma (selector
 * null); enabled-but-unwired throws.
 *
 * SQL-first: parameterized pure SQL, explicit
 * tenant_id = $1 (defence in depth over withTenant RLS;
 * Prisma relies on RLS alone), one read-write tx per
 * leg. Registry entry is coordinator-owned at
 * integration; DRIZZLE_CLOSURE_ATTENDANCE_DEVICES_
 * CREDENTIAL_PRESENCE (+_TENANTS) companions OFF on all
 * four surfaces. Default OFF.
 */

export const ATTENDANCE_DEVICES_CREDENTIAL_PRESENCE_CLOSURE =
  'attendance-devices.credential-presence';

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

// Packet61-G shadow read leg only: read-only tx, presence
// boolean in SQL, credential value never selected.
const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

function ts(column: string): string {
  return `(d."${column}" AT TIME ZONE 'UTC') AS "${column}"`;
}

/** Safe projection + presence boolean; secret never a column. */
const DEVICE_PRESENCE_COLUMNS = [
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
  ts('lastSyncAt'),
  'd."lastSyncError"',
  `(d."credentialsEncrypted" IS NOT NULL AND ` +
    `d."credentialsEncrypted" <> '') AS "hasCredentials"`,
  'd."createdById"',
  ts('createdAt'),
  ts('updatedAt'),
].join(', ');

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

export interface AttendanceDevicePresenceRow {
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
  hasCredentials: boolean;
  createdById: string | null;
  createdAt: Date;
  updatedAt: Date;
}

type Row = Record<string, unknown>;

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}

function mapRow(row: Row): AttendanceDevicePresenceRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    name: row.name as string,
    deviceType: row.deviceType as string,
    vendor: (row.vendor as string | null) ?? null,
    identifier: (row.identifier as string | null) ?? null,
    location: (row.location as string | null) ?? null,
    connectionMethod: row.connectionMethod as string,
    host: (row.host as string | null) ?? null,
    port: (row.port as number | null) ?? null,
    enabled: row.enabled === true,
    syncStatus: row.syncStatus as string,
    lastSyncAt:
      row.lastSyncAt == null ? null : toDate(row.lastSyncAt),
    lastSyncError: (row.lastSyncError as string | null) ?? null,
    hasCredentials: row.hasCredentials === true,
    createdById: (row.createdById as string | null) ?? null,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

export function selectAttendanceDeviceCredentialPresence(
  repository:
    | AttendanceDeviceCredentialPresenceDrizzleRepository
    | undefined,
  flags: ClosureFlagsService | undefined,
): {
  repository: AttendanceDeviceCredentialPresenceDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  // Context-less legs stay Prisma (no tenant to scope withTenant to).
  if (!tenantId) return null;
  if (
    !flags.isClosureEnabled(
      ATTENDANCE_DEVICES_CREDENTIAL_PRESENCE_CLOSURE,
      tenantId,
    )
  )
    return null;
  if (!repository) {
    throw new Error(
      'Closure "attendance-devices.credential-presence" is ' +
        'enabled but DatabaseService is not wired into ' +
        'AttendanceDevicesModule; refusing to silently fall ' +
        'back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class AttendanceDeviceCredentialPresenceDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Packet61-G shadow (OFF): update/delete existing-probe
   * read leg only — id + hasCredentials presence boolean;
   * device writes are never dual-executed through this.
   */
  async findDevicePresence(
    tenantId: string,
    id: string,
  ): Promise<{ id: string; hasCredentials: boolean } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = (await tx.query(
          `SELECT d.id, (d."credentialsEncrypted" IS NOT NULL AND ` +
            `d."credentialsEncrypted" <> '') AS "hasCredentials" ` +
            `FROM "AttendanceDevice" d ` +
            `WHERE d.tenant_id = $1 AND d.id = $2 LIMIT 1`,
          [tenantId, id],
        )) as Row[];
        return rows.length === 0
          ? null
          : {
              id: rows[0].id as string,
              hasCredentials: rows[0].hasCredentials === true,
            };
      },
      READ_OPTIONS,
    );
  }

  /** Write-only credential insert; RETURNING is presence-only. */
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
  ): Promise<AttendanceDevicePresenceRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = (await tx.query(
          `INSERT INTO "AttendanceDevice" AS d ` +
            `(tenant_id, id, name, "deviceType", vendor, identifier, ` +
            `location, "connectionMethod", host, port, enabled, ` +
            `"syncStatus", "lastSyncAt", "lastSyncError", ` +
            `"credentialsEncrypted", "createdById", "createdAt", ` +
            `"updatedAt") VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, ` +
            `$10, $11, $12, NULL, NULL, $13, $14, ` +
            `(now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')) ` +
            `RETURNING ${DEVICE_PRESENCE_COLUMNS}`,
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
        )) as Row[];
        return mapRow(rows[0]);
      },
      WRITE_OPTIONS,
    );
  }

  /** Null = no such device (service throws NotFound). */
  async updateDevice(
    tenantId: string,
    id: string,
    fields: Record<string, unknown>,
  ): Promise<AttendanceDevicePresenceRow | null> {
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
        const rows = (await tx.query(
          `UPDATE "AttendanceDevice" d SET ${sets.join(', ')} ` +
            `WHERE d.tenant_id = $1 AND d.id = $2 ` +
            `RETURNING ${DEVICE_PRESENCE_COLUMNS}`,
          params,
        )) as Row[];
        return rows.length > 0 ? mapRow(rows[0]) : null;
      },
      WRITE_OPTIONS,
    );
  }

  /** Deleted row, presence-only; null = 404. */
  async deleteDevice(
    tenantId: string,
    id: string,
  ): Promise<AttendanceDevicePresenceRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = (await tx.query(
          `DELETE FROM "AttendanceDevice" d ` +
            `WHERE d.tenant_id = $1 AND d.id = $2 ` +
            `RETURNING ${DEVICE_PRESENCE_COLUMNS}`,
          [tenantId, id],
        )) as Row[];
        return rows.length > 0 ? mapRow(rows[0]) : null;
      },
      WRITE_OPTIONS,
    );
  }
}
