import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet52-C secret residue —
 * 'attendance-devices.device-existence-presence' (flag
 * OFF, fail-to-Prisma): the requireDevice existence reads
 * pinned in packet51-C's header. listMappings /
 * createMapping / listEvents on the Prisma path and
 * ingestEvents (Prisma whole-op, PLAN-v3 §3.6) each open
 * with a findFirst({ where: { id } }) with no select, so
 * the full AttendanceDevice row — credentialsEncrypted
 * ciphertext included — loads into the process only to
 * answer "does this device exist?" (404 otherwise). No
 * caller consumes any other field of that read.
 *
 * SECRET RULE (stricter than Prisma): the stored
 * credential value is never selected. It appears only
 * inside the hasCredentials presence boolean computed in
 * SQL (IS NOT NULL AND <> '' mirrors JS truthiness);
 * the projection is exactly id + hasCredentials, kept
 * internal (API responses unchanged). Nothing logs; no
 * error names a value. Golden sentinel asserts the
 * seeded secret appears in no result or log and is
 * untouched in the DB; unit spec asserts the SQL shape.
 *
 * Scope is exactly that existence gate. Precedence:
 * 'attendance-devices.crud' already checks existence by
 * id only inside its whole-op tx for listMappings /
 * createMapping / listEvents, so crud keeps precedence
 * there and this closure fills only the Prisma-path gap
 * (no second gate, no split tx). ingestEvents has no
 * crud leg: gate tx -> Prisma ingest legs, exactly as
 * separate as the Prisma statements were (the gate was
 * never in a tx with the ingest writes; a device
 * deleted between gate and writes races identically on
 * both paths). PINNED remainder: create/update/delete
 * are packet50-C, testConnection/syncDevice packet51-C,
 * listDevices already safe-selects on both paths;
 * credential rotation/reveal do not exist today and are
 * not widened here.
 *
 * Parity: existing device -> gate passes, operation
 * proceeds on its existing path unchanged; missing /
 * other-tenant device -> same NotFound surface.
 * Context-less / flags-unwired stays Prisma (selector
 * null); enabled-but-unwired throws (ingest gate; the
 * crud-precedence legs never evaluate this selector).
 *
 * SQL-first: parameterized pure SQL, explicit
 * tenant_id = $1 (defence in depth over withTenant RLS;
 * Prisma relies on RLS alone), one short read-only tx.
 * Registry entry packet52 +
 * DRIZZLE_CLOSURE_ATTENDANCE_DEVICES_DEVICE_EXISTENCE_PRESENCE
 * (+_TENANTS) companions OFF on all four surfaces.
 * Default OFF.
 */

export const ATTENDANCE_DEVICES_DEVICE_EXISTENCE_PRESENCE_CLOSURE =
  'attendance-devices.device-existence-presence';

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

/** Presence boolean in SQL; the secret is never a column. */
const EXISTENCE_COLUMNS = [
  'd.id',
  `(d."credentialsEncrypted" IS NOT NULL AND ` +
    `d."credentialsEncrypted" <> '') AS "hasCredentials"`,
].join(', ');

export interface AttendanceDeviceExistenceRow {
  id: string;
  hasCredentials: boolean;
}

type Row = Record<string, unknown>;

export function selectAttendanceDeviceExistencePresence(
  repository: AttendanceDeviceExistencePresenceDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
): {
  repository: AttendanceDeviceExistencePresenceDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  // Context-less legs stay Prisma (no tenant to scope withTenant to).
  if (!tenantId) return null;
  if (
    !flags.isClosureEnabled(
      ATTENDANCE_DEVICES_DEVICE_EXISTENCE_PRESENCE_CLOSURE,
      tenantId,
    )
  )
    return null;
  if (!repository) {
    throw new Error(
      'Closure "attendance-devices.device-existence-presence" is ' +
        'enabled but DatabaseService is not wired into ' +
        'AttendanceDevicesModule; refusing to silently fall ' +
        'back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class AttendanceDeviceExistencePresenceDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** requireDevice existence gate, presence-only; null = 404. */
  async findDeviceExistence(
    tenantId: string,
    id: string,
  ): Promise<AttendanceDeviceExistenceRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = (await tx.query(
          `SELECT ${EXISTENCE_COLUMNS} FROM "AttendanceDevice" d ` +
            `WHERE d.tenant_id = $1 AND d.id = $2 LIMIT 1`,
          [tenantId, id],
        )) as Row[];
        if (rows.length === 0) return null;
        const row = rows[0];
        return {
          id: row.id as string,
          hasCredentials: row.hasCredentials === true,
        };
      },
      READ_OPTIONS,
    );
  }
}
