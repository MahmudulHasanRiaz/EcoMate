import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet61-C secret residue —
 * 'inbox.connect-intent-presence' (flag OFF,
 * fail-to-Prisma): the connectIntent existing-accounts
 * probe. Today that probe is findMany({ where:
 * { tenantId, channel }, include: { salesChannelEntity:
 * { select: … } } }) with no select on the connection,
 * so every InboxChannelConnection row for the channel —
 * accessTokenEnc + refreshTokenEnc ciphertext included —
 * loads into the process only to feed channelView
 * (id/status/externalAccountId/displayName/metadata/
 * lastError/connectedAt/entity link + entity display
 * fields) and the connected count. Unlike listChannels,
 * connectIntent never decrypts, heals or backfills from
 * these rows; no caller consumes either token value on
 * this leg. This supersedes only the packet10/36 pin
 * naming connectIntent, for this probe leg alone.
 *
 * SECRET RULE (stricter than Prisma): the stored token
 * values are never selected. They appear only inside
 * the hasAccessToken / hasRefreshToken presence
 * booleans computed in SQL (IS NOT NULL AND <> ''
 * mirrors JS truthiness); the projection is exactly the
 * channelView fields + the two booleans, kept internal
 * (API responses unchanged). Nothing logs; no error
 * names a value. Golden sentinel asserts the seeded
 * secrets appear in no probe result or log; unit spec
 * asserts the SQL shape.
 *
 * Scope is exactly that probe: channel/feature asserts,
 * the selected-entity assert, apps config read and the
 * OAuth URL/state legs stay on their existing
 * Prisma/service legs, exactly as separate as the Prisma
 * statement was (the probe was never in a tx with
 * them). PINNED remainder: listChannels view flipped
 * packet66-C (heal/backfill decrypt legs stay Prisma),
 * OAuth connect/reconnect,
 * send/refresh/provider token legs stay Prisma; no
 * reveal path exists and none is widened here.
 *
 * Parity: existing accounts -> same channelView rows in
 * createdAt order (id tiebreaker stabilises the
 * previously unspecified tie order, pinned); no
 * accounts -> same NOT_CONFIGURED view. The entity join
 * carries tenant_id = $1, so a corrupt cross-tenant
 * entity link reads as null, as it does under Prisma +
 * RLS. Context-less / flags-unwired stays Prisma
 * (selector null); enabled-but-unwired throws (on the
 * probe leg only).
 *
 * SQL-first: parameterized pure SQL, explicit
 * tenant_id = $1 (defence in depth over withTenant RLS;
 * Prisma relies on RLS + the tenantId predicate), one
 * short read-only tx. Registry entry packet61 +
 * DRIZZLE_CLOSURE_INBOX_CONNECT_INTENT_PRESENCE
 * (+_TENANTS) companions OFF on all four surfaces
 * (coordinator). Default OFF.
 */

export const INBOX_CONNECT_INTENT_PRESENCE_CLOSURE =
  'inbox.connect-intent-presence';

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

/** Presence booleans in SQL; secrets are never columns. */
const EXISTENCE_COLUMNS = [
  'c.id',
  'c.channel',
  'c.status',
  'c."externalAccountId"',
  'c."displayName"',
  'c."salesChannelEntityId"',
  'c.metadata',
  'c."lastError"',
  `(c."connectedAt" AT TIME ZONE 'UTC') AS "connectedAt"`,
  `(c."accessTokenEnc" IS NOT NULL AND ` +
    `c."accessTokenEnc" <> '') AS "hasAccessToken"`,
  `(c."refreshTokenEnc" IS NOT NULL AND ` +
    `c."refreshTokenEnc" <> '') AS "hasRefreshToken"`,
  'e.id AS "entity__id"',
  'e.name AS "entity__name"',
  'e.platform AS "entity__platform"',
  'e.username AS "entity__username"',
  'e.phone AS "entity__phone"',
  'e.link AS "entity__link"',
  'e."isActive" AS "entity__isActive"',
  'e."logoUrl" AS "entity__logoUrl"',
].join(', ');

export interface InboxConnectIntentExistenceRow {
  id: string;
  channel: string;
  status: string;
  externalAccountId: string | null;
  displayName: string | null;
  salesChannelEntityId: string | null;
  metadata: unknown;
  lastError: string | null;
  connectedAt: Date | null;
  hasAccessToken: boolean;
  hasRefreshToken: boolean;
  salesChannelEntity: {
    id: string;
    name: string;
    platform: string | null;
    username: string | null;
    phone: string | null;
    link: string | null;
    isActive: boolean;
    logoUrl: string | null;
  } | null;
}

type Row = Record<string, unknown>;

function toDateOrNull(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value : new Date(value as string);
}

export function selectInboxConnectIntentPresence(
  repository: InboxConnectIntentPresenceDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
): {
  repository: InboxConnectIntentPresenceDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  // Context-less legs stay Prisma (no tenant to scope withTenant to).
  if (!tenantId) return null;
  if (
    !flags.isClosureEnabled(INBOX_CONNECT_INTENT_PRESENCE_CLOSURE, tenantId)
  )
    return null;
  if (!repository) {
    throw new Error(
      'Closure "inbox.connect-intent-presence" is enabled but ' +
        'DatabaseService is not wired into InboxModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class InboxConnectIntentPresenceDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** connectIntent existing-accounts probe, presence-only. */
  async findChannelConnections(
    tenantId: string,
    channel: string,
  ): Promise<InboxConnectIntentExistenceRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = (await tx.query(
          `SELECT ${EXISTENCE_COLUMNS} FROM "InboxChannelConnection" c ` +
            `LEFT JOIN "SalesChannelEntity" e ` +
            `ON e.id = c."salesChannelEntityId" AND e.tenant_id = $1 ` +
            `WHERE c.tenant_id = $1 AND c.channel = $2 ` +
            `ORDER BY c."createdAt" ASC, c.id ASC`,
          [tenantId, channel],
        )) as Row[];
        return rows.map((row) => ({
          id: row.id as string,
          channel: row.channel as string,
          status: row.status as string,
          externalAccountId: (row.externalAccountId as string | null) ?? null,
          displayName: (row.displayName as string | null) ?? null,
          salesChannelEntityId:
            (row.salesChannelEntityId as string | null) ?? null,
          metadata: row.metadata ?? null,
          lastError: (row.lastError as string | null) ?? null,
          connectedAt: toDateOrNull(row.connectedAt),
          hasAccessToken: row.hasAccessToken === true,
          hasRefreshToken: row.hasRefreshToken === true,
          salesChannelEntity:
            row.entity__id === null || row.entity__id === undefined
              ? null
              : {
                  id: row.entity__id as string,
                  name: row.entity__name as string,
                  platform: (row.entity__platform as string | null) ?? null,
                  username: (row.entity__username as string | null) ?? null,
                  phone: (row.entity__phone as string | null) ?? null,
                  link: (row.entity__link as string | null) ?? null,
                  isActive: row.entity__isActive === true,
                  logoUrl: (row.entity__logoUrl as string | null) ?? null,
                },
        }));
      },
      READ_OPTIONS,
    );
  }
}
