import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet33-B — ops-alerts SMTP secret read (proposed key
 * 'observability.secret', flag OFF, fail-to-Prisma; registry +
 * env companions coordinator-owned, NOT edited here). 1 site:
 * OpsAlertsService.settingsSmtpConfig SystemSetting findMany.
 *
 * SECRET STRICT: only the six allowlisted smtp_* keys are
 * selected (key/value), tenant-predicated + RLS; smtp_pass
 * goes to nodemailer transport construction in the service
 * exactly as today, never logged. SMTP send stays outside
 * any tx. Context rule (packet32-E pattern): SQL engages
 * only with an ALS tenant context — ops alerts usually fire
 * context-less (queue watcher / backup failure), and those
 * callers stay Prisma (pinned fallback-tenant scope, today's
 * behaviour preserved). Enabled-but-unwired throws.
 * SQL-first parameterized pure SQL, one shared pool.
 */
const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

export function selectObservabilitySecret(
  flags: ClosureFlagsService | undefined,
  repository: ObservabilityDrizzleRepository | undefined,
): { repository: ObservabilityDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled('observability.secret' as ClosureKey, tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "observability.secret" is enabled but DatabaseService ' +
        'is not wired into ObservabilityModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class ObservabilityDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  async smtpSettings(
    tenantId: string,
    keys: readonly string[],
  ): Promise<{ key: string; value: string }[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT key, value FROM "SystemSetting" ` +
            `WHERE tenant_id = $1 AND key = ANY($2::text[])`,
          [tenantId, [...keys]],
        );
        return rows as { key: string; value: string }[];
      },
      READ_OPTIONS,
    );
  }
}
