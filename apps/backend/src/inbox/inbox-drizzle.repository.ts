import { randomUUID } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { TenantTx } from '../database/database.types';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import type { ResponseTimeStats } from './response-time-stats';

/**
 * Drizzle read path for the Unified Inbox (packet10, dual-path
 * flag-off, products pattern). Packet10 covered the SAFE
 * pure-read cluster — 35 Prisma sites. Packet14 extends the
 * SAME 'inbox.reads' closure by 30 sites (65 total): the
 * customerSummary cluster (9, Decimal ::text) plus standalone
 * validation/existence/display reads that today run as
 * separate non-transactional Prisma queries before a write
 * (assignee/conversation/message/tag/saved-reply/auto-reply/
 * entity guards, messageReactions, single-message sender
 * names, websiteChatEnabled status-only, visitorOwnMessage,
 * lookupKnownVisitor identity lookup). Converting only the
 * read preserves today's race/atomicity exactly: no
 * transaction spans read+write on the Prisma path either, no
 * secret columns are selected, and no claim/lease/dedupe
 * (exactly-once) read is touched. Writes/sends themselves
 * stay Prisma. Packet10 list:
 * - InboxService.overview: 3 groupBy + aggregate + 4 counts.
 * - InboxService.listConversations: entity + connection
 *   validation reads, count, keyset list (tags + connection +
 *   entity include), and the response-time SQL aggregate
 *   (response-time-stats.ts semantics, re-bound as $n params).
 * - InboxService.getConversation: conversation (+tags/connection
 *   include), newest-200 thread messages, message count.
 * - InboxService.listMessages: conversation existence + the
 *   no-channels-service fallback thread page.
 * - attachReactions (1) + attachSenderNames (2: staff names,
 *   conversation customer names) for the flipped pages.
 * - staffName, listTags, listSavedReplies, listAutoReplyRules,
 *   staffCandidates user rows, staffPerformance (groupBy + the
 *   first-response raw aggregate + user names).
 * - InboxChannelsService.listEntities (entities + linked
 *   connections), messagePage (keyset page + reactions +
 *   read watermarks), messagesAfter (durable resume/delta page
 *   + reactions), stampAttachmentStatus media-existence lookup.
 *
 * EXCLUSIONS — deliberately NOT converted, stay on Prisma:
 * - Every write, send, webhook ingest, OAuth/connect flow and
 *   every read that feeds a send/provider/exactly-once decision
 *   (postMessage + catalog resolve, attemptSend/messagingWindow/
 *   buildSendParts/latestInbound, auto-reply matching, ingest
 *   dedupe/conversationByThread/findByClientMessageId,
 *   startConversation reuse, collectFromMessage writes +
 *   verify lookups, visitor-token resolution, connectIntent/
 *   resolveEntityForAccount/link/disconnect connection rows).
 *   Packet14 guard reads above are existence/display only.
 * - listChannels / connectIntent: the connection rows feed
 *   webhook-heal + profile-picture backfill, which consume the
 *   encrypted provider token. This repository NEVER selects
 *   credentialRef / accessTokenEnc / refreshTokenEnc / scopes,
 *   so those reads cannot flip here; they flipped only as
 *   presence probes (connectIntent packet61-C, listChannels
 *   view packet66-C) with heal/backfill secret legs staying
 *   Prisma. (websiteChatEnabled flipped packet14
 *   selecting status ONLY.)
 * - resolveCustomerProfile's collect caller stays Prisma
 *   (packet14 flips the same 3 profile queries only inside
 *   customerSummaryRows) and the dashboard's
 *   fetchResponseTimeStats caller stays Prisma (dashboard
 *   module, outside inbox).
 * - Visitor-token conversation resolution, internal/support
 *   controller, media retention sweeps, events/presence.
 *
 * Why parameterized pure SQL on tx.query (Boss SQL-first,
 * DECISIONS/PLAN-v3 §1.5): $1-placeholder SQL is the shared
 * truth a future Rust/SQLx service reuses verbatim, and it
 * gives exact control over the shape traps: tenant_id (uuid)
 * -> tenantId, UserProfile -> the "User" table, TIMESTAMP(3)
 * without time zone (`AT TIME ZONE 'UTC'` reproduces Prisma's
 * wall-time-as-UTC reading on any host TZ; bound instants use
 * ($n::timestamptz AT TIME ZONE 'UTC')), JSONB metadata
 * passthrough, text[] triggerKeywords, and parent-first
 * bounded child queries (= ANY($ids), never a relational
 * deep join / deep-OFFSET JSON trap, never N+1).
 *
 * Pagination is keyset exactly as today — no OFFSET is
 * introduced anywhere: conversation list cursors
 * (updatedAt/createdAt/unreadCount + id tiebreaker),
 * messagePage (createdAt,id) descending, messagesAfter
 * strictly-after (createdAt,id) ascending (the delta/resume
 * cursor: strictly greater, so a reconnecting client neither
 * replays the cursor row nor skips same-timestamp rows with
 * greater ids). Cursor envelopes stay in the services,
 * shared by both paths; only the decoded key crosses here.
 *
 * Filter semantics mirror the Prisma where-builder, with one
 * deliberate literal-match deviation (products/media
 * precedent): search contains is ILIKE/LIKE with %, _ and \
 * escaped (ESCAPE '\') so a term can never widen the match —
 * Prisma's contains leaves %/_ as LIKE wildcards today.
 * Case-sensitive contains (customerPhone, externalThreadId)
 * stays LIKE; insensitive stays ILIKE; tag-name equals-
 * insensitive is an escaped exact ILIKE. Deliberate
 * stabilisations inside previously-unspecified Prisma order:
 * overview byConnection by connectionId (NULLS LAST),
 * staffPerformance counts by (assignedToUserId,status),
 * conversation tags by tagId, reactions by (createdAt,id)
 * (messagePage already specified that; attachReactions only
 * createdAt), listEntities connections by id, sender-name
 * lookups are keyed maps (order-free). List/thread orderings
 * keep the exact Prisma keys + id tiebreakers.
 *
 * Tenant isolation is defence-in-depth: withTenant sets the
 * tx-local app.tenant_id GUC (RLS FORCE + tenant_isolation
 * policy) AND every query/subquery/join carries an explicit
 * tenant_id = $1 predicate, so a cross-tenant tag/connection/
 * entity/reaction can never surface through an include (a
 * corrupt cross-tenant FK target reads as null/empty, as it
 * does under Prisma + RLS). tenantId must come from
 * requireTenantId() (validated request context), never from
 * request input.
 *
 * Failure contract: errors surface to the caller (the one
 * exception is stampAttachmentStatus, whose best-effort
 * catch already exists on the Prisma path and is preserved
 * around the flipped lookup). No silent fallback to Prisma
 * on a Drizzle error — flipping 'inbox.reads' off is the
 * rollback. Selection lives in the services via
 * ClosureFlagsService; this repository is flag-agnostic.
 * Golden/equivalence proof (DEC-22) is owed before
 * 'inbox.reads' is enabled anywhere; flag-off is the
 * containment until then.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

function codedErrorInbox(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

/** 23505 -> P2002, 23503 -> P2003 (Prisma shapes); else raw. */
function rethrowMappedInbox(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === 'P2025') throw err;
  if (code === '23505') {
    throw codedErrorInbox('P2002', 'Unique constraint failed (inbox)', err);
  }
  if (code === '23503') {
    throw codedErrorInbox('P2003', 'Foreign key constraint failed (inbox)', err);
  }
  throw err;
}

// Coordinator registers 'inbox.writes' + env companions in the
// packet19 integration packet (not touched here; cast goes away
// then) — until registered, production warns + fails to Prisma
// and dev/test throw on the unknown key.
const INBOX_WRITES_KEY = 'inbox.writes' as ClosureKey;

