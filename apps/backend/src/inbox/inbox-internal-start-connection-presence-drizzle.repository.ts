import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet62-C secret residue —
 * 'inbox.internal-start-connection-presence' (flag OFF,
 * fail-to-Prisma): the console-inbox operator
 * startConversation CONNECTED-WhatsApp connection probe
 * in InboxInternalController. Today that probe is
 * findFirst({ where: { tenantId, [id,] channel:
 * 'WHATSAPP', status: 'CONNECTED' } }) with no select,
 * so the full InboxChannelConnection row —
 * accessTokenEnc + refreshTokenEnc ciphertext included —
 * loads into the process only for connection.id (the
 * conversation find-or-create key + response
 * connectionId). Nothing on this leg decrypts, heals or
 * backfills from the row; no caller consumes either
 * token value.
 *
 * SECRET RULE (stricter than Prisma): the stored token
 * values are never selected. They appear only inside
 * the hasAccessToken / hasRefreshToken presence
 * booleans computed in SQL (IS NOT NULL AND <> ''
 * mirrors JS truthiness); the projection is exactly
 * id/channel/status + the two booleans, kept internal
 * (API responses unchanged). Nothing logs; no error
 * names a value. Golden sentinel asserts the seeded
 * secrets appear in no probe result or log; unit spec
 * asserts the SQL shape.
 *
 * Scope is exactly that probe: operator-profile
 * mapping, the conversation find-or-create/reopen legs
 * and every other internal-controller leg stay on their
 * existing Prisma/service legs, exactly as separate as
 * the Prisma statement was (the probe was never in a tx
 * with them). PINNED remainder: listChannels
 * (heal/backfill decrypt the token), OAuth
 * connect/reconnect, send/refresh/provider token legs
 * stay Prisma; no reveal path exists and none is
 * widened here.
 *
 * Parity: by-id probe -> same row or null (channel +
 * status predicates kept, so a non-WhatsApp/disconnected
 * id still reads null -> same 409); no id -> earliest
 * CONNECTED WhatsApp row (createdAt order, id
 * tiebreaker stabilises the previously unspecified tie
 * order, pinned); none -> null -> same 409. Tenant
 * context is the runWithTenant system-tenant scope the
 * controller already establishes; context-less /
 * flags-unwired stays Prisma (selector null);
 * enabled-but-unwired throws (on the probe leg only).
 *
 * SQL-first: parameterized pure SQL, explicit
 * tenant_id = $1 (defence in depth over withTenant RLS;
 * Prisma relies on RLS + the tenantId predicate), one
 * short read-only tx. Registry entry packet62 +
 * DRIZZLE_CLOSURE_INBOX_INTERNAL_START_CONNECTION_PRESENCE
 * (+_TENANTS) companions OFF on all four surfaces
 * (coordinator). Default OFF.
 */

export const INBOX_INTERNAL_START_CONNECTION_PRESENCE_CLOSURE =
  'inbox.internal-start-connection-presence';

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

/** Presence booleans in SQL; secrets are never columns. */
const EXISTENCE_COLUMNS = [
  'id',
  'channel',
  'status',
  `("accessTokenEnc" IS NOT NULL AND ` +
    `"accessTokenEnc" <> '') AS "hasAccessToken"`,
  `("refreshTokenEnc" IS NOT NULL AND ` +
    `"refreshTokenEnc" <> '') AS "hasRefreshToken"`,
].join(', ');

export interface InboxInternalStartConnectionExistenceRow {
  id: string;
  channel: string;
  status: string;
  hasAccessToken: boolean;
  hasRefreshToken: boolean;
}

type Row = Record<string, unknown>;

export function selectInboxInternalStartConnectionPresence(
  repository:
    | InboxInternalStartConnectionPresenceDrizzleRepository
    | undefined,
  flags: ClosureFlagsService | undefined,
): {
  repository: InboxInternalStartConnectionPresenceDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  // Context-less legs stay Prisma (no tenant to scope withTenant to).
  if (!tenantId) return null;
  if (
    !flags.isClosureEnabled(
      INBOX_INTERNAL_START_CONNECTION_PRESENCE_CLOSURE,
      tenantId,
    )
  )
    return null;
  if (!repository) {
    throw new Error(
      'Closure "inbox.internal-start-connection-presence" is enabled but ' +
        'DatabaseService is not wired into InboxModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class InboxInternalStartConnectionPresenceDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Operator-start CONNECTED WhatsApp probe, presence-only. */
  async findConnectedWhatsAppConnection(
    tenantId: string,
    connectionId?: string,
  ): Promise<InboxInternalStartConnectionExistenceRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = (await tx.query(
          `SELECT ${EXISTENCE_COLUMNS} FROM "InboxChannelConnection" ` +
            `WHERE tenant_id = $1 AND channel = 'WHATSAPP' ` +
            `AND status = 'CONNECTED' ` +
            `AND ($2::text IS NULL OR id = $2) ` +
            `ORDER BY "createdAt" ASC, id ASC LIMIT 1`,
          [tenantId, connectionId ?? null],
        )) as Row[];
        const row = rows[0];
        if (!row) return null;
        return {
          id: row.id as string,
          channel: row.channel as string,
          status: row.status as string,
          hasAccessToken: row.hasAccessToken === true,
          hasRefreshToken: row.hasRefreshToken === true,
        };
      },
      READ_OPTIONS,
    );
  }
}
