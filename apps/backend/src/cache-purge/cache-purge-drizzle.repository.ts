import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';

/**
 * Drizzle write path for cache-purge (packet21-D, dual-path
 * flag-off, settings.writes pattern). ONE closure converted:
 * bumpVersion's SystemSetting `cache_version` read + upsert.
 * The stored value is a strictly increasing version string —
 * no money, no stock quantity, no secret (the key is the fixed
 * CACHE_VERSION_KEY, never a secret-bearing setting; the
 * repository refuses any other key), and no exactly-once
 * semantics: a repeated bump simply stores a newer version,
 * exactly as on Prisma. Every other purge layer (backend
 * cache, Cloudflare, storefront revalidation) stay where they
 * are; packet27-A converts the storefront_url / getCacheVersion
 * reads under new closure 'cache-purge.reads' (allowlisted keys
 * only). They were never atomic with the bump on Prisma, so no
 * closure splits across pools.
 *
 * Parameterized pure SQL on tx.query (SQL-first, DEC-1): $1 is
 * the tenant id in every statement (explicit tenant_id = $1
 * defence in depth on top of withTenant RLS). The pre-read
 * folds into the SAME read-write tx as the upsert, SELECT ...
 * FOR UPDATE — a deliberate strengthening vs Prisma's
 * untransacted findFirst-then-upsert (concurrent bumps
 * serialise instead of racing to the same next value). The
 * next-value formula is byte-identical to the Prisma path:
 * max(Date.now(), prev + 1) with prev parsed from the stored
 * value. Conflict target (tenant_id, key) is the PK —
 * tenant-scoped by construction. updatedAt bumped explicitly
 * (@updatedAt is client-side; no trigger yet).
 *
 * Failure contract: errors surface to bumpVersion's existing
 * catch, which reports the versionBump layer as failed with
 * the last-known stored value (never a 500) — identical to a
 * Prisma failure there. No silent Prisma fallback. Selection
 * lives in CachePurgeService via ClosureFlagsService
 * ('cache-purge.writes'); this repository is flag-agnostic.
 * The tenantId argument must come from the validated request
 * tenant context, never from request input.
 */

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

/**
 * Packet21-D write selection ('cache-purge.writes', flag OFF):
 * null = Prisma path (flags unwired, master off, closure off,
 * cohort mismatch, or no tenant context — cohort membership
 * unproven, fail-to-Prisma). Enabled with a tenant but no
 * DatabaseService wired throws: silently serving Prisma would
 * mask the misconfiguration (settings.writes precedent);
 * bumpVersion's catch reports it as a failed layer.
 */
export function selectCachePurgeWrites(
  flags: ClosureFlagsService | undefined,
  repository: CachePurgeDrizzleRepository | undefined,
  tenantId: string | undefined,
): { repository: CachePurgeDrizzleRepository; tenantId: string } | null {
  if (!flags || !tenantId) return null;
  if (!flags.isClosureEnabled('cache-purge.writes' as ClosureKey, tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "cache-purge.writes" is enabled but DatabaseService ' +
        'is not wired into CachePurgeModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

/** Packet27-A read selection ('cache-purge.reads', flag OFF). */
export function selectCachePurgeReads(
  flags: ClosureFlagsService | undefined,
  repository: CachePurgeDrizzleRepository | undefined,
  tenantId: string | undefined,
): { repository: CachePurgeDrizzleRepository; tenantId: string } | null {
  if (!flags || !tenantId) return null;
  if (!flags.isClosureEnabled('cache-purge.reads' as ClosureKey, tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "cache-purge.reads" is enabled but DatabaseService ' +
        'is not wired into CachePurgeModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

/** Non-secret SystemSetting keys this repository may read. */
const READABLE_KEYS = new Set(['cache_version', 'storefront_url']);

export class CachePurgeDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Read the stored cache version and upsert the next one in
   * one read-write tenant transaction. Mirrors the Prisma
   * findFirst + upsert in CachePurgeService.bumpVersion,
   * including the returned { previous, next } pair the
   * service's failure reporting depends on. `key` must be the
   * fixed cache-version key; anything else is refused before
   * any query so this repository can never write a
   * secret-bearing SystemSetting row.
   */
  async bumpCacheVersion(
    tenantId: string,
    key: string,
  ): Promise<{ previous: string | null; next: string }> {
    if (key !== 'cache_version') {
      throw new Error(
        `cache-purge.writes bumpCacheVersion: refusing ` +
          `SystemSetting key "${key}" (only cache_version)`,
      );
    }
    let previous: string | null = null;
    try {
      return await this.database.withTenant(
        tenantId,
        async (tx) => {
          const current = await tx.query(
            `SELECT ss.value AS value FROM "SystemSetting" AS ss ` +
              `WHERE ss.tenant_id = $1 AND ss.key = $2 FOR UPDATE`,
            [tenantId, key],
          );
          previous = current.length > 0 ? (current[0].value as string) : null;
          const prev = Number.parseInt(previous ?? '', 10);
          const next = String(
            Math.max(Date.now(), Number.isFinite(prev) ? prev + 1 : 0),
          );
          const rows = await tx.query(
            `INSERT INTO "SystemSetting" AS ss ` +
              `(tenant_id, key, value, "updatedAt") ` +
              `VALUES ($1, $2, $3, ${NOW_UTC}) ` +
              `ON CONFLICT (tenant_id, key) DO UPDATE SET ` +
              `value = EXCLUDED.value, "updatedAt" = ${NOW_UTC} ` +
              `WHERE ss.tenant_id = $1 ` +
              `RETURNING ss.value AS value`,
            [tenantId, key, next],
          );
          if (rows.length === 0 || rows[0].value !== next) {
            throw new Error(
              'cache-purge.writes bumpCacheVersion: upsert did not ' +
                'store the next cache version; refusing to report ' +
                'an un-stored version',
            );
          }
          return { previous, next };
        },
        WRITE_OPTIONS,
      );
    } catch (error) {
      // Preserve bumpVersion's failure contract: the caller
      // reports the last-known STORED value, never the
      // un-stored next value (Prisma path parity, where the
      // findFirst result survives an upsert failure).
      if (error instanceof Error && previous !== null) {
        (error as Error & { previous?: string }).previous = previous;
      }
      throw error;
    }
  }

  /**
   * Packet27-A ('cache-purge.reads'): one SystemSetting value
   * read, tenant-predicated, allowlisted non-secret keys only.
   * Mirrors prisma.systemSetting.findFirst({ where: { key } })
   * value-or-null shape used by getCacheVersion /
   * resolveStorefrontUrl.
   */
  async getSettingValue(
    tenantId: string,
    key: string,
  ): Promise<string | null> {
    if (!READABLE_KEYS.has(key)) {
      throw new Error(
        `cache-purge.reads getSettingValue: refusing ` +
          `SystemSetting key "${key}" (allowlist only)`,
      );
    }
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query<{ value: string }>(
          `SELECT ss.value AS value FROM "SystemSetting" AS ss ` +
            `WHERE ss.tenant_id = $1 AND ss.key = $2 LIMIT 1`,
          [tenantId, key],
        );
        return rows[0]?.value ?? null;
      },
      READ_OPTIONS,
    );
  }
}
