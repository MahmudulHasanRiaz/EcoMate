import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet56-C secret residue —
 * 'feed.create-config-presence' (flag OFF,
 * fail-to-Prisma): the createConfig duplicate-existence
 * probe pinned on Prisma in feed-drizzle.repository.ts
 * (createConfig + regenerateToken secureToken secret
 * write; regenerateToken gate converted packet54-C,
 * updateConfig activation gate converted packet55-C).
 * FeedService.createConfig opens (after the platform
 * feature assert) with findFirst({ where: { platform } })
 * with no select, so the full ProductFeedConfig row —
 * the stored secureToken feed secret included — loads
 * into the process only to answer "does a config for
 * this platform already exist?" (truthy -> the existing
 * BadRequestException; missing -> token generation +
 * the Prisma create leg). No caller consumes the stored
 * token value on this leg.
 *
 * SECRET RULE (stricter than Prisma): the stored
 * secureToken value is never selected. It appears only
 * inside the hasSecureToken presence boolean computed
 * in SQL (IS NOT NULL AND <> '' mirrors JS truthiness);
 * the projection is exactly id + platform + the boolean,
 * kept internal (API responses unchanged). Nothing logs;
 * no error names a value. Golden sentinel asserts the
 * seeded stored secret appears in no probe result or log;
 * unit spec asserts the SQL shape.
 *
 * Scope is exactly that duplicate probe: the platform
 * feature assert stays first and unchanged (a denied
 * platform never consults the selector), and token
 * generation + the Prisma create leg stay exactly as
 * separate as the Prisma statements were (the probe was
 * never in a tx with the create; a config created
 * between probe and create races identically on both
 * paths). PINNED remainder: the create leg itself
 * (secret write; tenantId 'default' create leg
 * untouched — golden-proven pre-existing defect: that
 * leg rejects with invalid uuid "default" against the
 * UUID tenant_id column on BOTH paths, creating
 * nothing; fixing it is a separate packet, not this
 * probe conversion), validateToken (pre-tenant secret lookup;
 * tenant derived from the row), and listConfigs /
 * previewFeed (secureToken returned to admin today,
 * feed.reads) stay as they are; no reveal path is
 * widened here.
 *
 * Parity: existing config -> same BadRequestException,
 * create leg never reached; missing / other-tenant
 * config -> same fall-through to token generation + the
 * Prisma create leg unchanged. Prisma's probe had no
 * orderBy; only existence is consumed, so which of any
 * duplicate rows LIMIT 1 returns is unobservable.
 * Context-less / flags-unwired stays Prisma (selector
 * null); enabled-but-unwired throws (after the feature
 * assert, on the probe leg only).
 *
 * SQL-first: parameterized pure SQL, explicit
 * tenant_id = $1 (defence in depth over withTenant RLS;
 * Prisma relies on RLS + the platform predicate), one
 * short read-only tx. Proposed registry entry packet56
 * + DRIZZLE_CLOSURE_FEED_CREATE_CONFIG_PRESENCE
 * (+_TENANTS) companions OFF on all four surfaces
 * (coordinator-owned, not edited here). Default OFF.
 */

// ClosureKey cast until coordinator registers the key
// (packet30-C pattern); cast goes away at integration.
export const FEED_CREATE_CONFIG_PRESENCE_CLOSURE =
  'feed.create-config-presence';

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

/** Presence boolean in SQL; the secret is never a column. */
const EXISTENCE_COLUMNS = [
  'c.id',
  'c.platform',
  `(c."secureToken" IS NOT NULL AND ` +
    `c."secureToken" <> '') AS "hasSecureToken"`,
].join(', ');

export interface FeedConfigPlatformExistenceRow {
  id: string;
  platform: string;
  hasSecureToken: boolean;
}

type Row = Record<string, unknown>;

export function selectFeedCreateConfigPresence(
  repository: FeedCreateConfigPresenceDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
): {
  repository: FeedCreateConfigPresenceDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  // Context-less legs stay Prisma (no tenant to scope withTenant to).
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(FEED_CREATE_CONFIG_PRESENCE_CLOSURE, tenantId))
    return null;
  if (!repository) {
    throw new Error(
      'Closure "feed.create-config-presence" is enabled but ' +
        'DatabaseService is not wired into FeedModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class FeedCreateConfigPresenceDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** createConfig duplicate probe, presence-only; null = no config. */
  async findConfigExistenceByPlatform(
    tenantId: string,
    platform: string,
  ): Promise<FeedConfigPlatformExistenceRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = (await tx.query(
          `SELECT ${EXISTENCE_COLUMNS} FROM "ProductFeedConfig" c ` +
            `WHERE c.tenant_id = $1 AND c.platform = $2 LIMIT 1`,
          [tenantId, platform],
        )) as Row[];
        if (rows.length === 0) return null;
        const row = rows[0];
        return {
          id: row.id as string,
          platform: row.platform as string,
          hasSecureToken: row.hasSecureToken === true,
        };
      },
      READ_OPTIONS,
    );
  }
}
