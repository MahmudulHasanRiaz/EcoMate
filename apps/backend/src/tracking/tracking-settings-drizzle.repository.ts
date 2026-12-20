import type { DatabaseService } from '../database/database.service';
import type { TenantTx } from '../database/database.types';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet42-B — 'tracking.settings-read' (flag OFF, fail-to-Prisma).
 *
 * Whole closure: the single SystemSetting read behind
 * TrackingSettingsService.get() — every GA4/Clarity/Google-Ads/
 * consent/success-policy config read funnels through it, so the
 * closure is never split and no caller tx is involved (standalone
 * read; callers never pass a tx client).
 *
 * Named packet42 candidates refused with evidence: stock
 * heal/FIFO + rtn finalize + import product-group legs run
 * inside caller $transaction spans (splitting would split the
 * tx); provisioning tenant-data is raw-unsafe Tier C;
 * common permissions-loader/profile-display/central-session
 * guard are auth-critical shared leaves threaded through many
 * already-converted closures; common ip-block middleware would
 * need Database/ClosureFlags wiring added to the root AppModule
 * and its cache is a pre-existing cross-tenant singleton.
 * This is the smaller safe whole closure instead.
 *
 * Context rule (auth-settings.secret pattern): engage only with
 * an ALS tenant context — today's Prisma findFirst predicates
 * key only and relies on RLS for tenant scoping. Context-less
 * callers stay Prisma, pinned. Enabled-but-unwired throws, and
 * selection happens BEFORE the service's try/catch so that
 * throw is never swallowed into the env fallback; a Drizzle
 * read error inside get() keeps today's Prisma semantics
 * (warn + env fallback).
 *
 * SQL-first: parameterized pure SQL on tx.query, explicit
 * tenant_id = $1 predicate + RLS, one shared pool via
 * withTenant. PK is (tenant_id, key), so LIMIT 1 is exact
 * findFirst parity. Value shaping (empty string = absent)
 * stays in the service, unchanged on both paths.
 *
 * Golden: src/tracking/__tests__/
 * packet42b-settings-read.golden.spec.ts.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const KEY = 'tracking.settings-read' as ClosureKey;

type Tx = Pick<TenantTx, 'query'>;

export function selectTrackingSettingsRead(
  flags: ClosureFlagsService | undefined,
  repository: TrackingSettingsDrizzleRepository | undefined,
): { repository: TrackingSettingsDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "tracking.settings-read" is enabled but DatabaseService ' +
        'is not wired into TrackingModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class TrackingSettingsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** SystemSetting value for (tenant, key), or null when absent. */
  async settingValue(
    tenantId: string,
    key: string,
  ): Promise<string | null> {
    return this.database.withTenant(
      tenantId,
      async (tx: Tx) => {
        const rows = await tx.query(
          `SELECT value FROM "SystemSetting" ` +
            `WHERE tenant_id = $1 AND key = $2 LIMIT 1`,
          [tenantId, key],
        );
        const row = rows[0] as { value: string } | undefined;
        return row ? row.value : null;
      },
      READ_OPTIONS,
    );
  }
}
