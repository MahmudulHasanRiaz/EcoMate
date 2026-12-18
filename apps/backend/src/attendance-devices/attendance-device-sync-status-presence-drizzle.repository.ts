import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet51-C secret residue —
 * 'attendance-devices.sync-status-presence' (flag OFF,
 * fail-to-Prisma): the testConnection / syncDevice whole
 * operations in AttendanceDevicesService, pinned in
 * packet50-C's header ("findDevice still selects the
 * ciphertext under crud — a separate leg"). Neither
 * operation ever uses the device credential — the TCP
 * probe needs only host/port, the responses only
 * syncStatus/lastSyncAt/error — yet every leg loads the
 * ciphertext into the process today: the Prisma
 * requireDevice findFirst and each Prisma status update
 * return the full row, and the 'attendance-devices.crud'
 * findDevice projection lists credentialsEncrypted (its
 * updateSyncState RETURNING-less update is the one clean
 * leg). This closure takes precedence over crud for
 * testConnection/syncDevice when on.
 *
 * SECRET RULE (stricter than Prisma): the stored
 * credential value is never selected, on the read or in
 * any RETURNING. It appears only inside the
 * hasCredentials presence boolean computed in SQL
 * (IS NOT NULL AND <> '' mirrors JS truthiness), in the
 * minimal projection the two operations actually consume
 * (id/host/port/lastSyncAt on read; id/syncStatus/
 * lastSyncAt/lastSyncError on write). The API responses
 * are unchanged — hasCredentials stays internal. Nothing
 * logs; no error names a value. Golden sentinel asserts
 * the seeded secret appears in no result or log and is
 * untouched in the DB; unit spec asserts the SQL shape.
 *
 * The TCP probe stays in the service, outside any
 * transaction, shared by both paths and never
 * dual-executed: read tx -> probe -> write tx(s), exactly
 * as separate as the Prisma statements were. syncDevice
 * keeps its SYNCING write before the probe.
 *
 * Scope is exactly testConnection/syncDevice. PINNED
 * remainder: requireDevice existence reads for
 * listMappings/createMapping/listEvents on the Prisma
 * path (crud listMappings/listEvents already check
 * existence by id only; createMapping's crud tx likewise)
 * and ingestEvents' requireDevice (ingest stays Prisma
 * whole-op, PLAN-v3 §3.6) still load the full row incl.
 * ciphertext; list/create/update/delete are packet50-C /
 * crud territory. Credential rotation/reveal do not exist
 * today and are not widened here.
 *
 * Parity / pinned divergences (flag-ON only):
 * - A device deleted between the read and a status write
 *   reads NotFound here (0 RETURNING rows); Prisma throws
 *   P2025 there and crud silently no-ops and still
 *   reports CONNECTED/FAILED — never claim a sync result
 *   for a gone device.
 * - updatedAt bumps on every status write, as Prisma's
 *   @updatedAt and crud both did.
 * Context-less / flags-unwired stays Prisma (selector
 * null); enabled-but-unwired throws.
 *
 * SQL-first: parameterized pure SQL, explicit
 * tenant_id = $1 (defence in depth over withTenant RLS;
 * Prisma relies on RLS alone), one short tx per leg.
 * Registry entry is coordinator-owned at integration;
 * DRIZZLE_CLOSURE_ATTENDANCE_DEVICES_SYNC_STATUS_PRESENCE
 * (+_TENANTS) companions OFF on all four surfaces.
 * Default OFF.
 */

export const ATTENDANCE_DEVICES_SYNC_STATUS_PRESENCE_CLOSURE =
  'attendance-devices.sync-status-presence';

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

/** Presence boolean in SQL; the secret is never a column. */
const HAS_CREDENTIALS =
  `(d."credentialsEncrypted" IS NOT NULL AND ` +
  `d."credentialsEncrypted" <> '') AS "hasCredentials"`;

const READ_COLUMNS = [
  'd.id',
  'd.host',
  'd.port',
  `(d."lastSyncAt" AT TIME ZONE 'UTC') AS "lastSyncAt"`,
  HAS_CREDENTIALS,
].join(', ');

const WRITE_COLUMNS = [
  'd.id',
  'd."syncStatus"',
  `(d."lastSyncAt" AT TIME ZONE 'UTC') AS "lastSyncAt"`,
  'd."lastSyncError"',
  HAS_CREDENTIALS,
].join(', ');

export interface AttendanceDeviceSyncReadRow {
  id: string;
  host: string | null;
  port: number | null;
  lastSyncAt: Date | null;
  hasCredentials: boolean;
}

export interface AttendanceDeviceSyncWriteRow {
  id: string;
  syncStatus: string;
  lastSyncAt: Date | null;
  lastSyncError: string | null;
  hasCredentials: boolean;
}

type Row = Record<string, unknown>;

function toDateOrNull(value: unknown): Date | null {
  if (value == null) return null;
  return value instanceof Date ? value : new Date(value as string);
}

export function selectAttendanceDeviceSyncStatusPresence(
  repository: AttendanceDeviceSyncStatusPresenceDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
): {
  repository: AttendanceDeviceSyncStatusPresenceDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  // Context-less legs stay Prisma (no tenant to scope withTenant to).
  if (!tenantId) return null;
  if (
    !flags.isClosureEnabled(
      ATTENDANCE_DEVICES_SYNC_STATUS_PRESENCE_CLOSURE,
      tenantId,
    )
  )
    return null;
  if (!repository) {
    throw new Error(
      'Closure "attendance-devices.sync-status-presence" is ' +
        'enabled but DatabaseService is not wired into ' +
        'AttendanceDevicesModule; refusing to silently fall ' +
        'back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class AttendanceDeviceSyncStatusPresenceDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** requireDevice leg, presence-only; null = no such device. */
  async findDeviceForSync(
    tenantId: string,
    id: string,
  ): Promise<AttendanceDeviceSyncReadRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = (await tx.query(
          `SELECT ${READ_COLUMNS} FROM "AttendanceDevice" d ` +
            `WHERE d.tenant_id = $1 AND d.id = $2 LIMIT 1`,
          [tenantId, id],
        )) as Row[];
        if (rows.length === 0) return null;
        const row = rows[0];
        return {
          id: row.id as string,
          host: (row.host as string | null) ?? null,
          port: (row.port as number | null) ?? null,
          lastSyncAt: toDateOrNull(row.lastSyncAt),
          hasCredentials: row.hasCredentials === true,
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * Status write, presence-only RETURNING. Only the keys
   * present in `fields` are written (lastSyncError may be
   * explicit null); updatedAt always bumps. Null = device
   * gone (service throws NotFound).
   */
  async updateSyncState(
    tenantId: string,
    id: string,
    fields: {
      syncStatus: string;
      lastSyncError?: string | null;
      lastSyncAt?: Date;
    },
  ): Promise<AttendanceDeviceSyncWriteRow | null> {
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
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = (await tx.query(
          `UPDATE "AttendanceDevice" d SET ${sets.join(', ')} ` +
            `WHERE d.tenant_id = $1 AND d.id = $2 ` +
            `RETURNING ${WRITE_COLUMNS}`,
          params,
        )) as Row[];
        if (rows.length === 0) return null;
        const row = rows[0];
        return {
          id: row.id as string,
          syncStatus: row.syncStatus as string,
          lastSyncAt: toDateOrNull(row.lastSyncAt),
          lastSyncError: (row.lastSyncError as string | null) ?? null,
          hasCredentials: row.hasCredentials === true,
        };
      },
      WRITE_OPTIONS,
    );
  }
}
