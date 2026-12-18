import { randomUUID } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import {
  mapMessageRow,
  type InboxMessageRow,
} from './inbox-drizzle.repository';

/**
 * Packet35-C — inbox D-safe residue, thread-mutation subset
 * (Boss inbox D1-D8 still pending; design:
 * prisma-migration/INBOX-CLAIM-OUTBOX-DESIGN.md). Flag OFF,
 * fail-to-Prisma, no DDL, no send-behaviour change: NO
 * stuck-QUEUED sweep (D4), NO SENDING status (D5), NO
 * parts-shape change (D3), NO lease change (D1); claim/
 * outbox legs stay exactly as packet28/29 left them, and no
 * provider/token/OAuth leg is touched.
 *
 * Converted whole-operation legs under 'inbox.thread-mutate'
 * (coordinator registers key + env companions; cast until
 * then, unknown key fails to Prisma in prod):
 * - Staff edit/delete (InboxService) and visitor edit/delete
 *   (InboxChannelsService): message update + latest-preview
 *   refresh in ONE tx, conversation row locked first, guards
 *   (tenant, conversation, author/direction, not-deleted)
 *   re-checked in the UPDATE itself. Today: pre-reads, then
 *   update-by-id (no tenant predicate), then separate
 *   latest-read + preview update.
 * - visitorMarkRead whole: conversation guard + latest
 *   outbound + bounded status flip + watermark in one tx.
 *   The flip is bounded by the latest (createdAt,id) key, so
 *   an outbound landing mid-op is not marked READ unseen.
 * - updateVisitorProfile customerName update, handover
 *   internal assign update, markSeen local read stamp —
 *   tenant-scoped scalar updates (provider legs, where any,
 *   stay after/outside exactly as today).
 * - resolveConversation / visitorConversation scalar reads
 *   and visitorReact target read (no credential columns
 *   exist on these rows; providerContext's connection/token
 *   read stays Prisma).
 * - ensureWebsiteConnection (insert-or-return-existing,
 *   status NEVER flipped — deliberately not the setWebsite
 *   upsert) + startVisitorConversation conversation create.
 * - Channel profile-picture writes: connection metadata
 *   jsonb-merge stamp (today whole-metadata overwrite from
 *   a stale read) + entity logo conditional mirror, both
 *   tenant-scoped. The backfillTenant connection read stays
 *   Prisma: it selects accessTokenEnc (secret class).
 *
 * Pinned flag-ON divergences (golden-asserted): edit/delete
 * guard race throws coded P2025 instead of overwriting a
 * concurrently deleted/changed row; preview refresh is
 * atomic with the edit (no stale preview window);
 * visitorMarkRead watermark is monotonic (GREATEST — today
 * a later call with an older latest outbound moves it
 * backwards) and its status flip is key-bounded;
 * ensureWebsiteConnection does not bump updatedAt on the
 * existing row; profile-picture stamp merges jsonb instead
 * of overwriting stale metadata; tenant predicate added
 * where Prisma updated by id alone. Rollback = flag OFF.
 *
 * REFUSED here: postMessage/createVisitorMessage whole-op
 * (packet34 refusal stands: enqueue ordering / D4 crash
 * window, catalog resolve, dedupe heal), findByClient-
 * MessageId standalone (packet34 refusal), visitorCatalog-
 * Order + collectFromMessage (order/product/customer
 * domains, money-adjacent), OAuth/connect/disconnect/
 * saveConnection/listChannels/heal (credential rows),
 * sendReaction/latestInbound/providerContext (provider
 * send legs), internal support controller (operator
 * identity + WhatsApp thread start — own batch), media
 * retention sweep (storage-delete ordering — own batch),
 * reactToMessage local fallback (seam normally present;
 * recordReaction already dual-path packet34).
 *
 * Tenant isolation: withTenant GUC + FORCE RLS AND explicit
 * tenant_id = $1 on every statement. SQL-first parameterized
 * pure SQL on tx.query; TIMESTAMP(3) wall-as-UTC. No
 * external call inside any tx. Golden:
 * __tests__/packet35c-inbox-thread-mutate.golden.spec.ts.
 */

