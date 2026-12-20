import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import {
  MEDIA_CANDIDATE_SQL,
  MEDIA_REFERENCED_SQL,
  type ChatMediaCandidate,
} from './inbox-media-retention';
import type { InboxConversationScalarRow } from './inbox-thread-mutate-drizzle.repository';

/**
 * Packet36-B — inbox D-safe residue (Boss inbox D1-D8 still
 * pending; design: prisma-migration/INBOX-CLAIM-OUTBOX-DESIGN.md).
 * Flag OFF, fail-to-Prisma, no DDL, no send-behaviour change:
 * NO stuck-QUEUED sweep (D4), NO SENDING status (D5), NO
 * parts-shape change (D3), NO lease/claim change (D1/D6),
 * NO ingest split (D7), NO backoff change (D8). Every
 * provider/token/OAuth leg stays Prisma; this repository
 * NEVER selects credentialRef/accessTokenEnc/refreshTokenEnc/
 * scopes. External calls (provider heal, postMessage enqueue,
 * storage deletes, profile-picture apply, audit) stay outside
 * every tx, in today's order.
 *
 * 'inbox.residue-ops' whole-operation legs (coordinator
 * registers key + env companions; cast until then, unknown
 * key fails to Prisma in prod):
 * - InboxService.startConversation pre-send legs WHOLE in one
 *   tx: WhatsApp CONNECTED connection resolve (id only) +
 *   conversation find-or-create/reopen, connection row locked
 *   so concurrent starts serialise instead of racing the
 *   (tenant,connection,thread) unique. postMessage (template
 *   create + enqueue) runs after commit, unchanged.
 * - InboxChannelsService.linkConnectionEntity WHOLE: connection
 *   lock + entity assert (locked) + clash check + link update
 *   + entity view in one tx (today: 3 autocommit pre-reads,
 *   then the packet19 scalar update). Feature assert is a
 *   sync in-memory hook invoked at today's point.
 * - healMetaWebhookSubscriptions lastError stamps (clear on
 *   success / set on failure), tenant-scoped; the connection
 *   read feeding heal stays Prisma (accessTokenEnc, secret).
 * - latestInboundExternalId, visitorSendByTicket + staffUpload
 *   conversation guards, postMessage conversation + connection
 *   status guards, resolveQuote snapshot reads (staff +
 *   visitor callers), resolveCustomerProfile (collect caller)
 *   — exact-shape reads; the writes/sends they guard are
 *   unchanged and stay Prisma.
 *
 * 'inbox.media-retention' legs: expire batch UPDATE,
 * candidate page, authoritative referenced check (the exact
 * MEDIA_*_SQL strings, re-bound on tx.query — removes the
 * raw-unsafe Prisma query transport), Media row delete (after object
 * deletes, today's order), storage_r2_public_url read.
 *
 * Pinned flag-ON divergences (golden-asserted): start/link
 * races serialise on row locks instead of P2002/clash-window;
 * tenant predicate added where Prisma updated by id alone
 * (heal stamp, conversation reopen, link update) and where
 * the r2 read relied on RLS alone; connection-choice and
 * profile-by-phone ties gain id tiebreakers; heal stamp on a
 * vanished row throws coded P2025 (Prisma update shape).
 * Rollback = flag OFF.
 *
 * REFUSED here: listChannels/connectIntent/saveConnection/
 * disconnect/resolveEntityForAccount/backfillTenant/provider-
 * Context/freshToken (credential rows / OAuth), postMessage +
 * createVisitorMessage creates + enqueue (D4 crash window),
 * findByClientMessageId heal, catalog/collect/visitorCatalog-
 * Order (product/order/customer write domains),
 * InboxService.maybeAutoReply (no production caller, rides
 * postMessage), internal support controller (operator
 * identity — own batch), refreshPreview helpers (Prisma-
 * fallback-only; thread-mutate already atomic when ON).
 *
 * Tenant isolation: withTenant GUC + FORCE RLS AND explicit
 * tenant_id = $1 on every statement. SQL-first parameterized
 * pure SQL on tx.query; TIMESTAMP(3) wall-as-UTC. Golden:
 * __tests__/packet36b-inbox-residue.golden.spec.ts.
 */

