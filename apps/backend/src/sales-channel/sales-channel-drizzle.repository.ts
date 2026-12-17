import type { DatabaseService } from '../database/database.service';
import type { SourceCapability } from './sales-channel.constants';

/**
 * Drizzle read path for sales-channel (packet6, dual-path flag-off,
 * tags pattern). Covers ONLY the pure reads: SourcePlatformsService
 * listAll / listByCapability / slugSet / capabilitiesFor and the
 * SystemSetting lookup inside SalesChannelService
 * resolveWebsiteEntity.
 *
 * Writes stay on Prisma: ensureDefaults() (createMany skipDuplicates)
 * still runs on Prisma before listAll/listByCapability exactly as
 * before, whichever path serves the read — the seed write is never
 * split across pools and never skipped because the read flipped.
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle query
 * builder: Boss's SQL-first principle (DECISIONS.md, PLAN-v3 §1.5) —
 * $1-placeholder SQL is the shared truth a future Rust/SQLx service
 * reuses verbatim, and it gives exact control over the shape traps
 * here (see the two tables below). There is no
 * database/schema/source-platform.ts or system-setting.ts yet, so the
 * row types are declared here; they must be checked against those
 * schema files when the integration packet adds them (golden proof,
 * DEC-22).
 *
 * TWO TABLES, TWO SCOPES — verified against prisma/schema.prisma and
 * the baseline/RLS migrations, not assumed:
 *
 * 1. "SourcePlatform" is a GLOBAL registry table. The model has no
 *    tenantId (slug TEXT is the primary key) and no migration enables
 *    RLS on it. There is therefore NO tenant_id predicate to add —
 *    inventing one would be a wrong-column error, and the Prisma path
 *    reads the same global rows for every tenant. The read still runs
 *    inside withTenant (read-only): it is the only context that fits
 *    a routine tenant-request read — withPlatform is operator
 *    cross-tenant work behind a mandatory audit sink (fail-closed
 *    without one) and withSystemLookup purposes are allowlisted for
 *    pre-tenant resolution only, neither of which a registry dropdown
 *    read is. The tx-local app.tenant_id GUC is inert for this table
 *    (no policy reads it) and the rows returned are identical for
 *    every tenant, exactly as on Prisma. Consequence, same as tags:
 *    with the closure enabled, a caller with no tenant context fails
 *    at requireTenantId() before any query, where Prisma would have
 *    served the global rows — every current caller (controller,
 *    SalesChannelService.resolve during order creation) runs inside
 *    a tenant request.
 *
 * 2. "SystemSetting" IS tenant-scoped: tenant_id UUID + key is the
 *    composite primary key, RLS FORCE + tenant_isolation policy
 *    (migration 0002). The storefront_url read therefore carries the
 *    explicit tenant_id = $1 predicate on top of withTenant's GUC
 *    (defence-in-depth; Prisma relies on RLS alone, the predicate
 *    only narrows to the same row).
 *
 * capabilities is String[] (TEXT[] in the baseline DDL, nullable at
 * the column level): node-pg returns a JS string[] verbatim, order
 * preserved, same as Prisma. A NULL column maps to [] — Prisma's
 * non-null scalar list cannot surface null, and [] is the
 * fail-closed reading (no capabilities) an operator emptying the
 * array also produces. Any other wire type throws rather than
 * coercing channel-gating data. This NULL assumption is part of the
 * DEC-22 golden proof owed before the flag turns on.
 *
 * Failure contract: errors surface to the caller. There is no silent
 * fallback to Prisma on a Drizzle error — flipping the
 * 'sales-channel.reads' closure flag off is the rollback. Selection
 * lives in the two services via ClosureFlagsService; this repository
 * is flag-agnostic. The tenantId argument must come from
 * requireTenantId() (validated request context), never request input.
 */

/**
 * View shape returned to callers — identical to the Prisma path's
 * SourcePlatformView map, key order included:
 * { slug, displayName, enabled, capabilities }.
 */
export interface SourcePlatformViewRow {
  slug: string;
  displayName: string;
  enabled: boolean;
  capabilities: string[];
}

/**
 * capabilities TEXT[] verbatim (see header): copy the array so
 * callers cannot mutate the driver row; NULL -> []; refuse anything
 * else (e.g. a future driver returning the raw '{a,b}' literal).
 */