export function inboxDrizzleWrite(
  repository: InboxDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
): { repository: InboxDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!flags.isClosureEnabled(INBOX_WRITES_KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "inbox.writes" is enabled but DatabaseService ' +
        'is not wired into InboxModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

/** Write selection keyed by a validated tenantId param (audit). */
export function inboxDrizzleWriteFor(
  repository: InboxDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
  tenantId: string,
): { repository: InboxDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  if (!flags.isClosureEnabled(INBOX_WRITES_KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "inbox.writes" is enabled but DatabaseService ' +
        'is not wired into InboxModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

type Tx = Pick<TenantTx, 'query'>;

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}
function toDateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

/** Escape LIKE/ILIKE metacharacters so search matches literally. */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * Dual-path selection shared by InboxService +
 * InboxChannelsService (products pattern): the closure-flag
 * system is the only enable path — 'inbox.reads' via
 * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_INBOX_READS (+ optional
 * tenant cohort), gated by DRIZZLE_DATABASE_ENABLED.
 * Anything else is the Prisma path. Enabled but no
 * DatabaseService wired throws instead of silently serving
 * Prisma. The registry entry + env companions land in the
 * packet10 integration packet (not touched here); the cast
 * below goes away then. Defaults off until then.
 */
export function inboxDrizzleRead(
  repository: InboxDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
): { repository: InboxDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled('inbox.reads' as ClosureKey, tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "inbox.reads" is enabled but DatabaseService ' +
        'is not wired into InboxModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

/**
 * Selection for inbox reads whose tenantId arrives as a
 * validated parameter (domain/context resolution upstream,
 * e.g. websiteChatEnabled, messageReactions) rather than the
 * ambient request context. Same flag, cohort checked against
 * THAT tenant; never call with request-supplied tenant input.
 */
export function inboxDrizzleReadFor(
  repository: InboxDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
  tenantId: string,
): { repository: InboxDrizzleRepository; tenantId: string } | null {
  if (!flags?.isClosureEnabled('inbox.reads' as ClosureKey, tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "inbox.reads" is enabled but DatabaseService ' +
        'is not wired into InboxModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

// ── Row shapes (Prisma model order) ─────────────────────────────

export interface InboxTagRow {
  tenantId: string;
  id: string;
  name: string;
  color: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface InboxConversationRow {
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
  tags: Array<{
    tenantId: string;
    conversationId: string;
    tagId: string;
    createdAt: Date;
    tag: InboxTagRow | null;
  }>;
  connection: {
    id: string;
    channel: string;
    displayName: string | null;
    externalAccountId: string | null;
    status: string;
    salesChannelEntityId: string | null;
    salesChannelEntity: {
      id: string;
      name: string;
      platform: string | null;
      username: string | null;
      phone: string | null;
    } | null;
  } | null;
}

export interface InboxMessageRow {
  tenantId: string;
  id: string;
  conversationId: string;
  direction: string;
  body: string;
  senderUserId: string | null;
  replyToMessageId: string | null;
  quotedBody: string | null;
  quotedDirection: string | null;
  quotedSenderLabel: string | null;
  externalMessageId: string | null;
  status: string;
  attempts: number;
  lastError: string | null;
  metadata: unknown;
  mediaStatus: string;
  mediaExpiredAt: Date | null;
  editedAt: Date | null;
  deletedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface InboxReactionRow {
  messageId?: string;
  emoji: string;
  actorType: string;
  actorKey: string;
  actorUserId: string | null;
}

/**
 * Conversation-list filter plan, normalised + validated by
 * InboxService identically for both paths (channel/status/
 * queue/sort allowlists, date parsing, cursor decoding)
 * before selection; everything DB-shaped is resolved here.
 */
export interface ConversationListPlan {
  channel?: string;
  entityId?: string;
  connectionId?: string;
  status?: string;
  statusIn?: string[];
  assignedToUserId?: string | null;
  unread?: 'gt0' | 'zero';
  tagId?: string;
  tagName?: string;
  activityFrom?: Date;
  activityTo?: Date;
  customerState?: 'matched' | 'unmatched';
  orderState?: 'has_orders' | 'no_orders';
  search?: string;
  sort: 'newest' | 'oldest' | 'unread' | 'waiting';
  cursor?: { at: Date; id: string; unreadCount: number };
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

/** Connection select of the list/detail include, prefixed conn__. */
const CONNECTION_COLUMNS = [
  'conn.id AS "conn__id"',
  'conn.channel AS "conn__channel"',
  'conn."displayName" AS "conn__displayName"',
  'conn."externalAccountId" AS "conn__externalAccountId"',
  'conn.status AS "conn__status"',
  'conn."salesChannelEntityId" AS "conn__salesChannelEntityId"',
  'ent.id AS "ent__id"',
  'ent.name AS "ent__name"',
  'ent.platform AS "ent__platform"',
  'ent.username AS "ent__username"',
  'ent.phone AS "ent__phone"',
].join(', ');

const CONNECTION_JOINS =
  'LEFT JOIN "InboxChannelConnection" conn ' +
  'ON conn.tenant_id = $1 AND conn.id = c."connectionId" ' +
  'LEFT JOIN "SalesChannelEntity" ent ' +
  'ON ent.tenant_id = $1 AND ent.id = conn."salesChannelEntityId" ';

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


const TAG_COLUMNS = [
  't.tenant_id AS "tag__tenantId"',
  't.id AS "tag__id"',
  't.name AS "tag__name"',
  't.color AS "tag__color"',
  `(t."createdAt" AT TIME ZONE 'UTC') AS "tag__createdAt"`,
  `(t."updatedAt" AT TIME ZONE 'UTC') AS "tag__updatedAt"`,
].join(', ');

function mapTagRow(row: Record<string, unknown>): InboxTagRow {
  return {
    tenantId: row.tag__tenantId as string,
    id: row.tag__id as string,
    name: row.tag__name as string,
    color: row.tag__color as string,
    createdAt: toDate(row.tag__createdAt),
    updatedAt: toDate(row.tag__updatedAt),
  };
}

const SAVED_REPLY_COLUMNS = [
  's.tenant_id AS "tenantId"',
  's.id',
  's.title',
  's.body',
  's.channel',
  's."isActive"',
  's."createdByUserId"',
  `(s."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(s."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

function mapSavedReplyRow(row: Record<string, unknown>) {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    title: row.title as string,
    body: row.body as string,
    channel: row.channel as string | null,
    isActive: row.isActive as boolean,
    createdByUserId: row.createdByUserId as string | null,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

const AUTO_REPLY_COLUMNS = [
  'a.tenant_id AS "tenantId"',
  'a.id',
  'a.name',
  'a."triggerKeywords"',
  'a."replyBody"',
  'a.channel',
  'a."isEnabled"',
  `(a."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(a."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

function mapAutoReplyRow(row: Record<string, unknown>) {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    name: row.name as string,
    triggerKeywords: (row.triggerKeywords as string[]) ?? [],
    replyBody: row.replyBody as string,
    channel: row.channel as string | null,
    isEnabled: row.isEnabled as boolean,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

const ENTITY_COLUMNS = [
  'e.tenant_id AS "tenantId"',
  'e.id',
  'e.channel',
  'e.platform',
  'e.name',
  'e.username',
  'e.link',
  'e.phone',
  'e.address',
  'e.note',
  'e."logoUrl"',
  'e.icon',
  'e."isActive"',
  'e."sortOrder"',
  `(e."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(e."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

function mapEntityRow(row: Record<string, unknown>) {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    channel: row.channel as string,
    platform: row.platform as string | null,
    name: row.name as string,
    username: row.username as string | null,
    link: row.link as string | null,
    phone: row.phone as string | null,
    address: row.address as string | null,
    note: row.note as string | null,
    logoUrl: row.logoUrl as string | null,
    icon: row.icon as string | null,
    isActive: row.isActive as boolean,
    sortOrder: row.sortOrder as number,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

/** Connection columns WITHOUT credential/token/scopes (never selected). */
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

function mapSafeConnectionRow(row: Record<string, unknown>) {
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

/** Map one raw conversation row (tags attached separately). */
export function mapConversationRow(
  row: Record<string, unknown>,
): Omit<InboxConversationRow, 'tags'> {
  const hasConn = row.conn__id !== null && row.conn__id !== undefined;
  const hasEnt = row.ent__id !== null && row.ent__id !== undefined;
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
    connection: hasConn
      ? {
          id: row.conn__id as string,
          channel: row.conn__channel as string,
          displayName: row.conn__displayName as string | null,
          externalAccountId: row.conn__externalAccountId as string | null,
          status: row.conn__status as string,
          salesChannelEntityId: row.conn__salesChannelEntityId as
            | string
            | null,
          salesChannelEntity: hasEnt
            ? {
                id: row.ent__id as string,
                name: row.ent__name as string,
                platform: row.ent__platform as string | null,
                username: row.ent__username as string | null,
                phone: row.ent__phone as string | null,
              }
            : null,
        }
      : null,
  };
}

/** Map one raw message row to the exact Prisma message shape. */
export function mapMessageRow(
  row: Record<string, unknown>,
): InboxMessageRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    conversationId: row.conversationId as string,
    direction: row.direction as string,
    body: row.body as string,
    senderUserId: row.senderUserId as string | null,
    replyToMessageId: row.replyToMessageId as string | null,
    quotedBody: row.quotedBody as string | null,
    quotedDirection: row.quotedDirection as string | null,
    quotedSenderLabel: row.quotedSenderLabel as string | null,
    externalMessageId: row.externalMessageId as string | null,
    status: row.status as string,
    attempts: row.attempts as number,
    lastError: row.lastError as string | null,
    metadata: row.metadata ?? null,
    mediaStatus: row.mediaStatus as string,
    mediaExpiredAt: toDateOrNull(row.mediaExpiredAt),
    editedAt: toDateOrNull(row.editedAt),
    deletedAt: toDateOrNull(row.deletedAt),
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

export class InboxDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Overview aggregates in the exact Prisma groupBy/count shapes. */
  async overview(tenantId: string, currentUserId?: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const byStatusRows = await tx.query(
          'SELECT c.status, count(*)::text AS total ' +
            'FROM "InboxConversation" c WHERE c.tenant_id = $1 ' +
            'GROUP BY c.status ORDER BY c.status ASC',
          [tenantId],
        );
        const byChannelRows = await tx.query(
          'SELECT c.channel, count(*)::text AS total ' +
            'FROM "InboxConversation" c WHERE c.tenant_id = $1 ' +
            'GROUP BY c.channel ORDER BY c.channel ASC',
          [tenantId],
        );
        const byConnectionRows = await tx.query(
          'SELECT c."connectionId", count(*)::text AS total, ' +
            'sum(c."unreadCount")::text AS "unreadSum" ' +
            'FROM "InboxConversation" c WHERE c.tenant_id = $1 ' +
            'GROUP BY c."connectionId" ' +
            'ORDER BY c."connectionId" ASC NULLS LAST',
          [tenantId],
        );
        const unreadRows = await tx.query(
          'SELECT sum(c."unreadCount")::text AS "unreadSum" ' +
            'FROM "InboxConversation" c WHERE c.tenant_id = $1',
          [tenantId],
        );
        const countWhere = async (
          extra: string,
          params: unknown[],
        ): Promise<number> => {
          const rows = await tx.query(
            'SELECT count(*)::text AS total FROM "InboxConversation" c ' +
              `WHERE c.tenant_id = $1 AND ${extra}`,
            params,
          );
          return Number(rows[0]?.total ?? 0);
        };
        const awaitingReply = await countWhere(
          `c.status IN ($2, $3) AND c."unreadCount" > $4`,
          [tenantId, 'OPEN', 'PENDING', 0],
        );
        const unassigned = await countWhere(
          `c.status IN ($2, $3) AND c."assignedToUserId" IS NULL`,
          [tenantId, 'OPEN', 'PENDING'],
        );
        const unreadConversations = await countWhere(
          `c."unreadCount" > $2`,
          [tenantId, 0],
        );
        const mine = currentUserId
          ? await countWhere(
              `c."assignedToUserId" = $2 AND c.status IN ($3, $4)`,
              [tenantId, currentUserId, 'OPEN', 'PENDING'],
            )
          : 0;
        return {
          byStatusRows: byStatusRows.map((r) => ({
            status: r.status as string,
            _count: { _all: Number(r.total ?? 0) },
          })),
          byChannelRows: byChannelRows.map((r) => ({
            channel: r.channel as string,
            _count: { _all: Number(r.total ?? 0) },
          })),
          byConnectionRows: byConnectionRows.map((r) => ({
            connectionId: r.connectionId as string | null,
            _count: { _all: Number(r.total ?? 0) },
            _sum: {
              unreadCount:
                r.unreadSum === null || r.unreadSum === undefined
                  ? null
                  : Number(r.unreadSum),
            },
          })),
          unread: {
            _sum: {
              unreadCount:
                unreadRows[0]?.unreadSum === null ||
                unreadRows[0]?.unreadSum === undefined
                  ? null
                  : Number(unreadRows[0].unreadSum),
            },
          },
          awaitingReply,
          unassigned,
          unreadConversations,
          mine,
        };
      },
      READ_OPTIONS,
    );
  }

  /** Entity validation read for listConversations (channel/platform). */
  async entityForList(tenantId: string, entityId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT e.id, e.channel, e.platform ' +
            'FROM "SalesChannelEntity" e ' +
            'WHERE e.tenant_id = $1 AND e.id = $2 LIMIT 1',
          [tenantId, entityId],
        );
        return rows.length
          ? {
              id: rows[0].id as string,
              channel: rows[0].channel as string,
              platform: rows[0].platform as string | null,
            }
          : null;
      },
      READ_OPTIONS,
    );
  }

  /** Connection validation read for listConversations (id/channel). */
  async connectionForList(tenantId: string, connectionId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT conn.id, conn.channel ' +
            'FROM "InboxChannelConnection" conn ' +
            'WHERE conn.tenant_id = $1 AND conn.id = $2 LIMIT 1',
          [tenantId, connectionId],
        );
        return rows.length
          ? {
              id: rows[0].id as string,
              channel: rows[0].channel as string,
            }
          : null;
      },
      READ_OPTIONS,
    );
  }

  /** Parent-first tag attach for a bounded conversation id set. */
  private async attachTags(
    tx: Tx,
    tenantId: string,
    rows: Array<Omit<InboxConversationRow, 'tags'>>,
  ): Promise<InboxConversationRow[]> {
    const byConversation = new Map<
      string,
      InboxConversationRow['tags']
    >();
    if (rows.length > 0) {
      const tagRows = await tx.query(
        'SELECT ct.tenant_id AS "tenantId", ct."conversationId", ' +
          'ct."tagId", ' +
          `(ct."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
          't.tenant_id AS "tag__tenantId", t.id AS "tag__id", ' +
          't.name AS "tag__name", t.color AS "tag__color", ' +
          `(t."createdAt" AT TIME ZONE 'UTC') AS "tag__createdAt", ` +
          `(t."updatedAt" AT TIME ZONE 'UTC') AS "tag__updatedAt" ` +
          'FROM "InboxConversationTag" ct ' +
          'LEFT JOIN "InboxTag" t ' +
          'ON t.tenant_id = $1 AND t.id = ct."tagId" ' +
          'WHERE ct.tenant_id = $1 ' +
          'AND ct."conversationId" = ANY($2::text[]) ' +
          'ORDER BY ct."conversationId" ASC, ct."tagId" ASC',
        [tenantId, rows.map((r) => r.id)],
      );
      for (const r of tagRows) {
        const hasTag = r.tag__id !== null && r.tag__id !== undefined;
        const link = {
          tenantId: r.tenantId as string,
          conversationId: r.conversationId as string,
          tagId: r.tagId as string,
          createdAt: toDate(r.createdAt),
          tag: hasTag
            ? {
                tenantId: r.tag__tenantId as string,
                id: r.tag__id as string,
                name: r.tag__name as string,
                color: r.tag__color as string,
                createdAt: toDate(r.tag__createdAt),
                updatedAt: toDate(r.tag__updatedAt),
              }
            : null,
        };
        const list = byConversation.get(link.conversationId) ?? [];
        list.push(link);
        byConversation.set(link.conversationId, list);
      }
    }
    return rows.map((row) => ({
      ...row,
      tags: byConversation.get(row.id) ?? [],
    }));
  }

  /**
   * Keyset conversation list + total in one read-only tenant
   * transaction. Returns limit+1 rows exactly as the Prisma
   * take: limit+1 (service slices + encodes nextCursor).
   * Total is over the filters WITHOUT the cursor, as today.
   */
  async listConversations(
    tenantId: string,
    plan: ConversationListPlan,
    limit: number,
  ): Promise<{ rows: InboxConversationRow[]; total: number }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const bind = (value: unknown): string => {
          params.push(value);
          return `$${params.length}`;
        };
        const where = ['c.tenant_id = $1'];
        if (plan.channel) where.push(`c.channel = ${bind(plan.channel)}`);
        if (plan.entityId) {
          where.push(
            'EXISTS (SELECT 1 FROM "InboxChannelConnection" conn2 ' +
              'WHERE conn2.tenant_id = $1 AND conn2.id = c."connectionId" ' +
              `AND conn2."salesChannelEntityId" = ${bind(plan.entityId)})`,
          );
        }
        if (plan.connectionId) {
          where.push(`c."connectionId" = ${bind(plan.connectionId)}`);
        }
        if (plan.status) where.push(`c.status = ${bind(plan.status)}`);
        if (plan.statusIn?.length) {
          const marks = plan.statusIn.map((s) => bind(s)).join(', ');
          where.push(`c.status IN (${marks})`);
        }
        if (plan.assignedToUserId !== undefined) {
          where.push(
            plan.assignedToUserId === null
              ? 'c."assignedToUserId" IS NULL'
              : `c."assignedToUserId" = ${bind(plan.assignedToUserId)}`,
          );
        }
        if (plan.unread === 'gt0') {
          where.push(`c."unreadCount" > ${bind(0)}`);
        } else if (plan.unread === 'zero') {
          where.push(`c."unreadCount" = ${bind(0)}`);
        }
        if (plan.tagId) {
          where.push(
            'EXISTS (SELECT 1 FROM "InboxConversationTag" ct ' +
              'WHERE ct.tenant_id = $1 AND ct."conversationId" = c.id ' +
              `AND ct."tagId" = ${bind(plan.tagId)})`,
          );
        } else if (plan.tagName) {
          where.push(
            'EXISTS (SELECT 1 FROM "InboxConversationTag" ct ' +
              'JOIN "InboxTag" t ON t.tenant_id = $1 AND t.id = ct."tagId" ' +
              'WHERE ct.tenant_id = $1 AND ct."conversationId" = c.id ' +
              `AND t.name ILIKE ${bind(escapeLikePattern(plan.tagName))} ESCAPE '\\')`,
          );
        }
        if (plan.activityFrom) {
          where.push(
            `c."lastMessageAt" >= (${bind(plan.activityFrom.toISOString())}::timestamptz AT TIME ZONE 'UTC')`,
          );
        }
        if (plan.activityTo) {
          where.push(
            `c."lastMessageAt" < (${bind(plan.activityTo.toISOString())}::timestamptz AT TIME ZONE 'UTC')`,
          );
        }
        if (plan.customerState === 'matched') {
          where.push('c."customerId" IS NOT NULL');
        } else if (plan.customerState === 'unmatched') {
          where.push('c."customerId" IS NULL');
        }
        if (plan.orderState === 'has_orders') {
          where.push(
            'EXISTS (SELECT 1 FROM "Order" o ' +
              'WHERE o.tenant_id = $1 AND o."customerId" = c."customerId")',
          );
        } else if (plan.orderState === 'no_orders') {
          where.push(
            '(c."customerId" IS NULL OR NOT EXISTS (' +
              'SELECT 1 FROM "Order" o ' +
              'WHERE o.tenant_id = $1 AND o."customerId" = c."customerId"))',
          );
        }
        if (plan.search) {
          const needle = bind(`%${escapeLikePattern(plan.search)}%`);
          where.push(
            `(c."customerName" ILIKE ${needle} ESCAPE '\\' ` +
              `OR c."customerPhone" LIKE ${needle} ESCAPE '\\' ` +
              `OR c."lastMessagePreview" ILIKE ${needle} ESCAPE '\\' ` +
              `OR c."externalThreadId" LIKE ${needle} ESCAPE '\\' ` +
              'OR EXISTS (SELECT 1 FROM "InboxChannelConnection" conn3 ' +
              'WHERE conn3.tenant_id = $1 AND conn3.id = c."connectionId" ' +
              `AND conn3."displayName" ILIKE ${needle} ESCAPE '\\') ` +
              'OR EXISTS (SELECT 1 FROM "InboxChannelConnection" conn4 ' +
              'JOIN "SalesChannelEntity" ent2 ' +
              'ON ent2.tenant_id = $1 AND ent2.id = conn4."salesChannelEntityId" ' +
              'WHERE conn4.tenant_id = $1 AND conn4.id = c."connectionId" ' +
              `AND ent2.name ILIKE ${needle} ESCAPE '\\'))`,
          );
        }
        const whereSql = where.join(' AND ');
        const countParams = [...params];

        let cursorSql = '';
        if (plan.cursor) {
          const at = bind(plan.cursor.at.toISOString());
          const id = bind(plan.cursor.id);
          const atNaive = `(${at}::timestamptz AT TIME ZONE 'UTC')`;
          if (plan.sort === 'oldest') {
            cursorSql =
              ` AND (c."createdAt" > ${atNaive} ` +
              `OR (c."createdAt" = ${atNaive} AND c.id > ${id}))`;
          } else if (plan.sort === 'waiting') {
            cursorSql =
              ` AND (c."updatedAt" > ${atNaive} ` +
              `OR (c."updatedAt" = ${atNaive} AND c.id > ${id}))`;
          } else if (plan.sort === 'unread') {
            const unread = bind(plan.cursor.unreadCount);
            cursorSql =
              ` AND (c."unreadCount" < ${unread} ` +
              `OR (c."unreadCount" = ${unread} AND c."updatedAt" < ${atNaive}) ` +
              `OR (c."unreadCount" = ${unread} AND c."updatedAt" = ${atNaive} AND c.id < ${id}))`;
          } else {
            cursorSql =
              ` AND (c."updatedAt" < ${atNaive} ` +
              `OR (c."updatedAt" = ${atNaive} AND c.id < ${id}))`;
          }
        }
        const orderSql =
          plan.sort === 'oldest'
            ? 'c."createdAt" ASC NULLS LAST, c.id ASC'
            : plan.sort === 'unread'
              ? 'c."unreadCount" DESC NULLS FIRST, c."updatedAt" DESC NULLS FIRST, c.id DESC'
              : plan.sort === 'waiting'
                ? 'c."updatedAt" ASC NULLS LAST, c.id ASC'
                : 'c."updatedAt" DESC NULLS FIRST, c.id DESC';
        const rows = await tx.query(
          `SELECT ${CONVERSATION_COLUMNS}, ${CONNECTION_COLUMNS} ` +
            `FROM "InboxConversation" c ${CONNECTION_JOINS}` +
            `WHERE ${whereSql}${cursorSql} ORDER BY ${orderSql} ` +
            `LIMIT $${params.length + 1}`,
          [...params, limit + 1],
        );
        const countRows = await tx.query(
          'SELECT count(*)::text AS total FROM "InboxConversation" c ' +
            `WHERE ${whereSql}`,
          countParams,
        );
        return {
          rows: await this.attachTags(
            tx,
            tenantId,
            rows.map(mapConversationRow),
          ),
          total: Number(countRows[0]?.total ?? 0),
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * Response-time aggregate for a conversation page — the
   * response-time-stats.ts SQL verbatim in semantics (2000-
   * newest window, segment rules, ≤1ms rounding note there),
   * re-bound as $n parameters on the tenant tx. `now` binds
   * as timestamptz pinned to UTC wall time.
   */
  async responseTimeStats(
    tenantId: string,
    conversationIds: string[],
    now: Date = new Date(),
  ): Promise<Map<string, ResponseTimeStats>> {
    const result = new Map<string, ResponseTimeStats>();
    if (conversationIds.length === 0) return result;
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `WITH recent AS (
             SELECT "conversationId", direction, "createdAt", id
             FROM "InboxMessage"
             WHERE "conversationId" = ANY($2::text[])
               AND tenant_id = $1::uuid
             ORDER BY "createdAt" DESC, id DESC
             LIMIT 2000
           ),
           segmented AS (
             SELECT "conversationId", direction, "createdAt",
                    COUNT(*) FILTER (WHERE direction = 'OUTBOUND') OVER (
                      PARTITION BY "conversationId"
                      ORDER BY "createdAt" ASC, id ASC
                      ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
                    ) AS seg
             FROM recent
           ),
           segments AS (
             SELECT "conversationId", seg,
                    MIN("createdAt") FILTER (WHERE direction = 'INBOUND') AS first_inbound,
                    MAX("createdAt") FILTER (WHERE direction = 'OUTBOUND') AS reply_at
             FROM segmented
             GROUP BY "conversationId", seg
           ),
           latencies AS (
             SELECT "conversationId",
                    ROUND(GREATEST(0, EXTRACT(EPOCH FROM (reply_at - first_inbound)) * 1000))::bigint AS latency_ms
             FROM segments
             WHERE first_inbound IS NOT NULL AND reply_at IS NOT NULL
           ),
           pending AS (
             SELECT "conversationId",
                    ROUND(GREATEST(0, EXTRACT(EPOCH FROM ((($3::timestamptz AT TIME ZONE 'UTC')) - (first_inbound AT TIME ZONE 'UTC'))) * 1000))::bigint AS pending_ms
             FROM segments
             WHERE first_inbound IS NOT NULL AND reply_at IS NULL
           )
           SELECT l."conversationId" AS "conversationId",
                  COUNT(*)::int AS count,
                  ROUND(AVG(l.latency_ms))::int AS "averageMs",
                  MIN(l.latency_ms)::bigint AS "fastestMs",
                  MAX(l.latency_ms)::bigint AS "slowestMs",
                  p.pending_ms AS "pendingMs"
           FROM latencies l
           LEFT JOIN pending p ON p."conversationId" = l."conversationId"
           GROUP BY l."conversationId", p.pending_ms`,
          [tenantId, conversationIds, now.toISOString()],
        );
        for (const row of rows) {
          result.set(row.conversationId as string, {
            count: row.count as number,
            averageMs: Number(row.averageMs),
            fastestMs: Number(row.fastestMs),
            slowestMs: Number(row.slowestMs),
            pendingMs:
              row.pendingMs === null || row.pendingMs === undefined
                ? null
                : Number(row.pendingMs),
          });
        }
        return result;
      },
      READ_OPTIONS,
    );
  }

  /**
   * Conversation detail read cluster in one tx: conversation
   * (+tags/connection), newest threadLimit messages desc,
   * message count. Null conversation = service 404s exactly
   * as today (messages/count not fetched).
   */
  async conversationDetail(
    tenantId: string,
    id: string,
    threadLimit: number,
  ): Promise<{
    conversation: InboxConversationRow | null;
    messagesDesc: InboxMessageRow[];
    messageCount: number;
  }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${CONVERSATION_COLUMNS}, ${CONNECTION_COLUMNS} ` +
            `FROM "InboxConversation" c ${CONNECTION_JOINS}` +
            'WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1',
          [tenantId, id],
        );
        if (rows.length === 0) {
          return { conversation: null, messagesDesc: [], messageCount: 0 };
        }
        const [conversation] = await this.attachTags(tx, tenantId, [
          mapConversationRow(rows[0]),
        ]);
        const messageRows = await tx.query(
          `SELECT ${MESSAGE_COLUMNS} FROM "InboxMessage" m ` +
            'WHERE m.tenant_id = $1 AND m."conversationId" = $2 ' +
            'ORDER BY m."createdAt" DESC, m.id DESC LIMIT $3',
          [tenantId, id, threadLimit],
        );
        const countRows = await tx.query(
          'SELECT count(*)::text AS total FROM "InboxMessage" m ' +
            'WHERE m.tenant_id = $1 AND m."conversationId" = $2',
          [tenantId, id],
        );
        return {
          conversation,
          messagesDesc: messageRows.map(mapMessageRow),
          messageCount: Number(countRows[0]?.total ?? 0),
        };
      },
      READ_OPTIONS,
    );
  }

  /** Conversation existence for listMessages (id select). */
  async conversationExists(tenantId: string, id: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT c.id FROM "InboxConversation" c ' +
            'WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1',
          [tenantId, id],
        );
        return rows.length ? { id: rows[0].id as string } : null;
      },
      READ_OPTIONS,
    );
  }

  /** Fallback thread page (no channels service): newest first. */
  async threadMessagesDesc(
    tenantId: string,
    conversationId: string,
    limit: number,
  ): Promise<InboxMessageRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${MESSAGE_COLUMNS} FROM "InboxMessage" m ` +
            'WHERE m.tenant_id = $1 AND m."conversationId" = $2 ' +
            'ORDER BY m."createdAt" DESC, m.id DESC LIMIT $3',
          [tenantId, conversationId, limit],
        );
        return rows.map(mapMessageRow);
      },
      READ_OPTIONS,
    );
  }

  /** Reactions for a bounded message id set (attachReactions). */
  async reactionsForMessages(
    tenantId: string,
    messageIds: string[],
  ): Promise<InboxReactionRow[]> {
    if (messageIds.length === 0) return [];
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT r."messageId", r.emoji, r."actorType", r."actorKey", ' +
            'r."actorUserId" FROM "InboxMessageReaction" r ' +
            'WHERE r.tenant_id = $1 AND r."messageId" = ANY($2::text[]) ' +
            'ORDER BY r."createdAt" ASC, r.id ASC',
          [tenantId, messageIds],
        );
        return rows.map((r) => ({
          messageId: r.messageId as string,
          emoji: r.emoji as string,
          actorType: r.actorType as string,
          actorKey: r.actorKey as string,
          actorUserId: r.actorUserId as string | null,
        }));
      },
      READ_OPTIONS,
    );
  }

  /**
   * attachSenderNames equivalent: staff names from "User"
   * (UserProfile @@map) + conversation customer names, one
   * tx, same fallback labels ('Staff' / 'Customer').
   */
  async attachSenderNames<
    T extends {
      conversationId: string;
      direction: string;
      senderUserId?: string | null;
    },
  >(
    tenantId: string,
    rows: T[],
  ): Promise<Array<T & { senderName: string | null; senderRole: string | null }>> {
    if (!rows.length) return [];
    const staffIds = [
      ...new Set(
        rows.filter((r) => r.senderUserId).map((r) => r.senderUserId as string),
      ),
    ];
    const conversationIds = [...new Set(rows.map((r) => r.conversationId))];
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const staff = staffIds.length
          ? await tx.query(
              'SELECT u.id, u."firstName", u."lastName" FROM "User" u ' +
                'WHERE u.tenant_id = $1 AND u.id = ANY($2::text[])',
              [tenantId, staffIds],
            )
          : [];
        const conversations = await tx.query(
          'SELECT c.id, c."customerName" FROM "InboxConversation" c ' +
            'WHERE c.tenant_id = $1 AND c.id = ANY($2::text[])',
          [tenantId, conversationIds],
        );
        const staffById = new Map(
          staff.map((u) => [
            u.id as string,
            {
              name:
                `${u.firstName as string} ${u.lastName as string}`.trim() ||
                'Staff',
            },
          ]),
        );
        const customerByConversation = new Map(
          conversations.map(
            (c) =>
              [c.id as string, (c.customerName as string | null) ?? null] as const,
          ),
        );
        return rows.map((row) => {
          if (row.direction === 'INBOUND') {
            return {
              ...row,
              senderName:
                customerByConversation.get(row.conversationId) ?? 'Customer',
              senderRole: 'customer',
            };
          }
          const author = row.senderUserId
            ? staffById.get(row.senderUserId)
            : undefined;
          return {
            ...row,
            senderName: author?.name ?? 'Staff',
            senderRole: null,
          };
        });
      },
      READ_OPTIONS,
    );
  }

  /** Staff display-name row (first/last select). */
  async staffNameRow(tenantId: string, userId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT u."firstName", u."lastName" FROM "User" u ' +
            'WHERE u.tenant_id = $1 AND u.id = $2 LIMIT 1',
          [tenantId, userId],
        );
        return rows.length
          ? {
              firstName: rows[0].firstName as string,
              lastName: rows[0].lastName as string,
            }
          : null;
      },
      READ_OPTIONS,
    );
  }

  async listTags(tenantId: string): Promise<InboxTagRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT t.tenant_id AS "tenantId", t.id, t.name, t.color, ' +
            `(t."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            `(t."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt" ` +
            'FROM "InboxTag" t WHERE t.tenant_id = $1 ' +
            'ORDER BY t.name ASC, t.id ASC',
          [tenantId],
        );
        return rows.map((r) => ({
          tenantId: r.tenantId as string,
          id: r.id as string,
          name: r.name as string,
          color: r.color as string,
          createdAt: toDate(r.createdAt),
          updatedAt: toDate(r.updatedAt),
        }));
      },
      READ_OPTIONS,
    );
  }

  async listSavedReplies(tenantId: string, channel?: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        let channelSql = '';
        if (channel !== undefined) {
          params.push(channel);
          channelSql = ` AND (s.channel = $${params.length} OR s.channel IS NULL)`;
        }
        const rows = await tx.query(
          'SELECT s.tenant_id AS "tenantId", s.id, s.title, s.body, ' +
            's.channel, s."isActive", s."createdByUserId", ' +
            `(s."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            `(s."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt" ` +
            `FROM "InboxSavedReply" s WHERE s.tenant_id = $1${channelSql} ` +
            'ORDER BY s."isActive" DESC, s.title ASC, s.id ASC',
          params,
        );
        return rows.map((r) => ({
          tenantId: r.tenantId as string,
          id: r.id as string,
          title: r.title as string,
          body: r.body as string,
          channel: r.channel as string | null,
          isActive: r.isActive as boolean,
          createdByUserId: r.createdByUserId as string | null,
          createdAt: toDate(r.createdAt),
          updatedAt: toDate(r.updatedAt),
        }));
      },
      READ_OPTIONS,
    );
  }

  async listAutoReplyRules(tenantId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT a.tenant_id AS "tenantId", a.id, a.name, ' +
            'a."triggerKeywords", a."replyBody", a.channel, a."isEnabled", ' +
            `(a."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            `(a."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt" ` +
            'FROM "InboxAutoReplyRule" a WHERE a.tenant_id = $1 ' +
            'ORDER BY a.name ASC, a.id ASC',
          [tenantId],
        );
        return rows.map((r) => ({
          tenantId: r.tenantId as string,
          id: r.id as string,
          name: r.name as string,
          triggerKeywords: (r.triggerKeywords as string[]) ?? [],
          replyBody: r.replyBody as string,
          channel: r.channel as string | null,
          isEnabled: r.isEnabled as boolean,
          createdAt: toDate(r.createdAt),
          updatedAt: toDate(r.updatedAt),
        }));
      },
      READ_OPTIONS,
    );
  }

  /** Active staff-candidate user rows (role resolved by service). */
  async staffCandidateUsers(tenantId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT u.id, u."firstName", u."lastName", u."betterAuthUserId" ' +
            'FROM "User" u WHERE u.tenant_id = $1 AND u.status = $2 ' +
            'ORDER BY u."firstName" ASC, u.id ASC',
          [tenantId, 'active'],
        );
        return rows.map((r) => ({
          id: r.id as string,
          firstName: r.firstName as string,
          lastName: r.lastName as string,
          betterAuthUserId: r.betterAuthUserId as string | null,
        }));
      },
      READ_OPTIONS,
    );
  }

  /** staffPerformance aggregates in the exact Prisma/raw shapes. */
  async staffPerformanceRows(tenantId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const countRows = await tx.query(
          'SELECT c."assignedToUserId", c.status, count(*)::text AS total ' +
            'FROM "InboxConversation" c ' +
            'WHERE c.tenant_id = $1 AND c."assignedToUserId" IS NOT NULL ' +
            'GROUP BY c."assignedToUserId", c.status ' +
            'ORDER BY c."assignedToUserId" ASC, c.status ASC',
          [tenantId],
        );
        const responded = await tx.query(
          `SELECT "assignedToUserId" AS "assignedToUserId",
                  COUNT(*)::int AS "firstResponseCount",
                  AVG(EXTRACT(EPOCH FROM ("firstResponseAt" - "createdAt")) * 1000) AS "avgFirstResponseMs"
           FROM "InboxConversation"
           WHERE tenant_id = $1::uuid
             AND "assignedToUserId" IS NOT NULL
             AND "firstResponseAt" IS NOT NULL
           GROUP BY "assignedToUserId"`,
          [tenantId],
        );
        return {
          counts: countRows.map((r) => ({
            assignedToUserId: r.assignedToUserId as string | null,
            status: r.status as string,
            _count: { _all: Number(r.total ?? 0) },
          })),
          responded: responded.map((r) => ({
            assignedToUserId: r.assignedToUserId as string,
            firstResponseCount: r.firstResponseCount as number,
            avgFirstResponseMs: r.avgFirstResponseMs as
              | string
              | number
              | null,
          })),
        };
      },
      READ_OPTIONS,
    );
  }

  /** User names for a bounded id set (staffPerformance). */
  async userNames(tenantId: string, userIds: string[]) {
    if (userIds.length === 0) return [];
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT u.id, u."firstName", u."lastName" FROM "User" u ' +
            'WHERE u.tenant_id = $1 AND u.id = ANY($2::text[])',
          [tenantId, userIds],
        );
        return rows.map((r) => ({
          id: r.id as string,
          firstName: r.firstName as string,
          lastName: r.lastName as string,
        }));
      },
      READ_OPTIONS,
    );
  }

  /** listEntities: messaging entities + linked connections. */
  async listEntities(tenantId: string, platform: string | null) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId, 'MESSAGING'];
        let platformSql = '';
        if (platform) {
          params.push(platform);
          platformSql = ` AND e.platform = $${params.length}`;
        }
        const entityRows = await tx.query(
          'SELECT e.tenant_id AS "tenantId", e.id, e.channel, e.platform, ' +
            'e.name, e.username, e.link, e.phone, e.address, e.note, ' +
            'e."logoUrl", e.icon, e."isActive", e."sortOrder", ' +
            `(e."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            `(e."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt" ` +
            'FROM "SalesChannelEntity" e ' +
            `WHERE e.tenant_id = $1 AND e.channel = $2${platformSql} ` +
            'ORDER BY e.platform ASC NULLS LAST, e."sortOrder" ASC, e.name ASC, e.id ASC',
          params,
        );
        const connectionRows = await tx.query(
          'SELECT conn.id, conn.channel, conn.status, conn."displayName", ' +
            'conn."externalAccountId", conn."salesChannelEntityId" ' +
            'FROM "InboxChannelConnection" conn ' +
            'WHERE conn.tenant_id = $1 ' +
            'AND conn."salesChannelEntityId" IS NOT NULL ' +
            'ORDER BY conn.id ASC',
          [tenantId],
        );
        return {
          entities: entityRows.map((r) => ({
            tenantId: r.tenantId as string,
            id: r.id as string,
            channel: r.channel as string,
            platform: r.platform as string | null,
            name: r.name as string,
            username: r.username as string | null,
            link: r.link as string | null,
            phone: r.phone as string | null,
            address: r.address as string | null,
            note: r.note as string | null,
            logoUrl: r.logoUrl as string | null,
            icon: r.icon as string | null,
            isActive: r.isActive as boolean,
            sortOrder: r.sortOrder as number,
            createdAt: toDate(r.createdAt),
            updatedAt: toDate(r.updatedAt),
          })),
          connections: connectionRows.map((r) => ({
            id: r.id as string,
            channel: r.channel as string,
            status: r.status as string,
            displayName: r.displayName as string | null,
            externalAccountId: r.externalAccountId as string | null,
            salesChannelEntityId: r.salesChannelEntityId as string | null,
          })),
        };
      },
      READ_OPTIONS,
    );
  }

  /** Reactions include shape for message pages (no messageId). */
  private async attachPageReactions(
    tx: Tx,
    tenantId: string,
    messages: InboxMessageRow[],
  ): Promise<Array<InboxMessageRow & { reactions: InboxReactionRow[] }>> {
    const byMessage = new Map<string, InboxReactionRow[]>();
    if (messages.length > 0) {
      const rows = await tx.query(
        'SELECT r."messageId", r.emoji, r."actorType", r."actorKey", ' +
          'r."actorUserId" FROM "InboxMessageReaction" r ' +
          'WHERE r.tenant_id = $1 AND r."messageId" = ANY($2::text[]) ' +
          'ORDER BY r."createdAt" ASC, r.id ASC',
        [tenantId, messages.map((m) => m.id)],
      );
      for (const r of rows) {
        const list = byMessage.get(r.messageId as string) ?? [];
        list.push({
          emoji: r.emoji as string,
          actorType: r.actorType as string,
          actorKey: r.actorKey as string,
          actorUserId: r.actorUserId as string | null,
        });
        byMessage.set(r.messageId as string, list);
      }
    }
    return messages.map((m) => ({
      ...m,
      reactions: byMessage.get(m.id) ?? [],
    }));
  }

  /**
   * messagePage: keyset page newest-first (limit+1 rows,
   * service slices + encodes cursor) + read watermarks, one
   * tx. Cursor is the decoded (createdAt,id) key; strictly
   * before it, exactly as the Prisma OR.
   */
  async messagePage(
    tenantId: string,
    conversationId: string,
    cursor: { at: Date; id: string } | null,
    publicOnly: boolean,
    limit: number,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId, conversationId];
        const bind = (value: unknown): string => {
          params.push(value);
          return `$${params.length}`;
        };
        let extra = '';
        if (publicOnly) {
          extra += ` AND m.direction IN (${bind('INBOUND')}, ${bind('OUTBOUND')})`;
        }
        if (cursor) {
          const at = bind(cursor.at.toISOString());
          const id = bind(cursor.id);
          const atNaive = `(${at}::timestamptz AT TIME ZONE 'UTC')`;
          extra +=
            ` AND (m."createdAt" < ${atNaive} ` +
            `OR (m."createdAt" = ${atNaive} AND m.id < ${id}))`;
        }
        const rows = await tx.query(
          `SELECT ${MESSAGE_COLUMNS} FROM "InboxMessage" m ` +
            'WHERE m.tenant_id = $1 AND m."conversationId" = $2' +
            `${extra} ORDER BY m."createdAt" DESC, m.id DESC ` +
            `LIMIT $${params.length + 1}`,
          [...params, limit + 1],
        );
        const watermarkRows = await tx.query(
          `SELECT (c."customerReadThroughAt" AT TIME ZONE 'UTC') AS "customerReadThroughAt", ` +
            `(c."staffReadThroughAt" AT TIME ZONE 'UTC') AS "staffReadThroughAt" ` +
            'FROM "InboxConversation" c ' +
            'WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1',
          [tenantId, conversationId],
        );
        return {
          rows: await this.attachPageReactions(
            tx,
            tenantId,
            rows.map(mapMessageRow),
          ),
          conversation: watermarkRows.length
            ? {
                customerReadThroughAt: toDateOrNull(
                  watermarkRows[0].customerReadThroughAt,
                ),
                staffReadThroughAt: toDateOrNull(
                  watermarkRows[0].staffReadThroughAt,
                ),
              }
            : null,
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * messagesAfter: durable resume/delta page, strictly after
   * the (createdAt,id) cursor, oldest first, limit+1 rows.
   * Delta semantics preserved exactly: the cursor row itself
   * is never replayed and same-timestamp rows with greater
   * ids are never skipped.
   */
  async messagesAfter(
    tenantId: string,
    input: {
      conversationId?: string;
      publicOnly?: boolean;
      cursor: { at: Date; id: string } | null;
      limit: number;
    },
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const bind = (value: unknown): string => {
          params.push(value);
          return `$${params.length}`;
        };
        let extra = '';
        if (input.conversationId) {
          extra += ` AND m."conversationId" = ${bind(input.conversationId)}`;
        }
        if (input.publicOnly) {
          extra += ` AND m.direction IN (${bind('INBOUND')}, ${bind('OUTBOUND')})`;
        }
        if (input.cursor) {
          const at = bind(input.cursor.at.toISOString());
          const id = bind(input.cursor.id);
          const atNaive = `(${at}::timestamptz AT TIME ZONE 'UTC')`;
          extra +=
            ` AND (m."createdAt" > ${atNaive} ` +
            `OR (m."createdAt" = ${atNaive} AND m.id > ${id}))`;
        }
        const rows = await tx.query(
          `SELECT ${MESSAGE_COLUMNS} FROM "InboxMessage" m ` +
            `WHERE m.tenant_id = $1${extra} ` +
            'ORDER BY m."createdAt" ASC, m.id ASC ' +
            `LIMIT $${params.length + 1}`,
          [...params, input.limit + 1],
        );
        return this.attachPageReactions(tx, tenantId, rows.map(mapMessageRow));
      },
      READ_OPTIONS,
    );
  }

  /** Media-existence lookup for stampAttachmentStatus. */
  async existingMediaIds(
    tenantId: string,
    mediaIds: string[],
  ): Promise<Array<{ id: string }>> {
    if (mediaIds.length === 0) return [];
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT md.id FROM "Media" md ' +
            'WHERE md.tenant_id = $1 AND md.id = ANY($2::text[])',
          [tenantId, mediaIds],
        );
        return rows.map((r) => ({ id: r.id as string }));
      },
      READ_OPTIONS,
    );
  }

  // ── Packet14 expansion (30 sites, same closure) ─────────────

  /** Active assignee existence (bulkConversations + handover). */
  async activeUserId(tenantId: string, userId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT u.id FROM "User" u ' +
            'WHERE u.tenant_id = $1 AND u.id = $2 AND u.status = $3 LIMIT 1',
          [tenantId, userId, 'active'],
        );
        return rows.length ? { id: rows[0].id as string } : null;
      },
      READ_OPTIONS,
    );
  }

  /**
   * Conversation guard superset (assertConversation,
   * messageInConversation, addConversationTag,
   * markCustomerRead); services project the exact Prisma
   * select shape per caller.
   */
  async conversationGuard(tenantId: string, id: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT c.id, c.channel, c."lastMessagePreview", ' +
            `(c."customerReadThroughAt" AT TIME ZONE 'UTC') AS "customerReadThroughAt" ` +
            'FROM "InboxConversation" c ' +
            'WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1',
          [tenantId, id],
        );
        if (!rows.length) return null;
        const r = rows[0];
        return {
          id: r.id as string,
          channel: r.channel as string,
          lastMessagePreview: r.lastMessagePreview as string | null,
          customerReadThroughAt: toDateOrNull(r.customerReadThroughAt),
        };
      },
      READ_OPTIONS,
    );
  }

  /** Full conversation scalar row (updateConversation existing). */
  async conversationRow(tenantId: string, id: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${CONVERSATION_COLUMNS} FROM "InboxConversation" c ` +
            'WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1',
          [tenantId, id],
        );
        if (!rows.length) return null;
        const { connection: _connection, ...row } =
          mapConversationRow(rows[0]);
        return row;
      },
      READ_OPTIONS,
    );
  }

  /**
   * Full message row in one conversation
   * (setMessageMediaStatus, messageInConversation,
   * visitorOwnMessage).
   */
  async messageRow(
    tenantId: string,
    conversationId: string,
    messageId: string,
  ): Promise<InboxMessageRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${MESSAGE_COLUMNS} FROM "InboxMessage" m ` +
            'WHERE m.tenant_id = $1 AND m."conversationId" = $2 ' +
            'AND m.id = $3 LIMIT 1',
          [tenantId, conversationId, messageId],
        );
        return rows.length ? mapMessageRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  /** Saved-reply existence (assertSavedReply). */
  async savedReplyId(tenantId: string, id: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT s.id FROM "InboxSavedReply" s ' +
            'WHERE s.tenant_id = $1 AND s.id = $2 LIMIT 1',
          [tenantId, id],
        );
        return rows.length ? { id: rows[0].id as string } : null;
      },
      READ_OPTIONS,
    );
  }

  /** Full auto-reply rule row (updateAutoReplyRule existing). */
  async autoReplyRuleRow(tenantId: string, id: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT a.tenant_id AS "tenantId", a.id, a.name, ' +
            'a."triggerKeywords", a."replyBody", a.channel, a."isEnabled", ' +
            `(a."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            `(a."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt" ` +
            'FROM "InboxAutoReplyRule" a ' +
            'WHERE a.tenant_id = $1 AND a.id = $2 LIMIT 1',
          [tenantId, id],
        );
        if (!rows.length) return null;
        const r = rows[0];
        return {
          tenantId: r.tenantId as string,
          id: r.id as string,
          name: r.name as string,
          triggerKeywords: (r.triggerKeywords as string[]) ?? [],
          replyBody: r.replyBody as string,
          channel: r.channel as string | null,
          isEnabled: r.isEnabled as boolean,
          createdAt: toDate(r.createdAt),
          updatedAt: toDate(r.updatedAt),
        };
      },
      READ_OPTIONS,
    );
  }

  /** Full sales-channel entity row (assertEntityForChannel). */
  async entityRow(tenantId: string, id: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT e.tenant_id AS "tenantId", e.id, e.channel, e.platform, ' +
            'e.name, e.username, e.link, e.phone, e.address, e.note, ' +
            'e."logoUrl", e.icon, e."isActive", e."sortOrder", ' +
            `(e."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            `(e."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt" ` +
            'FROM "SalesChannelEntity" e ' +
            'WHERE e.tenant_id = $1 AND e.id = $2 LIMIT 1',
          [tenantId, id],
        );
        if (!rows.length) return null;
        const r = rows[0];
        return {
          tenantId: r.tenantId as string,
          id: r.id as string,
          channel: r.channel as string,
          platform: r.platform as string | null,
          name: r.name as string,
          username: r.username as string | null,
          link: r.link as string | null,
          phone: r.phone as string | null,
          address: r.address as string | null,
          note: r.note as string | null,
          logoUrl: r.logoUrl as string | null,
          icon: r.icon as string | null,
          isActive: r.isActive as boolean,
          sortOrder: r.sortOrder as number,
          createdAt: toDate(r.createdAt),
          updatedAt: toDate(r.updatedAt),
        };
      },
      READ_OPTIONS,
    );
  }

  /** Reactions for one message (messageReactions publish read). */
  async messageReactions(tenantId: string, messageId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT r."messageId", r.emoji, r."actorType", r."actorKey", ' +
            'r."actorUserId" FROM "InboxMessageReaction" r ' +
            'WHERE r.tenant_id = $1 AND r."messageId" = $2 ' +
            'ORDER BY r."createdAt" ASC, r.id ASC',
          [tenantId, messageId],
        );
        return rows.map((r) => ({
          messageId: r.messageId as string,
          emoji: r.emoji as string,
          actorType: r.actorType as string,
          actorKey: r.actorKey as string,
          actorUserId: r.actorUserId as string | null,
        }));
      },
      READ_OPTIONS,
    );
  }

  /**
   * websiteChatEnabled: status ONLY — never credential/token/
   * metadata columns. Prisma findFirst had no orderBy;
   * stabilised oldest-first (the ensureWebsiteConnection row
   * is the only WEBSITE row in practice).
   */
  async websiteConnectionStatus(tenantId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT conn.status FROM "InboxChannelConnection" conn ' +
            'WHERE conn.tenant_id = $1 AND conn.channel = $2 ' +
            'ORDER BY conn."createdAt" ASC, conn.id ASC LIMIT 1',
          [tenantId, 'WEBSITE'],
        );
        return rows.length
          ? { status: rows[0].status as string }
          : null;
      },
      READ_OPTIONS,
    );
  }

  /**
   * lookupKnownVisitor's 4 sequential identity lookups in one
   * read-only tx (fallback/clean logic stays in the service).
   * findFirst order stabilised by id where Prisma had none.
   */
  async knownVisitorRows(tenantId: string, variants: string[]) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const linked = await tx.query(
          'SELECT cp.id, cp.name FROM "CustomerPhone" ph ' +
            'JOIN "CustomerProfile" cp ON cp.tenant_id = $1 ' +
            'AND cp.id = ph."customerProfileId" ' +
            'WHERE ph.tenant_id = $1 AND ph.phone = ANY($2::text[]) ' +
            'ORDER BY cp.id ASC LIMIT 1',
          [tenantId, variants],
        );
        const profile = await tx.query(
          'SELECT cp.id, cp.name FROM "CustomerProfile" cp ' +
            'WHERE cp.tenant_id = $1 AND cp.phone = ANY($2::text[]) ' +
            'ORDER BY cp.id ASC LIMIT 1',
          [tenantId, variants],
        );
        const prior = await tx.query(
          'SELECT c."customerName", c."customerId" ' +
            'FROM "InboxConversation" c ' +
            'WHERE c.tenant_id = $1 AND c."customerPhone" = ANY($2::text[]) ' +
            'AND c."customerName" IS NOT NULL ' +
            'ORDER BY c."updatedAt" DESC, c.id DESC LIMIT 1',
          [tenantId, variants],
        );
        const order = await tx.query(
          'SELECT o."customerId", o."customerFirstName", ' +
            'o."customerLastName", o."guestName" FROM "Order" o ' +
            'WHERE o.tenant_id = $1 AND (o."customerPhone" = ANY($2::text[]) ' +
            'OR o."guestPhone" = ANY($2::text[]) ' +
            'OR o."secondaryPhone" = ANY($2::text[])) ' +
            'ORDER BY o."createdAt" DESC, o.id DESC LIMIT 1',
          [tenantId, variants],
        );
        const nameRow = (rows: Record<string, unknown>[]) =>
          rows.length
            ? {
                id: rows[0].id as string,
                name: rows[0].name as string,
              }
            : null;
        return {
          linked: nameRow(linked),
          profile: nameRow(profile),
          prior: prior.length
            ? {
                customerName: prior[0].customerName as string | null,
                customerId: prior[0].customerId as string | null,
              }
            : null,
          order: order.length
            ? {
                customerId: order[0].customerId as string | null,
                customerFirstName: order[0].customerFirstName as
                  | string
                  | null,
                customerLastName: order[0].customerLastName as
                  | string
                  | null,
                guestName: order[0].guestName as string | null,
              }
            : null,
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * customerSummary cluster (9 sites): profile resolution
   * (by id / linked phone / primary phone — same queries as
   * resolveCustomerProfile, whose collect caller stays
   * Prisma), order groupBy + recent 10 + spent aggregate
   * (Decimal total ::text -> Prisma.Decimal, exact shape),
   * default address, conversation range, status names.
   * Returns null when neither profile nor phone variants
   * exist (the service's empty-summary branch). Recent-order
   * ties stabilised by id DESC; no OFFSET anywhere.
   */
  async customerSummaryRows(
    tenantId: string,
    customerId: string | null,
    variants: string[],
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const profileCols =
          'cp.id, cp.name, cp.phone, cp.email, ' +
          `(cp."dateOfBirth" AT TIME ZONE 'UTC') AS "dateOfBirth", cp.company`;
        const mapProfile = (rows: Record<string, unknown>[]) =>
          rows.length
            ? {
                id: rows[0].id as string,
                name: rows[0].name as string,
                phone: rows[0].phone as string,
                email: rows[0].email as string | null,
                dateOfBirth: toDateOrNull(rows[0].dateOfBirth),
                company: rows[0].company as string | null,
              }
            : null;
        let profile: ReturnType<typeof mapProfile> = null;
        if (customerId) {
          profile = mapProfile(
            await tx.query(
              `SELECT ${profileCols} FROM "CustomerProfile" cp ` +
                'WHERE cp.tenant_id = $1 AND cp.id = $2 LIMIT 1',
              [tenantId, customerId],
            ),
          );
        }
        if (!profile && variants.length) {
          profile = mapProfile(
            await tx.query(
              `SELECT ${profileCols} FROM "CustomerPhone" ph ` +
                'JOIN "CustomerProfile" cp ON cp.tenant_id = $1 ' +
                'AND cp.id = ph."customerProfileId" ' +
                'WHERE ph.tenant_id = $1 AND ph.phone = ANY($2::text[]) ' +
                'ORDER BY cp.id ASC LIMIT 1',
              [tenantId, variants],
            ),
          );
          if (!profile) {
            profile = mapProfile(
              await tx.query(
                `SELECT ${profileCols} FROM "CustomerProfile" cp ` +
                  'WHERE cp.tenant_id = $1 AND cp.phone = ANY($2::text[]) ' +
                  'ORDER BY cp.id ASC LIMIT 1',
                [tenantId, variants],
              ),
            );
          }
        }
        if (!profile && variants.length === 0) return null;

        const params: unknown[] = [tenantId];
        const ors: string[] = [];
        if (profile) {
          params.push(profile.id);
          ors.push(`o."customerId" = $${params.length}`);
        }
        if (variants.length) {
          params.push(variants);
          const v = `$${params.length}::text[]`;
          ors.push(
            `o."customerPhone" = ANY(${v})`,
            `o."guestPhone" = ANY(${v})`,
            `o."secondaryPhone" = ANY(${v})`,
          );
        }
        const orderWhere =
          `o.tenant_id = $1 AND (${ors.join(' OR ')})`;

        const groupedRows = await tx.query(
          'SELECT o."statusId", count(*)::text AS total FROM "Order" o ' +
            `WHERE ${orderWhere} GROUP BY o."statusId" ` +
            'ORDER BY o."statusId" ASC',
          params,
        );
        const recentRows = await tx.query(
          'SELECT o.id, o."displayId", o.total::text AS total, ' +
            'o."paymentStatus"::text AS "paymentStatus", ' +
            `(o."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            'o."shippingAddress", st.name AS "statusName" ' +
            'FROM "Order" o ' +
            'LEFT JOIN "OrderStatus" st ON st.tenant_id = $1 ' +
            'AND st.id = o."statusId" ' +
            `WHERE ${orderWhere} ` +
            'ORDER BY o."createdAt" DESC, o.id DESC LIMIT 10',
          params,
        );
        const addressRows = profile
          ? await tx.query(
              'SELECT a."addressLine", a.area, a.thana, a.district ' +
                'FROM "CustomerAddress" a ' +
                'WHERE a.tenant_id = $1 AND a."customerProfileId" = $2 ' +
                'ORDER BY a."isDefault" DESC, a."createdAt" DESC, a.id DESC ' +
                'LIMIT 1',
              [tenantId, profile.id],
            )
          : [];
        const rangeRows = await tx.query(
          'SELECT (min(c."createdAt") AT TIME ZONE \'UTC\') AS "minCreatedAt", ' +
            '(max(c."createdAt") AT TIME ZONE \'UTC\') AS "maxCreatedAt", ' +
            'count(*)::text AS total FROM "InboxConversation" c ' +
            'WHERE c.tenant_id = $1' +
            (profile
              ? ' AND c."customerId" = $2'
              : ' AND c."customerPhone" = ANY($2::text[])'),
          [tenantId, profile ? profile.id : variants],
        );
        const statusIds = groupedRows.map((r) => r.statusId as string);
        const statusRows = statusIds.length
          ? await tx.query(
              'SELECT st.id, st.name FROM "OrderStatus" st ' +
                'WHERE st.tenant_id = $1 AND st.id = ANY($2::text[])',
              [tenantId, statusIds],
            )
          : [];
        const spentRows = await tx.query(
          'SELECT sum(o.total)::text AS "sumTotal", ' +
            '(min(o."createdAt") AT TIME ZONE \'UTC\') AS "minCreatedAt", ' +
            '(max(o."createdAt") AT TIME ZONE \'UTC\') AS "maxCreatedAt" ' +
            `FROM "Order" o WHERE ${orderWhere}`,
          params,
        );
        const spent = spentRows[0] ?? {};
        const range = rangeRows[0] ?? {};
        return {
          profile,
          grouped: groupedRows.map((r) => ({
            statusId: r.statusId as string,
            _count: { _all: Number(r.total ?? 0) },
          })),
          recentOrders: recentRows.map((r) => ({
            id: r.id as string,
            displayId: r.displayId as string,
            total: new Prisma.Decimal(r.total as string),
            paymentStatus: r.paymentStatus as string,
            createdAt: toDate(r.createdAt),
            shippingAddress: r.shippingAddress ?? null,
            // Corrupt cross-tenant/missing status reads as a
            // null name, never another tenant's status name;
            // Prisma include would 500 on a dangling FK, which
            // cannot exist under the FK — stated deviation.
            status: { name: (r.statusName as string | null) ?? 'Unknown' },
          })),
          addressRow: addressRows.length
            ? {
                addressLine: addressRows[0].addressLine as string,
                area: addressRows[0].area as string | null,
                thana: addressRows[0].thana as string | null,
                district: addressRows[0].district as string | null,
              }
            : null,
          conversationRange: {
            _min: { createdAt: toDateOrNull(range.minCreatedAt) },
            _max: { createdAt: toDateOrNull(range.maxCreatedAt) },
            _count: { _all: Number(range.total ?? 0) },
          },
          statuses: statusRows.map((r) => ({
            id: r.id as string,
            name: r.name as string,
          })),
          spentAgg: {
            _sum: {
              total:
                spent.sumTotal === null || spent.sumTotal === undefined
                  ? null
                  : new Prisma.Decimal(spent.sumTotal as string),
            },
            _min: { createdAt: toDateOrNull(spent.minCreatedAt) },
            _max: { createdAt: toDateOrNull(spent.maxCreatedAt) },
          },
        };
      },
      READ_OPTIONS,
    );
  }

  // ── Writes (packet19c, 'inbox.writes', flag-off) ─────────────
  // Safe non-send/non-ingest writes only. PINNED to Prisma:
  // postMessage/startConversation/visitor send+edit+delete+react,
  // provider attemptSend/reactions/seen/typing/handover, webhook
  // ingest + dedupe + watermarks, OAuth/connect/disconnect
  // (credential columns), auto-reply execution, collectFromMessage
  // identity writes, media-retention sweep, internal/support
  // controller. This repository never selects credentialRef /
  // accessTokenEnc / refreshTokenEnc / scopes. Pre-reads already
  // dual-pathed under 'inbox.reads' stay in the services (same
  // non-transactional atomicity as Prisma); multi-write closures
  // (tag upserts) fold into ONE withTenant tx (tightening).
  // 23505 -> P2002, 23503 -> P2003, missing-row update -> P2025.

  /** bulkConversations updateMany (assign/status/markRead). */
  async bulkUpdateConversations(
    tenantId: string,
    ids: string[],
    data: Record<string, unknown>,
  ): Promise<number> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId, ids];
        const sets: string[] = [];
        for (const field of [
          'assignedToUserId',
          'status',
          'resolvedAt',
          'unreadCount',
          'staffReadThroughAt',
        ]) {
          if (data[field] !== undefined) {
            params.push(data[field]);
            sets.push(
              field === 'resolvedAt' || field === 'staffReadThroughAt'
                ? `"${field}" = ($${params.length}::timestamptz AT TIME ZONE 'UTC')`
                : `"${field}" = $${params.length}`,
            );
          }
        }
        sets.push(`"updatedAt" = ${NOW_UTC}`);
        try {
          const rows = await tx.query(
            `UPDATE "InboxConversation" AS c SET ${sets.join(', ')} ` +
              `WHERE c.tenant_id = $1 AND c.id = ANY($2::text[]) ` +
              `RETURNING c.id`,
            params,
          );
          return rows.length;
        } catch (err) {
          rethrowMappedInbox(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** updateConversation: scalar update + tags/connection include. */
  async updateConversationWrite(
    tenantId: string,
    id: string,
    data: Record<string, unknown>,
  ): Promise<InboxConversationRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId, id];
        const sets: string[] = [];
        for (const field of [
          'assignedToUserId',
          'status',
          'resolvedAt',
          'unreadCount',
          'staffReadThroughAt',
        ]) {
          if (data[field] !== undefined) {
            params.push(data[field]);
            sets.push(
              field === 'resolvedAt' || field === 'staffReadThroughAt'
                ? `"${field}" = ($${params.length}::timestamptz AT TIME ZONE 'UTC')`
                : `"${field}" = $${params.length}`,
            );
          }
        }
        sets.push(`"updatedAt" = ${NOW_UTC}`);
        let updated: Record<string, unknown>;
        try {
          const rows = await tx.query(
            `UPDATE "InboxConversation" AS c SET ${sets.join(', ')} ` +
              `WHERE c.tenant_id = $1 AND c.id = $2 ` +
              `RETURNING ${CONVERSATION_COLUMNS}`,
            params,
          );
          if (!rows.length) {
            throw codedErrorInbox(
              'P2025',
              'Record to update not found (InboxConversation)',
            );
          }
          updated = rows[0];
        } catch (err) {
          rethrowMappedInbox(err);
        }
        const tagRows = await tx.query(
          `SELECT ct.tenant_id AS "tenantId", ct."conversationId", ` +
            `ct."tagId", (ct."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            `${TAG_COLUMNS} FROM "InboxConversationTag" ct ` +
            `LEFT JOIN "InboxTag" t ON t.tenant_id = $1 AND t.id = ct."tagId" ` +
            `WHERE ct.tenant_id = $1 AND ct."conversationId" = $2 ` +
            `ORDER BY ct."tagId" ASC`,
          [tenantId, id],
        );
        const connRows = await tx.query(
          `SELECT ${CONNECTION_COLUMNS} FROM "InboxConversation" c ` +
            `${CONNECTION_JOINS}WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        return {
          ...mapConversationRow({ ...updated, ...(connRows[0] ?? {}) }),
          tags: tagRows.map((r) => ({
            tenantId: r.tenantId as string,
            conversationId: r.conversationId as string,
            tagId: r.tagId as string,
            createdAt: toDate(r.createdAt),
            tag:
              r.tag__id === null || r.tag__id === undefined
                ? null
                : mapTagRow(r),
          })),
        };
      },
      WRITE_OPTIONS,
    );
  }

  /** setMessageMediaStatus metadata stamp (full message row). */
  async updateMessageMetadata(
    tenantId: string,
    conversationId: string,
    messageId: string,
    metadata: unknown,
  ): Promise<InboxMessageRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          const rows = await tx.query(
            `UPDATE "InboxMessage" AS m ` +
              `SET metadata = $4::jsonb, "updatedAt" = ${NOW_UTC} ` +
              `WHERE m.tenant_id = $1 AND m."conversationId" = $2 ` +
              `AND m.id = $3 RETURNING ${MESSAGE_COLUMNS}`,
            [tenantId, conversationId, messageId, JSON.stringify(metadata)],
          );
          if (!rows.length) {
            throw codedErrorInbox(
              'P2025',
              'Record to update not found (InboxMessage)',
            );
          }
          return mapMessageRow(rows[0]);
        } catch (err) {
          rethrowMappedInbox(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * markCustomerRead: guard + monotonic conditional stamp in one
   * tx. A concurrent newer stamp wins; the loser reports the
   * stored value and does not re-publish (tightening vs the
   * Prisma read-then-unconditional-write race).
   */
  async markCustomerReadWrite(
    tenantId: string,
    conversationId: string,
    when: Date,
  ): Promise<{
    channel: string;
    customerReadThroughAt: Date;
    changed: boolean;
  }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const guard = await tx.query(
          `SELECT c.channel, ` +
            `(c."customerReadThroughAt" AT TIME ZONE 'UTC') AS "customerReadThroughAt" ` +
            `FROM "InboxConversation" c ` +
            `WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
          [tenantId, conversationId],
        );
        if (!guard.length) {
          throw new NotFoundException('Conversation not found');
        }
        const channel = guard[0].channel as string;
        const current = toDateOrNull(guard[0].customerReadThroughAt);
        if (current && current.getTime() >= when.getTime()) {
          return { channel, customerReadThroughAt: current, changed: false };
        }
        const rows = await tx.query(
          `UPDATE "InboxConversation" AS c ` +
            `SET "customerReadThroughAt" = ($3::timestamptz AT TIME ZONE 'UTC'), ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE c.tenant_id = $1 AND c.id = $2 AND ` +
            `(c."customerReadThroughAt" IS NULL OR ` +
            `c."customerReadThroughAt" < ($3::timestamptz AT TIME ZONE 'UTC')) ` +
            `RETURNING (c."customerReadThroughAt" AT TIME ZONE 'UTC') AS "customerReadThroughAt"`,
          [tenantId, conversationId, when],
        );
        if (rows.length) {
          return {
            channel,
            customerReadThroughAt: toDate(rows[0].customerReadThroughAt),
            changed: true,
          };
        }
        const again = await tx.query(
          `SELECT (c."customerReadThroughAt" AT TIME ZONE 'UTC') AS "customerReadThroughAt" ` +
            `FROM "InboxConversation" c ` +
            `WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
          [tenantId, conversationId],
        );
        return {
          channel,
          customerReadThroughAt:
            toDateOrNull(again[0]?.customerReadThroughAt) ?? when,
          changed: false,
        };
      },
      WRITE_OPTIONS,
    );
  }

  /** addConversationTag: guard + tag upsert + link upsert, one tx. */
  async addConversationTagWrite(
    tenantId: string,
    conversationId: string,
    name: string,
    color?: string,
  ): Promise<InboxTagRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const guard = await tx.query(
          `SELECT c.id FROM "InboxConversation" c ` +
            `WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
          [tenantId, conversationId],
        );
        if (!guard.length) {
          throw new NotFoundException('Conversation not found');
        }
        try {
          const tagRows = await tx.query(
            `INSERT INTO "InboxTag" AS t ` +
              `(tenant_id, id, name, color, "createdAt", "updatedAt") ` +
              `VALUES ($1, $2, $3, COALESCE($4, '#6B7280'), ${NOW_UTC}, ${NOW_UTC}) ` +
              `ON CONFLICT (tenant_id, name) DO UPDATE ` +
              `SET color = COALESCE($4, t.color), "updatedAt" = ${NOW_UTC} ` +
              `RETURNING ${TAG_COLUMNS}`,
            [tenantId, randomUUID(), name, color ?? null],
          );
          const tag = mapTagRow(tagRows[0]);
          await tx.query(
            `INSERT INTO "InboxConversationTag" AS ct ` +
              `(tenant_id, "conversationId", "tagId", "createdAt") ` +
              `VALUES ($1, $2, $3, ${NOW_UTC}) ` +
              `ON CONFLICT ("conversationId", "tagId") DO NOTHING ` +
              `RETURNING ct."tagId"`,
            [tenantId, conversationId, tag.id],
          );
          return tag;
        } catch (err) {
          rethrowMappedInbox(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  async removeConversationTagWrite(
    tenantId: string,
    conversationId: string,
    tagId: string,
  ): Promise<number> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `DELETE FROM "InboxConversationTag" AS ct ` +
            `WHERE ct.tenant_id = $1 AND ct."conversationId" = $2 ` +
            `AND ct."tagId" = $3 RETURNING ct."tagId"`,
          [tenantId, conversationId, tagId],
        );
        return rows.length;
      },
      WRITE_OPTIONS,
    );
  }

  async createSavedReplyWrite(
    tenantId: string,
    input: {
      title: string;
      body: string;
      channel: string | null;
      isActive: boolean;
      createdByUserId: string | null;
    },
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          const rows = await tx.query(
            `INSERT INTO "InboxSavedReply" AS s ` +
              `(tenant_id, id, title, body, channel, "isActive", ` +
              `"createdByUserId", "createdAt", "updatedAt") ` +
              `VALUES ($1, $2, $3, $4, $5, $6, $7, ${NOW_UTC}, ${NOW_UTC}) ` +
              `RETURNING ${SAVED_REPLY_COLUMNS}`,
            [
              tenantId,
              randomUUID(),
              input.title,
              input.body,
              input.channel,
              input.isActive,
              input.createdByUserId,
            ],
          );
          return mapSavedReplyRow(rows[0]);
        } catch (err) {
          rethrowMappedInbox(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  async updateSavedReplyWrite(
    tenantId: string,
    id: string,
    data: Record<string, unknown>,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId, id];
        const sets: string[] = [];
        for (const field of ['title', 'body', 'channel', 'isActive']) {
          if (data[field] !== undefined) {
            params.push(data[field]);
            sets.push(
              field === 'isActive'
                ? `"isActive" = $${params.length}`
                : `${field} = $${params.length}`,
            );
          }
        }
        sets.push(`"updatedAt" = ${NOW_UTC}`);
        try {
          const rows = await tx.query(
            `UPDATE "InboxSavedReply" AS s SET ${sets.join(', ')} ` +
              `WHERE s.tenant_id = $1 AND s.id = $2 ` +
              `RETURNING ${SAVED_REPLY_COLUMNS}`,
            params,
          );
          if (!rows.length) {
            throw codedErrorInbox(
              'P2025',
              'Record to update not found (InboxSavedReply)',
            );
          }
          return mapSavedReplyRow(rows[0]);
        } catch (err) {
          rethrowMappedInbox(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  async deleteSavedReplyWrite(tenantId: string, id: string): Promise<number> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `DELETE FROM "InboxSavedReply" AS s ` +
            `WHERE s.tenant_id = $1 AND s.id = $2 RETURNING s.id`,
          [tenantId, id],
        );
        return rows.length;
      },
      WRITE_OPTIONS,
    );
  }

  async createAutoReplyRuleWrite(
    tenantId: string,
    input: {
      name: string;
      triggerKeywords: string[];
      replyBody: string;
      channel: string | null;
      isEnabled: boolean;
    },
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          const rows = await tx.query(
            `INSERT INTO "InboxAutoReplyRule" AS a ` +
              `(tenant_id, id, name, "triggerKeywords", "replyBody", ` +
              `channel, "isEnabled", "createdAt", "updatedAt") ` +
              `VALUES ($1, $2, $3, $4::text[], $5, $6, $7, ${NOW_UTC}, ${NOW_UTC}) ` +
              `RETURNING ${AUTO_REPLY_COLUMNS}`,
            [
              tenantId,
              randomUUID(),
              input.name,
              input.triggerKeywords,
              input.replyBody,
              input.channel,
              input.isEnabled,
            ],
          );
          return mapAutoReplyRow(rows[0]);
        } catch (err) {
          rethrowMappedInbox(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  async updateAutoReplyRuleWrite(
    tenantId: string,
    id: string,
    data: Record<string, unknown>,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId, id];
        const sets: string[] = [];
        for (const field of [
          'name',
          'replyBody',
          'triggerKeywords',
          'channel',
          'isEnabled',
        ]) {
          if (data[field] !== undefined) {
            params.push(data[field]);
            sets.push(
              field === 'triggerKeywords'
                ? `"triggerKeywords" = $${params.length}::text[]`
                : field === 'replyBody' || field === 'isEnabled'
                  ? `"${field}" = $${params.length}`
                  : `${field} = $${params.length}`,
            );
          }
        }
        sets.push(`"updatedAt" = ${NOW_UTC}`);
        try {
          const rows = await tx.query(
            `UPDATE "InboxAutoReplyRule" AS a SET ${sets.join(', ')} ` +
              `WHERE a.tenant_id = $1 AND a.id = $2 ` +
              `RETURNING ${AUTO_REPLY_COLUMNS}`,
            params,
          );
          if (!rows.length) {
            throw codedErrorInbox(
              'P2025',
              'Record to update not found (InboxAutoReplyRule)',
            );
          }
          return mapAutoReplyRow(rows[0]);
        } catch (err) {
          rethrowMappedInbox(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  async deleteAutoReplyRuleWrite(
    tenantId: string,
    id: string,
  ): Promise<number> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `DELETE FROM "InboxAutoReplyRule" AS a ` +
            `WHERE a.tenant_id = $1 AND a.id = $2 RETURNING a.id`,
          [tenantId, id],
        );
        return rows.length;
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * Website enable/disable upsert. Returns the non-secret
   * connection shape only (never credential/token columns).
   */
  async upsertWebsiteConnectionWrite(
    tenantId: string,
    status: 'CONNECTED' | 'DISCONNECTED',
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          const rows = await tx.query(
            `INSERT INTO "InboxChannelConnection" AS conn ` +
              `(tenant_id, id, channel, status, "externalAccountId", ` +
              `"displayName", "connectedAt", "createdAt", "updatedAt") ` +
              `VALUES ($1, $2, 'WEBSITE', $3, 'website', 'Website chat', ` +
              `CASE WHEN $3 = 'CONNECTED' THEN ${NOW_UTC} ELSE NULL END, ` +
              `${NOW_UTC}, ${NOW_UTC}) ` +
              `ON CONFLICT (tenant_id, channel, "externalAccountId") ` +
              `DO UPDATE SET status = $3, "displayName" = 'Website chat', ` +
              `"lastError" = NULL, ` +
              `"connectedAt" = CASE WHEN $3 = 'CONNECTED' THEN ${NOW_UTC} ELSE NULL END, ` +
              `"updatedAt" = ${NOW_UTC} ` +
              `RETURNING ${SAFE_CONNECTION_COLUMNS}`,
            [tenantId, randomUUID(), status],
          );
          return mapSafeConnectionRow(rows[0]);
        } catch (err) {
          rethrowMappedInbox(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** InboxChannelsService.createEntity (listed messaging entity). */
  async createSalesChannelEntityWrite(
    tenantId: string,
    input: {
      platform: string;
      name: string;
      username: string | null;
      link: string | null;
      phone: string | null;
    },
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          const rows = await tx.query(
            `INSERT INTO "SalesChannelEntity" AS e ` +
              `(tenant_id, id, channel, platform, name, username, link, ` +
              `phone, "isActive", "sortOrder", "createdAt", "updatedAt") ` +
              `VALUES ($1, $2, 'MESSAGING', $3, $4, $5, $6, $7, true, 0, ` +
              `${NOW_UTC}, ${NOW_UTC}) RETURNING ${ENTITY_COLUMNS}`,
            [
              tenantId,
              randomUUID(),
              input.platform,
              input.name,
              input.username,
              input.link,
              input.phone,
            ],
          );
          return mapEntityRow(rows[0]);
        } catch (err) {
          rethrowMappedInbox(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * linkConnectionEntity scalar update + entity include.
   * Pre-reads (connection, entity assert, clash) stay in the
   * service exactly as on the Prisma path.
   */
  async linkConnectionEntityWrite(
    tenantId: string,
    connectionId: string,
    salesChannelEntityId: string | null,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        let updated: Record<string, unknown>;
        try {
          const rows = await tx.query(
            `UPDATE "InboxChannelConnection" AS conn ` +
              `SET "salesChannelEntityId" = $3, "updatedAt" = ${NOW_UTC} ` +
              `WHERE conn.tenant_id = $1 AND conn.id = $2 ` +
              `RETURNING ${SAFE_CONNECTION_COLUMNS}`,
            [tenantId, connectionId, salesChannelEntityId],
          );
          if (!rows.length) {
            throw codedErrorInbox(
              'P2025',
              'Record to update not found (InboxChannelConnection)',
            );
          }
          updated = rows[0];
        } catch (err) {
          rethrowMappedInbox(err);
        }
        let entity: Record<string, unknown> | null = null;
        if (salesChannelEntityId) {
          const entRows = await tx.query(
            `SELECT e.id, e.name, e.platform, e.username, e.phone, ` +
              `e.link, e."isActive", e."logoUrl" ` +
              `FROM "SalesChannelEntity" e ` +
              `WHERE e.tenant_id = $1 AND e.id = $2 LIMIT 1`,
            [tenantId, salesChannelEntityId],
          );
          entity = entRows.length
            ? {
                id: entRows[0].id as string,
                name: entRows[0].name as string,
                platform: entRows[0].platform as string | null,
                username: entRows[0].username as string | null,
                phone: entRows[0].phone as string | null,
                link: entRows[0].link as string | null,
                isActive: entRows[0].isActive as boolean,
                logoUrl: entRows[0].logoUrl as string | null,
              }
            : null;
        }
        return { ...mapSafeConnectionRow(updated), salesChannelEntity: entity };
      },
      WRITE_OPTIONS,
    );
  }

  /** Best-effort audit insert (caller keeps its catch/warn). */
  async createAuditLogWrite(
    tenantId: string,
    action: string,
    channel: string | null,
    entityId: string | null,
    actorUserId: string | null,
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        await tx.query(
          `INSERT INTO "InboxAuditLog" AS al ` +
            `(tenant_id, id, action, channel, "entityId", "actorUserId", ` +
            `metadata, "createdAt") ` +
            `VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, ${NOW_UTC}) ` +
            `RETURNING al.id`,
          [
            tenantId,
            randomUUID(),
            action,
            channel,
            entityId,
            actorUserId,
            metadata ? JSON.stringify(metadata) : null,
          ],
        );
      },
      WRITE_OPTIONS,
    );
  }
}
