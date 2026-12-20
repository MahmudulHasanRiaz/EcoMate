import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet53-C secret residue —
 * 'inbox.disconnect-presence' (flag OFF,
 * fail-to-Prisma): the disconnect existence read pinned
 * on Prisma in inbox-residue-drizzle.repository.ts.
 * InboxChannelsService.disconnect opens with a
 * findFirst({ where: { tenantId, id } }) with no select,
 * so the full InboxChannelConnection row —
 * accessTokenEnc + refreshTokenEnc ciphertext included —
 * loads into the process only to answer "does this
 * connection exist, on which channel, with which
 * external account?" (404 otherwise; WEBSITE delegates
 * to setWebsite). No caller consumes either token value;
 * the update leg only nulls them (write-only).
 *
 * SECRET RULE (stricter than Prisma): the stored token
 * values are never selected. They appear only inside
 * the hasAccessToken / hasRefreshToken presence
 * booleans computed in SQL (IS NOT NULL AND <> ''
 * mirrors JS truthiness); the projection is exactly
 * id + channel + externalAccountId + the two booleans,
 * kept internal (API responses unchanged). Nothing
 * logs; no error names a value. Golden sentinel asserts
 * the seeded secrets appear in no result or log and are
 * nulled by the unchanged Prisma update leg; unit spec
 * asserts the SQL shape.
 *
 * Scope is exactly that existence gate. The token-
 * nulling update, binding release, audit and event
 * publish stay on their existing Prisma/service legs,
 * exactly as separate as the Prisma statements were
 * (the gate was never in a tx with the update; a
 * connection deleted between gate and update races
 * identically on both paths). PINNED remainder:
 * listChannels (heal/backfill decrypt the token),
 * OAuth connect/reconnect, send/refresh/provider token
 * legs and linkConnectionEntity (inbox.residue-ops
 * whole-op, Prisma fallback) stay Prisma; no reveal
 * path exists and none is widened here.
 *
 * Parity: existing connection -> gate passes, disconnect
 * proceeds on its existing legs unchanged; missing /
 * other-tenant connection -> same NotFound surface;
 * WEBSITE row -> same setWebsite delegation.
 * Context-less / flags-unwired stays Prisma (selector
 * null); enabled-but-unwired throws.
 *
 * SQL-first: parameterized pure SQL, explicit
 * tenant_id = $1 (defence in depth over withTenant RLS;
 * Prisma relies on RLS + the tenantId predicate), one
 * short read-only tx. Registry entry packet53 +
 * DRIZZLE_CLOSURE_INBOX_DISCONNECT_PRESENCE (+_TENANTS)
 * companions OFF on all four surfaces (coordinator).
 * Default OFF.
 */

export const INBOX_DISCONNECT_PRESENCE_CLOSURE =
  'inbox.disconnect-presence';

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

/** Presence booleans in SQL; secrets are never columns. */
const EXISTENCE_COLUMNS = [
  'c.id',
  'c.channel',
  'c."externalAccountId"',
  `(c."accessTokenEnc" IS NOT NULL AND ` +
    `c."accessTokenEnc" <> '') AS "hasAccessToken"`,
  `(c."refreshTokenEnc" IS NOT NULL AND ` +
    `c."refreshTokenEnc" <> '') AS "hasRefreshToken"`,
].join(', ');

export interface InboxConnectionExistenceRow {
  id: string;
  channel: string;
  externalAccountId: string | null;
  hasAccessToken: boolean;
  hasRefreshToken: boolean;
}

type Row = Record<string, unknown>;

export function selectInboxDisconnectPresence(
  repository: InboxDisconnectPresenceDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
): {
  repository: InboxDisconnectPresenceDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  // Context-less legs stay Prisma (no tenant to scope withTenant to).
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(INBOX_DISCONNECT_PRESENCE_CLOSURE, tenantId))
    return null;
  if (!repository) {
    throw new Error(
      'Closure "inbox.disconnect-presence" is enabled but ' +
        'DatabaseService is not wired into InboxModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class InboxDisconnectPresenceDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** disconnect existence gate, presence-only; null = 404. */
  async findConnectionExistence(
    tenantId: string,
    id: string,
  ): Promise<InboxConnectionExistenceRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = (await tx.query(
          `SELECT ${EXISTENCE_COLUMNS} FROM "InboxChannelConnection" c ` +
            `WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
          [tenantId, id],
        )) as Row[];
        if (rows.length === 0) return null;
        const row = rows[0];
        return {
          id: row.id as string,
          channel: row.channel as string,
          externalAccountId:
            (row.externalAccountId as string | null) ?? null,
          hasAccessToken: row.hasAccessToken === true,
          hasRefreshToken: row.hasRefreshToken === true,
        };
      },
      READ_OPTIONS,
    );
  }
}
