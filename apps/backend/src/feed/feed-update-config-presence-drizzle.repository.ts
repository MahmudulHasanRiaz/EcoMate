import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet55-C secret residue —
 * 'feed.update-config-presence' (flag OFF,
 * fail-to-Prisma): the updateConfig activation pre-read
 * pinned on Prisma in feed-drizzle.repository.ts
 * (createConfig + regenerateToken secureToken secret
 * write; regenerateToken gate converted packet54-C).
 * When feed.writes is OFF and dto.isActive === true,
 * FeedService.updateConfig opens with a
 * findFirst({ where: { id } }) with no select, so the
 * full ProductFeedConfig row — the stored secureToken
 * feed secret included — loads into the process only
 * to answer "does this config exist, on which
 * platform?" (assertFeedFeature when present; a
 * missing row falls through to the update leg, whose
 * Prisma P2025 is the existing surface). No caller
 * consumes the stored token value on this leg.
 *
 * SECRET RULE (stricter than Prisma): the stored
 * secureToken value is never selected. It appears
 * only inside the hasSecureToken presence boolean
 * computed in SQL (IS NOT NULL AND <> '' mirrors JS
 * truthiness); the projection is exactly id +
 * platform + the boolean, kept internal (API
 * responses unchanged). Nothing logs; no error names
 * a value. Golden sentinel asserts the seeded stored
 * secret appears in no gate result or log; unit spec
 * asserts the SQL shape.
 *
 * Scope is exactly that activation gate, and only on
 * the Prisma-update path: feed.writes keeps
 * precedence (its whole-op already selects platform
 * only inside its write tx), and non-activation
 * updates have no pre-read, so the selector is not
 * even consulted there. The Prisma update leg stays
 * exactly as separate as the Prisma statements were
 * (the gate was never in a tx with the update; a
 * config deleted between gate and update races
 * identically on both paths). PINNED remainder:
 * createConfig (existence probe + secret create;
 * tenantId 'default' create leg untouched),
 * validateToken (pre-tenant secret lookup; tenant
 * derived from the row), the Prisma update leg's
 * full-row return and listConfigs / previewFeed
 * (secureToken returned to admin today, feed.reads)
 * stay as they are; no reveal path is widened here.
 *
 * Parity: existing config -> same assertFeedFeature
 * platform gate, update proceeds on its existing leg
 * unchanged; missing / other-tenant config -> no
 * feature assert, same fall-through to the Prisma
 * update (P2025 surface unchanged). Context-less /
 * flags-unwired stays Prisma (selector null);
 * enabled-but-unwired throws (activation leg only).
 *
 * SQL-first: parameterized pure SQL, explicit
 * tenant_id = $1 (defence in depth over withTenant
 * RLS; Prisma relies on RLS + the id predicate), one
 * short read-only tx. Proposed registry entry
 * packet55 + DRIZZLE_CLOSURE_FEED_UPDATE_CONFIG_
 * PRESENCE (+_TENANTS) companions OFF on all four
 * surfaces (coordinator-owned, not edited here).
 * Default OFF.
 */

// ClosureKey cast until coordinator registers the key
// (packet30-C pattern); cast goes away at integration.
export const FEED_UPDATE_CONFIG_PRESENCE_CLOSURE =
  'feed.update-config-presence';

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

export interface FeedConfigExistenceRow {
  id: string;
  platform: string;
  hasSecureToken: boolean;
}

type Row = Record<string, unknown>;

export function selectFeedUpdateConfigPresence(
  repository: FeedUpdateConfigPresenceDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
): {
  repository: FeedUpdateConfigPresenceDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  // Context-less legs stay Prisma (no tenant to scope withTenant to).
  if (!tenantId) return null;
  if (
    !flags.isClosureEnabled(FEED_UPDATE_CONFIG_PRESENCE_CLOSURE, tenantId)
  )
    return null;
  if (!repository) {
    throw new Error(
      'Closure "feed.update-config-presence" is enabled but ' +
        'DatabaseService is not wired into FeedModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class FeedUpdateConfigPresenceDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** updateConfig activation gate, presence-only; null = fall through. */
  async findConfigExistence(
    tenantId: string,
    id: string,
  ): Promise<FeedConfigExistenceRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = (await tx.query(
          `SELECT ${EXISTENCE_COLUMNS} FROM "ProductFeedConfig" c ` +
            `WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
          [tenantId, id],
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
