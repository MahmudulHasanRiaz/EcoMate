import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet58-C secret residue —
 * 'marketing.remove-connection-presence' (flag OFF,
 * fail-to-Prisma): the remove() existence/activity probe
 * behind MarketingConnectionsService.remove. Today, when
 * 'marketing.connection-secret' is OFF (its whole-op
 * removeConnection already probes id + ad-account count
 * only), the Prisma probe is
 * findFirst({ where: { id }, include: { _count:
 * { select: { adAccounts: true } } } }) with no select,
 * so the full MarketingConnection row —
 * accessTokenEnc + refreshTokenEnc ciphertext included —
 * loads into the process only to answer "does this
 * connection exist, and does it have ad accounts?"
 * (missing -> the existing NotFoundException; ad
 * accounts -> the disconnect delegation; none -> the
 * Prisma delete + audit legs). No caller consumes a
 * token value on this leg.
 *
 * SECRET RULE (stricter than Prisma): token ciphertext
 * is never selected. It appears only inside the
 * hasAccessToken / hasRefreshToken presence booleans
 * computed in SQL (IS NOT NULL AND <> '' mirrors JS
 * truthiness; a disconnected row stores ''/NULL); the
 * projection is exactly id + the two booleans + the
 * ad-account count, kept internal (API responses
 * unchanged). Nothing logs; no error names a value.
 * Golden sentinel asserts the seeded ciphertext appears
 * in no probe result or log; unit spec asserts the SQL
 * shape.
 *
 * Scope is exactly that probe:
 * 'marketing.connection-secret' keeps precedence — its
 * whole-op remove returns before this selector is
 * consulted, so this flag only converts the probe on
 * the Prisma remove path. The disconnect delegation
 * (provider revoke must decrypt the stored token), the
 * Prisma delete leg and the audit create stay exactly
 * as separate as the Prisma statements were (the probe
 * was never in a tx with them; an ad account created
 * between probe and delete races identically on both
 * paths). PINNED remainder: disconnect + token refresh
 * (decrypt-for-provider), create/update under
 * 'marketing.connection-secret', and every provider
 * token read stay as they are; no reveal path is
 * widened.
 *
 * Parity: existing connection -> same id + ad-account
 * count into the unchanged Prisma legs; missing /
 * other-tenant connection -> same NotFoundException,
 * delete/audit/disconnect never reached. Prisma's probe
 * had no orderBy; id is the PK, LIMIT 1 exact.
 * Context-less / flags-unwired stays Prisma (selector
 * null); enabled-but-unwired throws (on the probe leg
 * only, after the connection-secret precedence check).
 *
 * SQL-first: parameterized pure SQL, explicit
 * tenant_id = $1 (defence in depth over withTenant RLS;
 * Prisma relies on RLS + the id predicate), one short
 * read-only tx. Registry entry packet58 +
 * DRIZZLE_CLOSURE_MARKETING_REMOVE_CONNECTION_PRESENCE
 * (+_TENANTS) companions OFF on all four surfaces.
 * Default OFF.
 */

export const MARKETING_REMOVE_CONNECTION_PRESENCE_CLOSURE =
  'marketing.remove-connection-presence';

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

/** Presence booleans in SQL; ciphertext is never a column. */
const EXISTENCE_COLUMNS = [
  'c.id',
  `(c."accessTokenEnc" IS NOT NULL AND c."accessTokenEnc" <> '') ` +
    `AS "hasAccessToken"`,
  `(c."refreshTokenEnc" IS NOT NULL AND c."refreshTokenEnc" <> '') ` +
    `AS "hasRefreshToken"`,
  `(SELECT COUNT(*)::int FROM "AdAccount" a ` +
    `WHERE a.tenant_id = $1 AND a."connectionId" = c.id) ` +
    `AS "adAccountCount"`,
].join(', ');

export interface MarketingConnectionExistenceRow {
  id: string;
  hasAccessToken: boolean;
  hasRefreshToken: boolean;
  adAccountCount: number;
}

type Row = Record<string, unknown>;

export function selectMarketingRemoveConnectionPresence(
  repository: MarketingRemoveConnectionPresenceDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
): {
  repository: MarketingRemoveConnectionPresenceDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  // Context-less legs stay Prisma (no tenant to scope withTenant to).
  if (!tenantId) return null;
  if (
    !flags.isClosureEnabled(
      MARKETING_REMOVE_CONNECTION_PRESENCE_CLOSURE,
      tenantId,
    )
  )
    return null;
  if (!repository) {
    throw new Error(
      'Closure "marketing.remove-connection-presence" is enabled but ' +
        'DatabaseService is not wired into MarketingModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class MarketingRemoveConnectionPresenceDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** remove() probe, presence-only; null = no such connection. */
  async findConnectionExistence(
    tenantId: string,
    id: string,
  ): Promise<MarketingConnectionExistenceRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = (await tx.query(
          `SELECT ${EXISTENCE_COLUMNS} FROM "MarketingConnection" c ` +
            `WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
          [tenantId, id],
        )) as Row[];
        if (rows.length === 0) return null;
        const row = rows[0];
        return {
          id: row.id as string,
          hasAccessToken: row.hasAccessToken === true,
          hasRefreshToken: row.hasRefreshToken === true,
          adAccountCount: Number(row.adAccountCount ?? 0),
        };
      },
      READ_OPTIONS,
    );
  }
}
