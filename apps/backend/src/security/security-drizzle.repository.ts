import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for security (packet16-E substitute
 * slice, dual-path flag-off, hr-schedule pattern). Pure
 * reads only: getAutoBlockStats — the four Prisma counts
 * (BlockedIp active / active+autoBlocked, BlockedPhone
 * active / active+autoBlocked) as four count subqueries
 * in ONE parameterized statement, so the stats are a
 * single snapshot instead of four separate reads. No
 * blocked ip/phone values are selected, only counts.
 *
 * Everything else in SecurityService stays on Prisma /
 * its existing delegates pinned: failed-login and
 * order-rate tracking (Redis + in-memory fallback, block
 * writes via BlockedEntriesService/BlockSettingsService —
 * other modules, already converted under their own
 * closures), getBlockInfo delegation, and the cleanup
 * interval's isRestoreWriteBlocked gate (a write-safety
 * check inside a background closure, not a pure read).
 * Auth-settings was censused as the other substitute and
 * excluded whole: findAll decrypts clientId/clientSecret,
 * so it is a secret-value read and never converts here.
 *
 * Parameterized pure SQL on tx.query (SQL-first, DEC-1):
 * $1 is the tenant id in every subquery (explicit
 * tenant_id = $1 defence in depth on top of withTenant
 * RLS). Counts pinned ::text -> Number (count(*) is
 * bigint on the wire). Failure contract: repository
 * errors surface to the service, whose existing catch
 * returns zeroed stats exactly as on the Prisma path;
 * flag selection / unwired-database errors are raised by
 * the service BEFORE that catch, so they never degrade
 * silently. Selection lives in SecurityService via
 * ClosureFlagsService ('security.reads'); this repository
 * is flag-agnostic.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

export interface AutoBlockStats {
  ipBlocks: { total: number; auto: number };
  phoneBlocks: { total: number; auto: number };
}

export class SecurityDrizzleRepository {
  constructor(
    private readonly database: Pick<DatabaseService, 'withTenant'>,
  ) {}

  async getAutoBlockStats(tenantId: string): Promise<AutoBlockStats> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ` +
            `(SELECT count(*)::text FROM "BlockedIp" ` +
            `WHERE tenant_id = $1 AND "isActive" = true) AS "ipActive", ` +
            `(SELECT count(*)::text FROM "BlockedIp" ` +
            `WHERE tenant_id = $1 AND "isActive" = true ` +
            `AND "autoBlocked" = true) AS "ipAuto", ` +
            `(SELECT count(*)::text FROM "BlockedPhone" ` +
            `WHERE tenant_id = $1 AND "isActive" = true) AS "phoneActive", ` +
            `(SELECT count(*)::text FROM "BlockedPhone" ` +
            `WHERE tenant_id = $1 AND "isActive" = true ` +
            `AND "autoBlocked" = true) AS "phoneAuto"`,
          [tenantId],
        );
        const row = rows[0] ?? {};
        return {
          ipBlocks: {
            total: Number(row.ipActive ?? 0),
            auto: Number(row.ipAuto ?? 0),
          },
          phoneBlocks: {
            total: Number(row.phoneActive ?? 0),
            auto: Number(row.phoneAuto ?? 0),
          },
        };
      },
      READ_OPTIONS,
    );
  }
}