// Coordinator registers the key + env companions in the
// packet35 integration packet (not touched here).
const THREAD_MUTATE_KEY = 'inbox.thread-mutate' as ClosureKey;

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

/** 23505 -> P2002, 23503 -> P2003 (Prisma shapes); else raw. */
function rethrowMapped(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === 'P2025') throw err;
  if (code === '23505') {
    throw coded('P2002', 'Unique constraint failed (inbox thread-mutate)', err);
  }
  if (code === '23503') {
    throw coded(
      'P2003',
      'Foreign key constraint failed (inbox thread-mutate)',
      err,
    );
  }
  throw err;
}

export function inboxThreadMutate(
  repository: InboxThreadMutateDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
): { repository: InboxThreadMutateDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!flags.isClosureEnabled(THREAD_MUTATE_KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "inbox.thread-mutate" is enabled but DatabaseService ' +
        'is not wired into InboxModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

/** Selection keyed by a validated tenantId param. */
export function inboxThreadMutateFor(
  repository: InboxThreadMutateDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
  tenantId: string,
): { repository: InboxThreadMutateDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  if (!flags.isClosureEnabled(THREAD_MUTATE_KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "inbox.thread-mutate" is enabled but DatabaseService ' +
        'is not wired into InboxModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}
function toDateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

const MESSAGE_COLUMNS = [
  'm.tenant_id AS "tenantId"',
  'm.id',
  'm."conversationId"',
  'm.direction',
  'm.body',
  'm."senderUserId"',
  'm."replyToMessageId"',
  'm."quotedBody"',
  'm."quotedDirection"',
  'm."quotedSenderLabel"',
  'm."externalMessageId"',
  'm.status',
  'm.attempts',
  'm."lastError"',
  'm.metadata',
  'm."mediaStatus"',
  `(m."mediaExpiredAt" AT TIME ZONE 'UTC') AS "mediaExpiredAt"`,
  `(m."editedAt" AT TIME ZONE 'UTC') AS "editedAt"`,
  `(m."deletedAt" AT TIME ZONE 'UTC') AS "deletedAt"`,
  `(m."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(m."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

/** Scalar conversation shape (exact Prisma row, no includes). */
export interface InboxConversationScalarRow {
  tenantId: string;
  id: string;
  connectionId: string;
  channel: string;
  externalThreadId: string;
  customerId: string | null;
  customerName: string | null;
  customerPhone: string | null;
  status: string;
  assignedToUserId: string | null;
  unreadCount: number;
  lastMessageAt: Date | null;
  lastMessagePreview: string | null;
  firstResponseAt: Date | null;
  resolvedAt: Date | null;
  customerReadThroughAt: Date | null;
  staffReadThroughAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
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

function mapConversationScalar(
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

/** Safe connection shape (never credential/token/scopes). */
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

export class InboxThreadMutateDrizzleRepository {
  constructor(
    private readonly database: Pick<DatabaseService, 'withTenant'>,
  ) {}

  /**
   * Staff/visitor edit or soft-delete + preview refresh, one
   * tx. `authorGuard` is the exact ownership predicate the
   * service pre-checked: staff = senderUserId match +
   * direction <> INBOUND; visitor = direction = INBOUND.
   * Guard failure (concurrent delete/change) throws P2025.
   */
  async mutateMessage(
    tenantId: string,
    input: {
      conversationId: string;
      messageId: string;
      kind: 'edit' | 'delete';
      body: string;
      preview: string;
      authorGuard:
        | { kind: 'staff'; userId: string }
        | { kind: 'visitor' };
    },
  ): Promise<InboxMessageRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          // Lock the conversation first: preview refresh and
          // concurrent message-create conversation updates
          // serialise on this row.
          const conv = await tx.query(
            `SELECT c.id FROM "InboxConversation" c ` +
              `WHERE c.tenant_id = $1 AND c.id = $2 FOR UPDATE`,
            [tenantId, input.conversationId],
          );
          if (!conv.length) {
            throw coded(
              'P2025',
              'Record to update not found (InboxConversation)',
            );
          }
          const guard =
            input.authorGuard.kind === 'staff'
              ? `AND m.direction <> 'INBOUND' AND m."senderUserId" = $5 `
              : `AND m.direction = 'INBOUND' `;
          const params: unknown[] = [
            tenantId,
            input.conversationId,
            input.messageId,
            input.kind === 'edit' ? input.body : '',
          ];
          if (input.authorGuard.kind === 'staff') {
            params.push(input.authorGuard.userId);
          }
          const rows = await tx.query(
            `UPDATE "InboxMessage" AS m SET body = $4, ` +
              (input.kind === 'edit'
                ? `"editedAt" = ${NOW_UTC}, `
                : `"deletedAt" = ${NOW_UTC}, `) +
              `"updatedAt" = ${NOW_UTC} ` +
              `WHERE m.tenant_id = $1 AND m."conversationId" = $2 ` +
              `AND m.id = $3 AND m."deletedAt" IS NULL ${guard}` +
              `RETURNING ${MESSAGE_COLUMNS}`,
            params,
          );
          if (!rows.length) {
            throw coded(
              'P2025',
              'Record to update not found (InboxMessage)',
            );
          }
          await tx.query(
            `UPDATE "InboxConversation" AS c ` +
              `SET "lastMessagePreview" = $3, "updatedAt" = ${NOW_UTC} ` +
              `WHERE c.tenant_id = $1 AND c.id = $2 AND EXISTS (` +
              `SELECT 1 FROM (` +
              `SELECT mm.id FROM "InboxMessage" mm ` +
              `WHERE mm.tenant_id = $1 AND mm."conversationId" = $2 ` +
              `AND mm.direction <> 'INTERNAL_NOTE' ` +
              `ORDER BY mm."createdAt" DESC, mm.id DESC LIMIT 1` +
              `) latest WHERE latest.id = $4) ` +
              `RETURNING c.id`,
            [
              tenantId,
              input.conversationId,
              input.preview.slice(0, 200),
              input.messageId,
            ],
          );
          return mapMessageRow(rows[0]);
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** resolveConversation / visitorConversation scalar read. */
  async conversationScalar(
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
        return rows.length ? mapConversationScalar(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  /** visitorReact target read (visible directions only). */
  async visitorReactTarget(
    tenantId: string,
    conversationId: string,
    messageId: string,
  ): Promise<InboxMessageRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${MESSAGE_COLUMNS} FROM "InboxMessage" m ` +
            `WHERE m.tenant_id = $1 AND m."conversationId" = $2 ` +
            `AND m.id = $3 AND m.direction IN ('INBOUND', 'OUTBOUND') ` +
            `LIMIT 1`,
          [tenantId, conversationId, messageId],
        );
        return rows.length ? mapMessageRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  /** updateVisitorProfile name stamp. */
  async updateCustomerName(
    tenantId: string,
    conversationId: string,
    customerName: string,
  ): Promise<string | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          const rows = await tx.query(
            `UPDATE "InboxConversation" AS c ` +
              `SET "customerName" = $3, "updatedAt" = ${NOW_UTC} ` +
              `WHERE c.tenant_id = $1 AND c.id = $2 ` +
              `RETURNING c."customerName"`,
            [tenantId, conversationId, customerName],
          );
          if (!rows.length) {
            throw coded(
              'P2025',
              'Record to update not found (InboxConversation)',
            );
          }
          return rows[0].customerName as string | null;
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** Handover internal assign stamp. */
  async assignConversation(
    tenantId: string,
    conversationId: string,
    assignedToUserId: string | null,
  ): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          const rows = await tx.query(
            `UPDATE "InboxConversation" AS c ` +
              `SET "assignedToUserId" = $3, "updatedAt" = ${NOW_UTC} ` +
              `WHERE c.tenant_id = $1 AND c.id = $2 RETURNING c.id`,
            [tenantId, conversationId, assignedToUserId],
          );
          if (!rows.length) {
            throw coded(
              'P2025',
              'Record to update not found (InboxConversation)',
            );
          }
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** markSeen local stamp (provider seen stays after, service). */
  async markSeenWrite(
    tenantId: string,
    conversationId: string,
    now: Date,
  ): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          const rows = await tx.query(
            `UPDATE "InboxConversation" AS c ` +
              `SET "unreadCount" = 0, ` +
              `"staffReadThroughAt" = ($3::timestamptz AT TIME ZONE 'UTC'), ` +
              `"updatedAt" = ${NOW_UTC} ` +
              `WHERE c.tenant_id = $1 AND c.id = $2 RETURNING c.id`,
            [tenantId, conversationId, now],
          );
          if (!rows.length) {
            throw coded(
              'P2025',
              'Record to update not found (InboxConversation)',
            );
          }
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * visitorMarkRead whole-op. Returns the latest outbound
   * key for the publish cursor (null when none), exactly the
   * value the Prisma path publishes.
   */
  async visitorMarkRead(
    tenantId: string,
    conversationId: string,
  ): Promise<{ id: string; createdAt: Date } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          const conv = await tx.query(
            `SELECT c.id FROM "InboxConversation" c ` +
              `WHERE c.tenant_id = $1 AND c.id = $2 ` +
              `AND c.channel = 'WEBSITE' FOR UPDATE`,
            [tenantId, conversationId],
          );
          if (!conv.length) {
            throw new NotFoundException('Conversation not found');
          }
          const latestRows = await tx.query(
            `SELECT m.id, (m."createdAt" AT TIME ZONE 'UTC') AS "createdAt" ` +
              `FROM "InboxMessage" m ` +
              `WHERE m.tenant_id = $1 AND m."conversationId" = $2 ` +
              `AND m.direction = 'OUTBOUND' ` +
              `ORDER BY m."createdAt" DESC, m.id DESC LIMIT 1`,
            [tenantId, conversationId],
          );
          const latest = latestRows.length
            ? {
                id: latestRows[0].id as string,
                createdAt: toDate(latestRows[0].createdAt),
              }
            : null;
          if (latest) {
            await tx.query(
              `UPDATE "InboxMessage" AS m SET status = 'READ', ` +
                `"updatedAt" = ${NOW_UTC} ` +
                `WHERE m.tenant_id = $1 AND m."conversationId" = $2 ` +
                `AND m.direction = 'OUTBOUND' ` +
                `AND m.status IN ('SENT', 'DELIVERED') ` +
                `AND (m."createdAt", m.id) <= ` +
                `(($3::timestamptz AT TIME ZONE 'UTC'), $4) ` +
                `RETURNING m.id`,
              [tenantId, conversationId, latest.createdAt, latest.id],
            );
          }
          await tx.query(
            `UPDATE "InboxConversation" AS c SET ` +
              `"customerReadThroughAt" = GREATEST(` +
              `c."customerReadThroughAt", ` +
              `COALESCE($3::timestamptz AT TIME ZONE 'UTC', ${NOW_UTC})), ` +
              `"updatedAt" = ${NOW_UTC} ` +
              `WHERE c.tenant_id = $1 AND c.id = $2 RETURNING c.id`,
            [tenantId, conversationId, latest?.createdAt ?? null],
          );
          return latest;
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * ensureWebsiteConnection: insert-or-return-existing.
   * Status/displayName of an existing row are NEVER touched
   * (Prisma update:{} semantics), unlike setWebsite's upsert.
   */
  async ensureWebsiteConnection(tenantId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          const inserted = await tx.query(
            `INSERT INTO "InboxChannelConnection" AS conn ` +
              `(tenant_id, id, channel, status, "externalAccountId", ` +
              `"displayName", "connectedAt", "createdAt", "updatedAt") ` +
              `VALUES ($1, $2, 'WEBSITE', 'CONNECTED', 'website', ` +
              `'Website chat', ${NOW_UTC}, ${NOW_UTC}, ${NOW_UTC}) ` +
              `ON CONFLICT (tenant_id, channel, "externalAccountId") ` +
              `DO NOTHING RETURNING ${SAFE_CONNECTION_COLUMNS}`,
            [tenantId, randomUUID()],
          );
          if (inserted.length) return mapSafeConnection(inserted[0]);
          const existing = await tx.query(
            `SELECT ${SAFE_CONNECTION_COLUMNS} ` +
              `FROM "InboxChannelConnection" conn ` +
              `WHERE conn.tenant_id = $1 AND conn.channel = 'WEBSITE' ` +
              `AND conn."externalAccountId" = 'website' LIMIT 1`,
            [tenantId],
          );
          if (!existing.length) {
            throw coded(
              'P2025',
              'Record to update not found (InboxChannelConnection)',
            );
          }
          return mapSafeConnection(existing[0]);
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** startVisitorConversation conversation create. */
  async createVisitorConversation(
    tenantId: string,
    input: {
      connectionId: string;
      externalThreadId: string;
      customerId: string | null;
      customerName: string | null;
      customerPhone: string;
    },
  ): Promise<InboxConversationScalarRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          const rows = await tx.query(
            `INSERT INTO "InboxConversation" AS c ` +
              `(tenant_id, id, "connectionId", channel, "externalThreadId", ` +
              `"customerId", "customerName", "customerPhone", status, ` +
              `"unreadCount", "createdAt", "updatedAt") ` +
              `VALUES ($1, $2, $3, 'WEBSITE', $4, $5, $6, $7, 'OPEN', 0, ` +
              `${NOW_UTC}, ${NOW_UTC}) RETURNING ${CONVERSATION_COLUMNS}`,
            [
              tenantId,
              randomUUID(),
              input.connectionId,
              input.externalThreadId,
              input.customerId,
              input.customerName,
              input.customerPhone,
            ],
          );
          return mapConversationScalar(rows[0]);
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** Profile-picture stamp: jsonb merge, never stale overwrite. */
  async stampProfilePicture(
    tenantId: string,
    connectionId: string,
    url: string,
    fetchedAtIso: string,
  ): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          const rows = await tx.query(
            `UPDATE "InboxChannelConnection" AS conn SET metadata = ` +
              `(CASE WHEN jsonb_typeof(conn.metadata) = 'object' ` +
              `THEN conn.metadata ELSE '{}'::jsonb END) || ` +
              `jsonb_build_object('profilePictureUrl', $3::text, ` +
              `'profilePictureFetchedAt', $4::text), ` +
              `"updatedAt" = ${NOW_UTC} ` +
              `WHERE conn.tenant_id = $1 AND conn.id = $2 ` +
              `RETURNING conn.id`,
            [tenantId, connectionId, url, fetchedAtIso],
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

  /** Entity logo mirror: only empty/previous-provider logo. */
  async applyEntityLogo(
    tenantId: string,
    entityId: string,
    url: string,
    previousUrl?: string | null,
  ): Promise<number> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          const rows = await tx.query(
            `UPDATE "SalesChannelEntity" AS e ` +
              `SET "logoUrl" = $3, "updatedAt" = ${NOW_UTC} ` +
              `WHERE e.tenant_id = $1 AND e.id = $2 AND (` +
              `e."logoUrl" IS NULL OR e."logoUrl" = '' ` +
              `OR ($4::text IS NOT NULL AND e."logoUrl" = $4)) ` +
              `RETURNING e.id`,
            [tenantId, entityId, url, previousUrl ?? null],
          );
          return rows.length;
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }
}
