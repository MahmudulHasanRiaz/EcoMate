import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet33-B — courier Hoorin API-key secret read (proposed
 * key 'courier.secret', flag OFF, fail-to-Prisma; registry +
 * env companions coordinator-owned, NOT edited here). 1 site:
 * CourierService.getApiKey SystemSetting findFirst.
 *
 * SECRET STRICT: only the exact 'courier_hoorin_api_key' row's
 * value is selected, tenant-predicated + RLS, returned to the
 * service for the outbound Hoorin call / cache (CacheService
 * tenant-namespaces keys internally)
 * exactly as today; never logged here or in the service.
 * External fetch stays outside any tx. Context rule
 * (packet32-E pattern): SQL engages only with an ALS tenant
 * context; context-less callers stay Prisma (pinned
 * default-tenant scope). Enabled-but-unwired throws.
 * SQL-first parameterized pure SQL, one shared pool.
 */
const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

export function selectCourierSecret(
  flags: ClosureFlagsService | undefined,
  repository: CourierDrizzleRepository | undefined,
): { repository: CourierDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled('courier.secret' as ClosureKey, tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "courier.secret" is enabled but DatabaseService is not ' +
        'wired into CourierModule; refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class CourierDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  async hoorinApiKey(tenantId: string): Promise<string | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT value FROM "SystemSetting" ` +
            `WHERE tenant_id = $1 AND key = $2 LIMIT 1`,
          [tenantId, 'courier_hoorin_api_key'],
        );
        return rows[0] ? (rows[0].value as string) : null;
      },
      READ_OPTIONS,
    );
  }
}
