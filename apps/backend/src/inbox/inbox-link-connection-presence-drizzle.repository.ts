import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet60-C secret residue —
 * 'inbox.link-connection-presence' (flag OFF,
 * fail-to-Prisma): the linkConnectionEntity existence
 * probe on the Prisma fallback path (the
 * 'inbox.residue-ops' whole-op keeps precedence when
 * enabled). Today that probe is
 * findFirst({ where: { tenantId, id } }) with no select,
 * so the full InboxChannelConnection row —
 * accessTokenEnc + refreshTokenEnc ciphertext included —
 * loads into the process only to answer "does this
 * connection exist, on which channel, in which status,
 * with which (non-secret) metadata?" (404 otherwise;
 * channel/status gate the entity assert + clash check,
 * metadata feeds the profile-picture apply). No caller
 * consumes either token value on this leg.
 *
 * SECRET RULE (stricter than Prisma): the stored token
 * values are never selected. They appear only inside
 * the hasAccessToken / hasRefreshToken presence
 * booleans computed in SQL (IS NOT NULL AND <> ''
 * mirrors JS truthiness); the projection is exactly
 * id + channel + status + metadata + the two booleans,
 * kept internal (API responses unchanged). Nothing
 * logs; no error names a value. Golden sentinel asserts
 * the seeded secrets appear in no probe result or log;
 * unit spec asserts the SQL shape.
 *
 * Scope is exactly that probe: the entity assert, clash
 * probe (already id/displayName-selected), link update,
 * profile-picture apply and audit stay on their existing
 * Prisma/service legs, exactly as separate as the Prisma
 * statements were (the probe was never in a tx with
 * them; a connection deleted between probe and update
 * races identically on both paths). PINNED remainder:
 * listChannels (heal/backfill decrypt the token), OAuth
 * connect/reconnect, send/refresh/provider token legs
 * stay Prisma; this supersedes only the packet53 pin
 * naming linkConnectionEntity, for the probe leg alone;
 * no reveal path exists and none is widened here.
 *
 * Parity: existing connection -> same id/channel/
 * status/metadata into the unchanged legs; missing /
 * other-tenant connection -> same NotFoundException,
 * assert/clash/update/audit legs never reached.
 * Context-less / flags-unwired stays Prisma (selector
 * null); enabled-but-unwired throws (on the probe leg
 * only).
 *
 * SQL-first: parameterized pure SQL, explicit
 * tenant_id = $1 (defence in depth over withTenant RLS;
 * Prisma relies on RLS + the tenantId predicate), one
 * short read-only tx. Registry entry packet60 +
 * DRIZZLE_CLOSURE_INBOX_LINK_CONNECTION_PRESENCE
 * (+_TENANTS) companions OFF on all four surfaces.
 * Default OFF.
 */

export const INBOX_LINK_CONNECTION_PRESENCE_CLOSURE =
  'inbox.link-connection-presence';

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

/** Presence booleans in SQL; secrets are never columns. */
const EXISTENCE_COLUMNS = [
  'c.id',
  'c.channel',
  'c.status',
  'c.metadata',
  `(c."accessTokenEnc" IS NOT NULL AND ` +
    `c."accessTokenEnc" <> '') AS "hasAccessToken"`,
  `(c."refreshTokenEnc" IS NOT NULL AND ` +
    `c."refreshTokenEnc" <> '') AS "hasRefreshToken"`,
].join(', ');

export interface InboxLinkConnectionExistenceRow {
  id: string;
  channel: string;
  status: string;
  metadata: unknown;
  hasAccessToken: boolean;
  hasRefreshToken: boolean;
}

type Row = Record<string, unknown>;

export function selectInboxLinkConnectionPresence(
  repository: InboxLinkConnectionPresenceDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
): {
  repository: InboxLinkConnectionPresenceDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  // Context-less legs stay Prisma (no tenant to scope withTenant to).
  if (!tenantId) return null;
  if (
    !flags.isClosureEnabled(INBOX_LINK_CONNECTION_PRESENCE_CLOSURE, tenantId)
  )
    return null;
  if (!repository) {
    throw new Error(
      'Closure "inbox.link-connection-presence" is enabled but ' +
        'DatabaseService is not wired into InboxModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class InboxLinkConnectionPresenceDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** linkConnectionEntity probe, presence-only; null = 404. */
  async findConnectionExistence(
    tenantId: string,
    id: string,
  ): Promise<InboxLinkConnectionExistenceRow | null> {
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
          status: row.status as string,
          metadata: row.metadata ?? null,
          hasAccessToken: row.hasAccessToken === true,
          hasRefreshToken: row.hasRefreshToken === true,
        };
      },
      READ_OPTIONS,
    );
  }
}