// Coordinator registers both keys + env companions in the
// packet36 integration packet (not touched here).
const RESIDUE_KEY = 'inbox.residue-ops' as ClosureKey;
const MEDIA_RETENTION_KEY = 'inbox.media-retention' as ClosureKey;

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

function coded(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

function rethrowMapped(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === 'P2025') throw err;
  if (code === '23505') {
    throw coded('P2002', 'Unique constraint failed (inbox residue)', err);
  }
  if (code === '23503') {
    throw coded('P2003', 'Foreign key constraint failed (inbox residue)', err);
  }
  throw err;
}

function select(
  repository: InboxResidueDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
  key: ClosureKey,
  tenantId: string | undefined,
): { repository: InboxResidueDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  if (!flags.isClosureEnabled(key, tenantId)) return null;
  if (!repository) {
    throw new Error(
      `Closure "${key}" is enabled but DatabaseService ` +
        'is not wired into InboxModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId: tenantId ?? requireTenantId() };
}

export function inboxResidue(
  repository: InboxResidueDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
) {
  return select(repository, flags, RESIDUE_KEY, getTenantContext()?.tenantId);
}

export function inboxResidueFor(
  repository: InboxResidueDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
  tenantId: string,
) {
  return select(repository, flags, RESIDUE_KEY, tenantId);
}

export function inboxMediaRetentionFor(
  repository: InboxResidueDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
  tenantId: string,
) {
  return select(repository, flags, MEDIA_RETENTION_KEY, tenantId);
}

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}
function toDateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

const CONVERSATION_COLUMNS = [
  'c.tenant_id AS "tenantId"',
  'c.id',
  'c."connectionId"',
  'c.channel',
  'c."externalThreadId"',
  'c."customerId"',
  'c."customerName"',
  'c."customerPhone"',
  'c.status',
  'c."assignedToUserId"',
  'c."unreadCount"',
  `(c."lastMessageAt" AT TIME ZONE 'UTC') AS "lastMessageAt"`,
  'c."lastMessagePreview"',
  `(c."firstResponseAt" AT TIME ZONE 'UTC') AS "firstResponseAt"`,
  `(c."resolvedAt" AT TIME ZONE 'UTC') AS "resolvedAt"`,
  `(c."customerReadThroughAt" AT TIME ZONE 'UTC') AS "customerReadThroughAt"`,
  `(c."staffReadThroughAt" AT TIME ZONE 'UTC') AS "staffReadThroughAt"`,
  `(c."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(c."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

function mapConversation(
  row: Record<string, unknown>,
): InboxConversationScalarRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    connectionId: row.connectionId as string,
    channel: row.channel as string,
    externalThreadId: row.externalThreadId as string,
    customerId: row.customerId as string | null,
    customerName: row.customerName as string | null,
    customerPhone: row.customerPhone as string | null,
    status: row.status as string,
    assignedToUserId: row.assignedToUserId as string | null,
    unreadCount: row.unreadCount as number,
    lastMessageAt: toDateOrNull(row.lastMessageAt),
    lastMessagePreview: row.lastMessagePreview as string | null,
    firstResponseAt: toDateOrNull(row.firstResponseAt),
    resolvedAt: toDateOrNull(row.resolvedAt),
    customerReadThroughAt: toDateOrNull(row.customerReadThroughAt),
    staffReadThroughAt: toDateOrNull(row.staffReadThroughAt),
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

const SAFE_CONNECTION_COLUMNS = [
  'conn.tenant_id AS "tenantId"',
  'conn.id',
  'conn.channel',
  'conn.status',
  'conn."externalAccountId"',
  'conn."displayName"',
  'conn."salesChannelEntityId"',
  'conn.metadata',
  'conn."lastError"',
  `(conn."connectedAt" AT TIME ZONE 'UTC') AS "connectedAt"`,
  `(conn."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(conn."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

function mapSafeConnection(row: Record<string, unknown>) {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    channel: row.channel as string,
    status: row.status as string,
    externalAccountId: row.externalAccountId as string | null,
    displayName: row.displayName as string | null,
    salesChannelEntityId: row.salesChannelEntityId as string | null,
    metadata: row.metadata ?? null,
    lastError: row.lastError as string | null,
    connectedAt: toDateOrNull(row.connectedAt),
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

export interface CustomerProfileRow {
  id: string;
  name: string;
  phone: string;
  email: string | null;
  dateOfBirth: Date | null;
  company: string | null;
}

const PROFILE_COLUMNS =
  'p.id, p.name, p.phone, p.email, ' +
  `(p."dateOfBirth" AT TIME ZONE 'UTC') AS "dateOfBirth", p.company`;

function mapProfile(row: Record<string, unknown>): CustomerProfileRow {
  return {
    id: row.id as string,
    name: row.name as string,
    phone: row.phone as string,
    email: row.email as string | null,
    dateOfBirth: toDateOrNull(row.dateOfBirth),
    company: row.company as string | null,
  };
}

export class InboxResidueDrizzleRepository {
  constructor(
    private readonly database: Pick<DatabaseService, 'withTenant'>,
  ) {}

  /**
   * startConversation pre-send legs whole. Returns the
   * conversation, or null when no CONNECTED WhatsApp
   * connection matches (caller throws today's Conflict).
   */
  async startWhatsAppConversation(
    tenantId: string,
    input: {
      digits: string;
      customerName: string | null;
      userId: string | null;
      connectionId?: string;
    },
  ): Promise<InboxConversationScalarRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          const conns = await tx.query(
            `SELECT conn.id FROM "InboxChannelConnection" conn ` +
              `WHERE conn.tenant_id = $1 AND conn.channel = 'WHATSAPP' ` +
              `AND conn.status = 'CONNECTED' ` +
              (input.connectionId ? `AND conn.id = $2 ` : ``) +
              `ORDER BY conn."createdAt" ASC, conn.id ASC LIMIT 1 FOR UPDATE`,
            input.connectionId ? [tenantId, input.connectionId] : [tenantId],
          );
          if (!conns.length) return null;
          const connectionId = conns[0].id as string;
          const existing = await tx.query(
            `SELECT ${CONVERSATION_COLUMNS} FROM "InboxConversation" c ` +
              `WHERE c.tenant_id = $1 AND c."connectionId" = $2 ` +
              `AND c."externalThreadId" = $3 LIMIT 1 FOR UPDATE`,
            [tenantId, connectionId, input.digits],
          );
          if (!existing.length) {
            const rows = await tx.query(
              `INSERT INTO "InboxConversation" AS c ` +
                `(tenant_id, id, "connectionId", channel, "externalThreadId", ` +
                `"customerPhone", "customerName", "assignedToUserId", status, ` +
                `"unreadCount", "createdAt", "updatedAt") ` +
                `VALUES ($1, $2, $3, 'WHATSAPP', $4, $5, $6, $7, 'OPEN', 0, ` +
                `${NOW_UTC}, ${NOW_UTC}) RETURNING ${CONVERSATION_COLUMNS}`,
              [
                tenantId,
                randomUUID(),
                connectionId,
                input.digits,
                '+' + input.digits,
                input.customerName,
                input.userId,
              ],
            );
            return mapConversation(rows[0]);
          }
          const conversation = mapConversation(existing[0]);
          if (conversation.status !== 'OPEN' || input.customerName) {
            const rows = await tx.query(
              `UPDATE "InboxConversation" AS c SET status = 'OPEN', ` +
                `"customerName" = COALESCE($3, c."customerName"), ` +
                `"updatedAt" = ${NOW_UTC} ` +
                `WHERE c.tenant_id = $1 AND c.id = $2 ` +
                `RETURNING ${CONVERSATION_COLUMNS}`,
              [tenantId, conversation.id, input.customerName],
            );
            return mapConversation(rows[0]);
          }
          return conversation;
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * linkConnectionEntity whole. `hooks` are the service's
   * sync channel/feature asserts + platform map, invoked at
   * today's points; no external call runs inside the tx.
   */
  async linkConnectionEntityWhole(
    tenantId: string,
    connectionId: string,
    salesChannelEntityId: string | null,
    hooks: {
      assertChannel: (channel: string) => string;
      assertFeature: (channel: string) => void;
      platformFor: (channel: string) => string | null | undefined;
    },
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          const conns = await tx.query(
            `SELECT ${SAFE_CONNECTION_COLUMNS} ` +
              `FROM "InboxChannelConnection" conn ` +
              `WHERE conn.tenant_id = $1 AND conn.id = $2 LIMIT 1 FOR UPDATE`,
            [tenantId, connectionId],
          );
          if (!conns.length) {
            throw new NotFoundException('Connection not found');
          }
          const connection = mapSafeConnection(conns[0]);
          const channel = hooks.assertChannel(connection.channel);
          let entityView: Record<string, unknown> | null = null;
          if (salesChannelEntityId) {
            hooks.assertFeature(channel);
            const platform = hooks.platformFor(channel);
            if (!platform) {
              throw new BadRequestException(
                'Website chat has no Sales Channels messaging entity',
              );
            }
            const entities = await tx.query(
              `SELECT e.id, e.channel, e.platform, e.name, e.username, ` +
                `e.phone, e.link, e."isActive", e."logoUrl" ` +
                `FROM "SalesChannelEntity" e ` +
                `WHERE e.tenant_id = $1 AND e.id = $2 LIMIT 1 FOR UPDATE`,
              [tenantId, salesChannelEntityId],
            );
            if (!entities.length) {
              throw new NotFoundException('Sales channel entity not found');
            }
            const entity = entities[0];
            if (entity.channel !== 'MESSAGING' || entity.platform !== platform) {
              throw new BadRequestException(
                `Selected entity is not a ${platform} messaging entity`,
              );
            }
            const clash = await tx.query(
              `SELECT conn.id, conn."displayName" ` +
                `FROM "InboxChannelConnection" conn ` +
                `WHERE conn.tenant_id = $1 ` +
                `AND conn."salesChannelEntityId" = $2 ` +
                `AND conn.status = 'CONNECTED' AND conn.id <> $3 ` +
                `ORDER BY conn.id ASC LIMIT 1`,
              [tenantId, salesChannelEntityId, connection.id],
            );
            if (clash.length && connection.status === 'CONNECTED') {
              throw new ConflictException(
                `That entity is already linked to connected account ` +
                  `${(clash[0].displayName as string | null) ?? clash[0].id}. ` +
                  `Pick or create another entity for this account.`,
              );
            }
            entityView = {
              id: entity.id as string,
              name: entity.name as string,
              platform: entity.platform as string | null,
              username: entity.username as string | null,
              phone: entity.phone as string | null,
              link: entity.link as string | null,
              isActive: entity.isActive as boolean,
              logoUrl: entity.logoUrl as string | null,
            };
          }
          const updated = await tx.query(
            `UPDATE "InboxChannelConnection" AS conn ` +
              `SET "salesChannelEntityId" = $3, "updatedAt" = ${NOW_UTC} ` +
              `WHERE conn.tenant_id = $1 AND conn.id = $2 ` +
              `RETURNING ${SAFE_CONNECTION_COLUMNS}`,
            [tenantId, connection.id, salesChannelEntityId],
          );
          return {
            channel,
            connection,
            updated: {
              ...mapSafeConnection(updated[0]),
              salesChannelEntity: entityView,
            },
          };
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** healMetaWebhookSubscriptions lastError stamp. */
  async stampConnectionLastError(
    tenantId: string,
    connectionId: string,
    lastError: string | null,
  ): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          const rows = await tx.query(
            `UPDATE "InboxChannelConnection" AS conn ` +
              `SET "lastError" = $3, "updatedAt" = ${NOW_UTC} ` +
              `WHERE conn.tenant_id = $1 AND conn.id = $2 RETURNING conn.id`,
            [tenantId, connectionId, lastError],
          );
          if (!rows.length) {
            throw coded(
              'P2025',
              'Record to update not found (InboxChannelConnection)',
            );
          }
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  async latestInboundExternalId(
    tenantId: string,
    conversationId: string,
  ): Promise<string | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT m."externalMessageId" FROM "InboxMessage" m ` +
            `WHERE m.tenant_id = $1 AND m."conversationId" = $2 ` +
            `AND m.direction = 'INBOUND' ` +
            `AND m."externalMessageId" IS NOT NULL ` +
            `ORDER BY m."createdAt" DESC, m.id DESC LIMIT 1`,
          [tenantId, conversationId],
        );
        return rows.length
          ? (rows[0].externalMessageId as string | null)
          : null;
      },
      READ_OPTIONS,
    );
  }

  /** Scalar conversation guard read (exact Prisma row). */
  async conversationGuard(
    tenantId: string,
    id: string,
    channel?: string,
  ): Promise<InboxConversationScalarRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${CONVERSATION_COLUMNS} FROM "InboxConversation" c ` +
            `WHERE c.tenant_id = $1 AND c.id = $2 ` +
            (channel ? `AND c.channel = $3 ` : ``) +
            `LIMIT 1`,
          channel ? [tenantId, id, channel] : [tenantId, id],
        );
        return rows.length ? mapConversation(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  /** postMessage connection status guard (status only). */
  async connectionStatus(
    tenantId: string,
    connectionId: string,
  ): Promise<{ status: string } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT conn.status FROM "InboxChannelConnection" conn ` +
            `WHERE conn.tenant_id = $1 AND conn.id = $2 LIMIT 1`,
          [tenantId, connectionId],
        );
        return rows.length ? { status: rows[0].status as string } : null;
      },
      READ_OPTIONS,
    );
  }

  /** resolveCustomerProfile: id, then linked phone, then primary. */
  async resolveCustomerProfile(
    tenantId: string,
    customerId: string | null,
    variants: string[],
  ): Promise<CustomerProfileRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        if (customerId) {
          const rows = await tx.query(
            `SELECT ${PROFILE_COLUMNS} FROM "CustomerProfile" p ` +
              `WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1`,
            [tenantId, customerId],
          );
          if (rows.length) return mapProfile(rows[0]);
        }
        if (!variants.length) return null;
        const linked = await tx.query(
          `SELECT ${PROFILE_COLUMNS} FROM "CustomerPhone" cp ` +
            `JOIN "CustomerProfile" p ON p.tenant_id = $1 ` +
            `AND p.id = cp."customerProfileId" ` +
            `WHERE cp.tenant_id = $1 AND cp.phone = ANY($2::text[]) ` +
            `ORDER BY cp.id ASC LIMIT 1`,
          [tenantId, variants],
        );
        if (linked.length) return mapProfile(linked[0]);
        const rows = await tx.query(
          `SELECT ${PROFILE_COLUMNS} FROM "CustomerProfile" p ` +
            `WHERE p.tenant_id = $1 AND p.phone = ANY($2::text[]) ` +
            `ORDER BY p.id ASC LIMIT 1`,
          [tenantId, variants],
        );
        return rows.length ? mapProfile(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  /** resolveQuote snapshot reads (inbox-message-content shape). */
  async resolveQuote(
    tenantId: string,
    opts: {
      conversationId: string;
      replyToMessageId?: string | null;
      publicMessage: boolean;
      senderLabel?: string | null;
    },
  ): Promise<{
    replyToMessageId?: string;
    quotedBody?: string;
    quotedDirection?: string;
    quotedSenderLabel?: string;
  }> {
    const id = opts.replyToMessageId?.trim();
    if (!id) return {};
    if (id.length > 100) {
      throw new BadRequestException('replyToMessageId is invalid');
    }
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const targets = await tx.query(
          `SELECT m.id, m.body, m.direction, m."senderUserId", ` +
            `(m."deletedAt" AT TIME ZONE 'UTC') AS "deletedAt" ` +
            `FROM "InboxMessage" m WHERE m.tenant_id = $1 ` +
            `AND m."conversationId" = $2 AND m.id = $3 LIMIT 1`,
          [tenantId, opts.conversationId, id],
        );
        if (!targets.length) {
          throw new BadRequestException('Quoted message not found');
        }
        const target = targets[0];
        if (target.deletedAt) {
          throw new BadRequestException('Deleted messages cannot be quoted');
        }
        if (opts.publicMessage && target.direction === 'INTERNAL_NOTE') {
          throw new BadRequestException(
            'Internal notes cannot be quoted in a reply',
          );
        }
        let quotedSenderLabel = opts.senderLabel ?? null;
        if (!quotedSenderLabel) {
          if (target.direction === 'INBOUND') {
            const convs = await tx.query(
              `SELECT c."customerName" FROM "InboxConversation" c ` +
                `WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
              [tenantId, opts.conversationId],
            );
            quotedSenderLabel =
              (convs[0]?.customerName as string | null) ?? 'Customer';
          } else if (target.senderUserId) {
            const authors = await tx.query(
              `SELECT u."firstName", u."lastName" FROM "User" u ` +
                `WHERE u.tenant_id = $1 AND u.id = $2 LIMIT 1`,
              [tenantId, target.senderUserId],
            );
            quotedSenderLabel = authors.length
              ? `${authors[0].firstName as string} ${authors[0].lastName as string}`.trim() ||
                'Staff'
              : 'Staff';
          } else {
            quotedSenderLabel = 'Store';
          }
        }
        return {
          replyToMessageId: target.id as string,
          quotedBody: (target.body as string).slice(0, 2000),
          quotedDirection: target.direction as string,
          quotedSenderLabel,
        };
      },
      READ_OPTIONS,
    );
  }

  // ── inbox.media-retention legs ─────────────────────────────

  /** One expire batch; exact SQL/predicate as the Prisma raw leg. */
  async expireMediaBatch(
    tenantId: string,
    cutoffIso: string,
    nowIso: string,
    cursor: string,
    limit: number,
  ): Promise<Array<{ id: string }>> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `UPDATE "InboxMessage"
           SET metadata = CASE
                 WHEN (metadata - 'attachment') = '{}'::jsonb THEN NULL
                 ELSE metadata - 'attachment'
               END,
               "mediaStatus" = 'EXPIRED',
               "mediaExpiredAt" = ($3::timestamptz AT TIME ZONE 'UTC'),
               "updatedAt" = ($3::timestamptz AT TIME ZONE 'UTC')
           WHERE tenant_id = $1::uuid
             AND "createdAt" < ($2::timestamptz AT TIME ZONE 'UTC')
             AND "mediaStatus" <> 'EXPIRED'
             AND jsonb_typeof(metadata -> 'attachment') = 'object'
             AND jsonb_typeof(metadata -> 'attachment' -> 'url') = 'string'
             AND id IN (
               SELECT id FROM "InboxMessage"
               WHERE tenant_id = $1::uuid
                 AND "createdAt" < ($2::timestamptz AT TIME ZONE 'UTC')
                 AND "mediaStatus" <> 'EXPIRED'
                 AND jsonb_typeof(metadata -> 'attachment') = 'object'
                 AND jsonb_typeof(metadata -> 'attachment' -> 'url') = 'string'
                 AND id > $4
               ORDER BY id ASC
               LIMIT $5
             )
           RETURNING id`,
          [tenantId, cutoffIso, nowIso, cursor, limit],
        );
        return rows as Array<{ id: string }>;
      },
      WRITE_OPTIONS,
    );
  }

  async mediaCandidatePage(
    tenantId: string,
    cutoffIso: string,
    cursorCreatedAt: string,
    cursorId: string,
    pageSize: number,
  ): Promise<ChatMediaCandidate[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) =>
        (await tx.query(MEDIA_CANDIDATE_SQL, [
          tenantId,
          cutoffIso,
          cursorCreatedAt,
          cursorId,
          pageSize,
        ])) as unknown as ChatMediaCandidate[],
      READ_OPTIONS,
    );
  }

  async mediaReferencedIds(
    tenantId: string,
    ids: string[],
    urls: string[],
    filenames: string[],
  ): Promise<Array<{ id: string }>> {
    return this.database.withTenant(
      tenantId,
      async (tx) =>
        (await tx.query(MEDIA_REFERENCED_SQL, [
          tenantId,
          ids,
          urls,
          filenames,
        ])) as Array<{ id: string }>,
      READ_OPTIONS,
    );
  }

  /** Media row delete; caller already deleted the objects. */
  async deleteMediaRow(tenantId: string, id: string): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        await tx.query(
          `DELETE FROM "Media" AS md WHERE md.tenant_id = $1 AND md.id = $2 ` +
            `RETURNING md.id`,
          [tenantId, id],
        );
      },
      WRITE_OPTIONS,
    );
  }

  async r2PublicBaseValue(tenantId: string): Promise<string | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT s.value FROM "SystemSetting" s ` +
            `WHERE s.tenant_id = $1 AND s.key = 'storage_r2_public_url' ` +
            `LIMIT 1`,
          [tenantId],
        );
        return rows.length ? (rows[0].value as string) : null;
      },
      READ_OPTIONS,
    );
  }
}