export function toCapabilities(value: unknown): string[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new Error(
      `Expected capabilities wire value as string[], got ${typeof value}; ` +
        'refusing to coerce channel-gating data',
    );
  }
  return [...(value as string[])];
}

/** Map one raw tx.query row to the exact SourcePlatformView shape. */
export function mapSourcePlatformView(
  row: Record<string, unknown>,
): SourcePlatformViewRow {
  return {
    slug: row.slug as string,
    displayName: row.displayName as string,
    enabled: row.enabled as boolean,
    capabilities: toCapabilities(row.capabilities),
  };
}

const VIEW_COLUMNS = 'slug, "displayName", enabled, capabilities';

/**
 * Display order identical to Prisma: sortOrder asc, displayName asc.
 * One deliberate deviation: `slug ASC` tiebreaker (skill: every list
 * ordering gets a unique tiebreaker) — slug is the primary key, so
 * it can only order rows Prisma's order leaves unspecified.
 */
const VIEW_ORDER = 'ORDER BY "sortOrder" ASC, "displayName" ASC, slug ASC';

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

export class SalesChannelDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * All enabled platforms in display order. Global table: no
   * tenant_id predicate (see header); tenantId only opens the
   * read-only tenant transaction. ensureDefaults() has already run
   * on Prisma in the service before this read.
   */
  async listAll(tenantId: string): Promise<SourcePlatformViewRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${VIEW_COLUMNS} FROM "SourcePlatform" ` +
            `WHERE enabled = $1 ${VIEW_ORDER}`,
          [true],
        );
        return rows.map(mapSourcePlatformView);
      },
      READ_OPTIONS,
    );
  }

  /**
   * Platforms carrying a capability — Prisma `capabilities: { has }`
   * as array containment, which the GIN index on capabilities
   * answers. A NULL capabilities column makes @> NULL, so the row is
   * excluded, same as Prisma's has. Global table: no tenant_id
   * predicate (see header).
   */
  async listByCapability(
    tenantId: string,
    capability: SourceCapability,
  ): Promise<SourcePlatformViewRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${VIEW_COLUMNS} FROM "SourcePlatform" ` +
            `WHERE enabled = $1 AND capabilities @> ARRAY[$2]::text[] ` +
            VIEW_ORDER,
          [true, capability],
        );
        return rows.map(mapSourcePlatformView);
      },
      READ_OPTIONS,
    );
  }

  /**
   * Every enabled slug. Mirrors the Prisma path verbatim: select
   * slug + enabled for the whole (registry-sized) table, filter
   * enabled in code, no ordering — a Set has none. No
   * ensureDefaults on either path. Global table: no tenant_id
   * predicate (see header).
   */
  async slugSet(tenantId: string): Promise<Set<string>> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT slug, enabled FROM "SourcePlatform"`,
          [],
        );
        return new Set(
          rows.filter((r) => r.enabled).map((r) => r.slug as string),
        );
      },
      READ_OPTIONS,
    );
  }

  /**
   * Capabilities for one slug, or null when the platform is unknown
   * OR disabled — the two stay indistinguishable, exactly as the
   * Prisma select { capabilities, enabled } + enabled check. No
   * ensureDefaults on either path. Global table: no tenant_id
   * predicate (see header).
   */
  async capabilitiesFor(
    tenantId: string,
    slug: string,
  ): Promise<string[] | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT capabilities, enabled FROM "SourcePlatform" ` +
            `WHERE slug = $1 LIMIT 1`,
          [slug],
        );
        if (rows.length === 0 || !rows[0].enabled) return null;
        return toCapabilities(rows[0].capabilities);
      },
      READ_OPTIONS,
    );
  }

  /**
   * The tenant's storefront_url SystemSetting value, or null when
   * the tenant has no such row (the service then applies the same
   * env fallback as the Prisma path). Tenant-scoped table:
   * tenant_id = $1 explicit predicate + withTenant GUC/RLS (see
   * header). (tenant_id, key) is the primary key, so LIMIT 1 can
   * only ever match the one row Prisma's findFirst returns.
   */
  async findStorefrontUrl(tenantId: string): Promise<string | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT value FROM "SystemSetting" ` +
            `WHERE tenant_id = $1 AND key = $2 LIMIT 1`,
          [tenantId, 'storefront_url'],
        );
        return rows.length > 0 ? (rows[0].value as string) : null;
      },
      READ_OPTIONS,
    );
  }
}
