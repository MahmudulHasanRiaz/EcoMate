import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet63-C secret residue —
 * 'marketing.disconnect-connection-presence' (flag OFF,
 * fail-to-Prisma): the disconnect() existence probe
 * behind MarketingConnectionsService.disconnect (also
 * reached via remove()'s has-activity delegation).
 * Today that probe is findFirst({ where: { id },
 * include: { platform: true } }) with no select, so the
 * full MarketingConnection row — accessTokenEnc +
 * refreshTokenEnc ciphertext included — loads into the
 * process even when no provider revocation will happen
 * (no OAuth apps client, non-OAuth platform slug, no
 * stored token, or provider unconfigured in console);
 * the leg only consumes platform.slug and token
 * truthiness before the Prisma token-wipe update,
 * ad-account deactivate and audit legs.
 *
 * SECRET RULE (stricter than Prisma): token ciphertext
 * is never selected by this probe. It appears only
 * inside the hasAccessToken / hasRefreshToken presence
 * booleans computed in SQL (IS NOT NULL AND <> ''
 * mirrors JS truthiness; a disconnected row stores
 * ''/NULL); the projection is exactly id/status/
 * platformSlug + the two booleans, kept internal (API
 * responses unchanged — sanitize already strips the
 * token fields). The one leg that genuinely needs the
 * secret — provider revocation, only when OAuth apps
 * exist, the slug is an OAuth provider, a token is
 * present AND the provider is configured — keeps an
 * explicit Prisma secret select
 * ({ accessTokenEnc, refreshTokenEnc }) inside the
 * existing best-effort try, so ciphertext loads only
 * on that path, exactly as discoverAdAccounts'
 * secret leg does. Nothing logs a value; no error
 * names one. Golden sentinel asserts the seeded
 * ciphertext appears in no presence-path result or
 * log; unit spec asserts the SQL shape.
 *
 * Scope is exactly that probe: the revocation call,
 * the Prisma token-wipe update, ad-account
 * updateMany and audit create stay exactly as
 * separate as the Prisma statements were (the probe
 * was never in a tx with them). PINNED divergences:
 * (1) probe and the conditional secret select are two
 * reads where Prisma had one — a token rotated/cleared
 * between them revokes the newer stored token, or
 * skips revocation when it was cleared (the wipe leg
 * still runs / fails exactly as before); (2) platform
 * slug via LEFT JOIN (FK makes a missing platform row
 * impossible in practice; Prisma include would read
 * null -> slug '' either way). PINNED remainder:
 * token refresh + discover/send secret legs (decrypt-
 * for-provider), create/update/remove under
 * 'marketing.connection-secret' /
 * 'marketing.remove-connection-presence', and every
 * provider token read stay as they are; no reveal
 * path is widened.
 *
 * Parity: existing connection -> same slug/presence
 * into the unchanged legs; missing / other-tenant
 * connection -> same NotFoundException, revocation/
 * wipe/audit never reached. Prisma's probe had no
 * orderBy; id is the PK, LIMIT 1 exact. Context-less
 * / flags-unwired stays Prisma (selector null);
 * enabled-but-unwired throws (on the probe leg only).
 *
 * SQL-first: parameterized pure SQL, explicit
 * tenant_id = $1 (defence in depth over withTenant
 * RLS; Prisma relies on RLS + the id predicate), one
 * short read-only tx. Registry entry packet63 +
 * DRIZZLE_CLOSURE_MARKETING_DISCONNECT_CONNECTION_PRESENCE
 * (+_TENANTS) companions OFF on all four surfaces.
 * Default OFF.
 */

export const MARKETING_DISCONNECT_CONNECTION_PRESENCE_CLOSURE =
  'marketing.disconnect-connection-presence';

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

/** Presence booleans in SQL; ciphertext is never a column. */
const EXISTENCE_COLUMNS = [
  'c.id',
  `c.status::text AS status`,
  `p.slug::text AS "platformSlug"`,
  `(c."accessTokenEnc" IS NOT NULL AND c."accessTokenEnc" <> '') ` +
    `AS "hasAccessToken"`,
  `(c."refreshTokenEnc" IS NOT NULL AND c."refreshTokenEnc" <> '') ` +
    `AS "hasRefreshToken"`,
].join(', ');

export interface MarketingDisconnectConnectionExistenceRow {
  id: string;
  status: string;
  platformSlug: string | null;
  hasAccessToken: boolean;
  hasRefreshToken: boolean;
}

type Row = Record<string, unknown>;

export function selectMarketingDisconnectConnectionPresence(
  repository:
    MarketingDisconnectConnectionPresenceDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
): {
  repository: MarketingDisconnectConnectionPresenceDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  // Context-less legs stay Prisma (no tenant to scope withTenant to).
  if (!tenantId) return null;
  if (
    !flags.isClosureEnabled(
      MARKETING_DISCONNECT_CONNECTION_PRESENCE_CLOSURE,
      tenantId,
    )
  )
    return null;
  if (!repository) {
    throw new Error(
      'Closure "marketing.disconnect-connection-presence" is enabled but ' +
        'DatabaseService is not wired into MarketingModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class MarketingDisconnectConnectionPresenceDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** disconnect() probe, presence-only; null = no such connection. */
  async findConnectionExistence(
    tenantId: string,
    id: string,
  ): Promise<MarketingDisconnectConnectionExistenceRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = (await tx.query(
          `SELECT ${EXISTENCE_COLUMNS} FROM "MarketingConnection" c ` +
            `LEFT JOIN "MarketingPlatform" p ON p.id = c."platformId" ` +
            `WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
          [tenantId, id],
        )) as Row[];
        if (rows.length === 0) return null;
        const row = rows[0];
        return {
          id: row.id as string,
          status: row.status as string,
          platformSlug: (row.platformSlug as string | null) ?? null,
          hasAccessToken: row.hasAccessToken === true,
          hasRefreshToken: row.hasRefreshToken === true,
        };
      },
      READ_OPTIONS,
    );
  }
}
