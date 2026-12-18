import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet54-C secret residue —
 * 'feed.regenerate-token-presence' (flag OFF,
 * fail-to-Prisma): the regenerateToken existence read
 * pinned on Prisma in feed-drizzle.repository.ts
 * (createConfig + regenerateToken secureToken secret
 * write). FeedService.regenerateToken opens with a
 * findFirst({ where: { id } }) with no select, so the
 * full ProductFeedConfig row — the stored secureToken
 * feed secret included — loads into the process only
 * to answer "does this config exist, on which
 * platform?" (assertFeedFeature when present; a
 * missing row falls through to the update leg, whose
 * Prisma P2025 is the existing surface). No caller
 * consumes the stored token value; the update leg
 * only overwrites it with a freshly generated token
 * (write-only; the returned row carries the NEW
 * token, exactly as today).
 *
 * SECRET RULE (stricter than Prisma): the stored
 * secureToken value is never selected. It appears
 * only inside the hasSecureToken presence boolean
 * computed in SQL (IS NOT NULL AND <> '' mirrors JS
 * truthiness); the projection is exactly id +
 * platform + the boolean, kept internal (API
 * responses unchanged). Nothing logs; no error names
 * a value. Golden sentinel asserts the seeded stored
 * secret appears in no result or log and is replaced
 * by the unchanged Prisma update leg; unit spec
 * asserts the SQL shape.
 *
 * Scope is exactly that existence gate. The token
 * generation + Prisma update stay on their existing
 * legs, exactly as separate as the Prisma statements
 * were (the gate was never in a tx with the update;
 * a config deleted between gate and update races
 * identically on both paths). PINNED remainder:
 * createConfig (existence probe + secret create),
 * validateToken (pre-tenant secret lookup; tenant
 * derived from the row), updateConfig activation
 * pre-read (feed.writes whole-op) and listConfigs /
 * previewFeed (secureToken returned to admin today,
 * feed.reads) stay as they are; no reveal path is
 * widened here.
 *
 * Parity: existing config -> same assertFeedFeature
 * platform gate, regenerate proceeds on its existing
 * legs unchanged; missing / other-tenant config ->
 * no feature assert, same fall-through to the Prisma
 * update (P2025 surface unchanged). Context-less /
 * flags-unwired stays Prisma (selector null);
 * enabled-but-unwired throws.
 *
 * SQL-first: parameterized pure SQL, explicit
 * tenant_id = $1 (defence in depth over withTenant
 * RLS; Prisma relies on RLS + the id predicate), one
 * short read-only tx. Registry entry packet54 +
 * DRIZZLE_CLOSURE_FEED_REGENERATE_TOKEN_PRESENCE
 * (+_TENANTS) companions OFF on all four surfaces.
 * Default OFF.
 */

export const FEED_REGENERATE_TOKEN_PRESENCE_CLOSURE =
  'feed.regenerate-token-presence';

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

export function selectFeedRegenerateTokenPresence(
  repository: FeedRegenerateTokenPresenceDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
): {
  repository: FeedRegenerateTokenPresenceDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  // Context-less legs stay Prisma (no tenant to scope withTenant to).
  if (!tenantId) return null;
  if (
    !flags.isClosureEnabled(FEED_REGENERATE_TOKEN_PRESENCE_CLOSURE, tenantId)
  )
    return null;
  if (!repository) {
    throw new Error(
      'Closure "feed.regenerate-token-presence" is enabled but ' +
        'DatabaseService is not wired into FeedModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class FeedRegenerateTokenPresenceDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** regenerateToken existence gate, presence-only; null = fall through. */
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
