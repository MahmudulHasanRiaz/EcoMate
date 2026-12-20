import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet66-C secret presence —
 * 'inbox.list-channels-presence' (flag OFF,
 * fail-to-Prisma): InboxChannelsService.listChannels,
 * the channel-settings list read. Today it is
 * findMany({ where: { tenantId }, include:
 * { salesChannelEntity: { select: … } } }) with no
 * select on the connection, so every
 * InboxChannelConnection row — accessTokenEnc +
 * refreshTokenEnc ciphertext included — loads into
 * the process only to feed channelView (which strips
 * tokens) plus two secret-use side legs: the Meta
 * webhook-subscription heal and the profile-picture
 * backfill, both of which decrypt accessTokenEnc for
 * the few rows that pass their gates. This was the
 * pinned remainder of packet61-C.
 *
 * SECRET RULE (stricter than Prisma): on the view
 * leg the stored token values are never selected.
 * They appear only inside the hasAccessToken /
 * hasRefreshToken presence booleans computed in SQL
 * (IS NOT NULL AND <> '' mirrors JS truthiness); the
 * projection is exactly the channelView fields + the
 * two booleans, kept internal (API responses
 * unchanged). Nothing logs; no error names a value.
 * Golden sentinel asserts the seeded secrets appear
 * in no view result or log; unit spec asserts the
 * SQL shape.
 *
 * Scope is exactly the list view read. The actual
 * secret-use legs stay Prisma, unchanged: when the
 * flag is ON the service re-fetches ciphertext via
 * Prisma select only for rows the presence booleans
 * prove eligible — heal candidates (CONNECTED
 * Messenger/Instagram with a token + external id)
 * and picture-backfill candidates (CONNECTED,
 * non-WEBSITE, token present, picture missing/stale)
 * — and hands those rows to the same heal/backfill
 * code. No candidate = no Prisma query at all.
 * OAuth connect/reconnect, send/refresh/provider
 * token legs stay Prisma; no reveal path exists and
 * none is widened here.
 *
 * Parity / pinned divergences (flag-ON only): (1)
 * heal/backfill candidate rows are a second, fresher
 * Prisma read instead of the list snapshot — a row
 * disconnected/deleted between reads is seen in its
 * fresh state by those legs (views keep the list
 * snapshot, as today); heal throttle claims shift by
 * that one query. (2) Backfill is handed only due
 * rows, so its existing-picture map no longer
 * re-stamps metadata/entity logo for fresh-picture
 * rows — channelView already renders the metadata
 * picture, so views are identical. (3) Row order
 * channel/createdAt as today, id tiebreaker
 * stabilises the previously unspecified tie order.
 * The entity join carries tenant_id = $1, so a
 * corrupt cross-tenant entity link reads as null, as
 * it does under Prisma + RLS. Context-less /
 * flags-unwired stays Prisma (selector null);
 * enabled-but-unwired throws (on the list leg only).
 *
 * SQL-first: parameterized pure SQL, explicit
 * tenant_id = $1 (defence in depth over withTenant
 * RLS; Prisma relies on RLS + the tenantId
 * predicate), one short read-only tx. Registry entry
 * packet66 + DRIZZLE_CLOSURE_INBOX_LIST_CHANNELS_
 * PRESENCE (+_TENANTS) companions OFF on all four
 * surfaces. Default OFF.
 */

export const INBOX_LIST_CHANNELS_PRESENCE_CLOSURE =
  'inbox.list-channels-presence';

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

/** Presence booleans in SQL; secrets are never columns. */
const LIST_COLUMNS = [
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

export interface InboxListChannelsPresenceRow {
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

export function selectInboxListChannelsPresence(
  repository: InboxListChannelsPresenceDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
): {
  repository: InboxListChannelsPresenceDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  // Context-less legs stay Prisma (no tenant to scope withTenant to).
  if (!tenantId) return null;
  if (
    !flags.isClosureEnabled(INBOX_LIST_CHANNELS_PRESENCE_CLOSURE, tenantId)
  )
    return null;
  if (!repository) {
    throw new Error(
      'Closure "inbox.list-channels-presence" is enabled but ' +
        'DatabaseService is not wired into InboxModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class InboxListChannelsPresenceDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** listChannels view rows, presence-only. */
  async findChannelConnections(
    tenantId: string,
  ): Promise<InboxListChannelsPresenceRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = (await tx.query(
          `SELECT ${LIST_COLUMNS} FROM "InboxChannelConnection" c ` +
            `LEFT JOIN "SalesChannelEntity" e ` +
            `ON e.id = c."salesChannelEntityId" AND e.tenant_id = $1 ` +
            `WHERE c.tenant_id = $1 ` +
            `ORDER BY c.channel ASC, c."createdAt" ASC, c.id ASC`,
          [tenantId],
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
