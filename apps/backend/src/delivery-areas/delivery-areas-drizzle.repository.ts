import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for delivery-areas (packet13e, dual-path flag-off,
 * tags pattern). One read site: the district_charges SystemSetting row
 * behind GET /delivery-areas/districts. The district/thana lists are
 * static data (data/bd-districts) — no DB. Customization cluster note:
 * src/customization has no Prisma/DB reads at all (pure validation/
 * pricing over caller-supplied JSON), so there is nothing to convert
 * there and no closure is invented for it.
 *
 * Parameterized pure SQL on tx.query (SQL-first, DEC-1): tenant_id = $1
 * explicit predicate + withTenant RLS GUC, read-only. SystemSetting is
 * tenant-scoped (composite PK tenant_id+key), NOT global — no invented
 * predicate, the real one. Full Prisma row shape returned
 * ({tenantId,key,value,updatedAt}) though the controller only reads
 * value, so equivalence is exact.
 *
 * Failure contract: errors surface to the controller, whose existing
 * catch-all returns {} charges — identical to the Prisma path's
 * failure behaviour. Selection lives in the controller via
 * ClosureFlagsService ('delivery-areas.reads'); this repository is
 * flag-agnostic. The charges cache key is not tenant-scoped (pre-
 * existing, both paths share it) — preserved verbatim, not fixed here.
 */

export interface SystemSettingRow {
  tenantId: string;
  key: string;
  value: string;
  updatedAt: Date;
}

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

export function mapSystemSettingRow(
  row: Record<string, unknown>,
): SystemSettingRow {
  return {
    tenantId: row.tenantId as string,
    key: row.key as string,
    value: row.value as string,
    updatedAt:
      row.updatedAt instanceof Date
        ? row.updatedAt
        : new Date(row.updatedAt as string),
  };
}

export class DeliveryAreasDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  async settingByKey(
    tenantId: string,
    key: string,
  ): Promise<SystemSettingRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT tenant_id AS "tenantId", key, value, ` +
            `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt" ` +
            `FROM "SystemSetting" WHERE tenant_id = $1 AND key = $2 LIMIT 1`,
          [tenantId, key],
        );
        return rows.length > 0 ? mapSystemSettingRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }
}
