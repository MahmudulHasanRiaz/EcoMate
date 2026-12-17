import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import {
  mapConversationRow,
  mapMessageRow,
  type InboxConversationRow,
  type InboxMessageRow,
} from './inbox-drizzle.repository';

/**
 * Packet28-D — inbox claim/outbox owning closure
 * ('inbox.claim-outbox', flag OFF, fail-to-Prisma).
 * Design: prisma-migration/INBOX-CLAIM-OUTBOX-DESIGN.md.
 *
 * The QUEUED InboxMessage row is the outbox record (no new
 * table, no DDL). Node attemptSend today reads QUEUED then
 * sends with no claim, so duplicate workers can double-send.
 * Flag-ON, the claim/ledger legs convert whole:
 * - claimSend: one withTenant tx, SELECT ... FOR UPDATE,
 *   QUEUED+OUTBOUND check, live-lease check, Go-compatible
 *   metadata.send stamp (claimOwner/claimUntil, 120s lease,
 *   actor/approvalState/idempotencyKey; existing parts
 *   preserved as-is). Commits BEFORE any external call.
 * - recordPartProgress / completeSend / failSend /
 *   releaseForRetry: single owner-fenced statements
 *   (status='QUEUED' AND metadata.send.claimOwner = owner),
 *   jsonb merge instead of stale whole-metadata overwrite.
 * - failSend(owner=null) is the markFailed leg: tenant-scoped
 *   (Prisma leg has no tenant predicate) and refuses to flip
 *   a row under a live claim (stale exhausted job vs new
 *   owner). Pinned divergences, golden-asserted.
 *
 * Exactly-once bound (no provider idempotency key exists):
 * at most one claim owner sends at a time; delivery is
 * at-least-once; at most the in-flight part can duplicate.
 * Lease expiry + fencing make a crashed/slow owner safe.
 *
 * NOT here (stay Prisma even flag-ON): connection/token read
 * (secret columns are never selected here), provider calls,
 * enqueue, postMessage create, ingest tx, echo-claim, webhook
 * status updates. Every converted leg is autocommit today; no
 * caller tx is split and no external call enters a tx.
 *
 * Packet29-D safe expansion (Boss inbox D1-D8 still pending;
 * none of these legs depends on them, no send behaviour
 * change, no claim-shape fork, no DDL): the two
 * messaging-window reads, the quoted-message lookup in
 * buildSendParts, and the quoteDelivered=false mark. The
 * last one matters flag-ON: the Prisma leg overwrites whole
 * metadata from the pre-claim snapshot, which would wipe the
 * claim stamp mid-send and fence the owner out of its own
 * ledger writes; the SQL leg jsonb-merges one key and
 * preserves metadata.send verbatim. Golden:
 * __tests__/packet29d-inbox-claim-outbox.golden.spec.ts.
 *
 * Tenant isolation: withTenant GUC + FORCE RLS AND explicit
 * tenant_id = $1 on every statement; cross-tenant id claims
 * as not_found. SQL-first parameterized pure SQL on tx.query;
 * TIMESTAMP(3) AT TIME ZONE 'UTC' (Prisma wall-time-as-UTC).
 * Golden: __tests__/packet28d-inbox-claim-outbox.golden.spec.ts.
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
/** Go sender parity (SENDS.md): 2m lease, extended per part. */
export const INBOX_CLAIM_LEASE_SECONDS = 120;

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

export type InboxClaimOutcome =
  | 'claimed'
  | 'already_claimed'
  | 'not_queued'
  | 'not_found';

export interface InboxClaimResult {
  outcome: InboxClaimOutcome;
  message?: InboxMessageRow;
  conversation?: Omit<InboxConversationRow, 'tags'>;
}

type Stamp = Record<string, unknown>;

function asRecord(value: unknown): Stamp {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Stamp)
    : {};
}

/** Stamp patch merged into metadata.send; null deletes a key. */
function stampPatch(patch: Stamp): string {
  return JSON.stringify(patch);
}

const OWNER_FENCE = `m.metadata -> 'send' ->> 'claimOwner' = $3`;
const LIVE_CLAIM = `(
  COALESCE(m.metadata -> 'send' ->> 'claimOwner', '') <> ''
  AND (m.metadata -> 'send' ->> 'claimUntil') IS NOT NULL
  AND (m.metadata -> 'send' ->> 'claimUntil')::timestamptz > now()
)`;
const MERGE_STAMP = `metadata = COALESCE(m.metadata, '{}'::jsonb) ||
  jsonb_build_object('send',
    COALESCE(m.metadata -> 'send', '{}'::jsonb) || $STAMP::jsonb)`;

export class InboxClaimOutboxDrizzleRepository {
  constructor(
    private readonly database: Pick<DatabaseService, 'withTenant'>,
  ) {}

  /**
   * Atomic QUEUED claim. Exactly one concurrent caller wins;
   * losers resolve already_claimed/not_queued/not_found and
   * must not call a provider. Existing send stamp fields
   * (parts, actor, approvalState) are preserved (Go parity).
   */
  async claimSend(
    tenantId: string,
    messageId: string,
    owner: string,
    leaseSeconds: number = INBOX_CLAIM_LEASE_SECONDS,
  ): Promise<InboxClaimResult> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${MESSAGE_COLUMNS} FROM "InboxMessage" m ` +
            `WHERE m.tenant_id = $1 AND m.id = $2 FOR UPDATE OF m`,
          [tenantId, messageId],
        );
        if (!rows.length) return { outcome: 'not_found' as const };
        const message = mapMessageRow(rows[0]);
        if (message.status !== 'QUEUED' || message.direction !== 'OUTBOUND') {
          return { outcome: 'not_queued' as const };
        }
        const metadata = asRecord(message.metadata);
        const send = asRecord(metadata.send);
        const claimUntil =
          typeof send.claimUntil === 'string'
            ? Date.parse(send.claimUntil)
            : NaN;
        if (
          typeof send.claimOwner === 'string' &&
          send.claimOwner !== '' &&
          send.claimOwner !== owner &&
          Number.isFinite(claimUntil) &&
          claimUntil > Date.now()
        ) {
          return { outcome: 'already_claimed' as const };
        }
        const convRows = await tx.query(
          `SELECT ${CONVERSATION_COLUMNS} FROM "InboxConversation" c ` +
            `WHERE c.tenant_id = $1 AND c.id = $2`,
          [tenantId, message.conversationId],
        );
        if (!convRows.length) return { outcome: 'not_found' as const };
        const now = new Date();
        const stamp: Stamp = {
          ...send,
          v: 1,
          idempotencyKey: `inbox-send-${messageId}`,
          actor:
            send.actor ??
            (message.senderUserId
              ? { kind: 'staff', userId: message.senderUserId }
              : { kind: 'staff' }),
          approvalState: send.approvalState ?? 'approved',
          claimOwner: owner,
          claimUntil: new Date(
            now.getTime() + leaseSeconds * 1000,
          ).toISOString(),
          updatedAt: now.toISOString(),
        };
        delete stamp.outcome;
        delete stamp.reason;
        delete stamp.nextAttemptAt;
        await tx.query(
          `UPDATE "InboxMessage" m SET ` +
            `metadata = COALESCE(m.metadata, '{}'::jsonb) || ` +
            `jsonb_build_object('send', $3::jsonb), ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE m.tenant_id = $1 AND m.id = $2`,
          [tenantId, messageId, JSON.stringify(stamp)],
        );
        return {
          outcome: 'claimed' as const,
          message: {
            ...message,
            metadata: { ...metadata, send: stamp },
          },
          conversation: mapConversationRow(convRows[0]),
        };
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * Persist delivered part keys + external id, extend lease.
   * applied=false when the claim was lost (fenced out).
   */
  async recordPartProgress(
    tenantId: string,
    messageId: string,
    owner: string,
    parts: string[],
    externalMessageId: string | null,
    leaseSeconds: number = INBOX_CLAIM_LEASE_SECONDS,
  ): Promise<boolean> {
    const now = new Date();
    const patch = stampPatch({
      parts,
      claimUntil: new Date(now.getTime() + leaseSeconds * 1000).toISOString(),
      updatedAt: now.toISOString(),
    });
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `UPDATE "InboxMessage" m SET ` +
            `"externalMessageId" = COALESCE($4, m."externalMessageId"), ` +
            `${MERGE_STAMP.replace('$STAMP', '$5')}, ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE m.tenant_id = $1 AND m.id = $2 ` +
            `AND m.status = 'QUEUED' AND ${OWNER_FENCE} RETURNING m.id`,
          [tenantId, messageId, owner, externalMessageId, patch],
        );
        return rows.length > 0;
      },
      WRITE_OPTIONS,
    );
  }

  /** QUEUED -> SENT under the claim owner; null when fenced out. */
  async completeSend(
    tenantId: string,
    messageId: string,
    owner: string,
    externalMessageId: string | null,
  ): Promise<InboxMessageRow | null> {
    const patch = stampPatch({
      claimOwner: null,
      claimUntil: null,
      outcome: 'sent',
      reason: null,
      nextAttemptAt: null,
      updatedAt: new Date().toISOString(),
    });
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `UPDATE "InboxMessage" m SET status = 'SENT', ` +
            `"externalMessageId" = COALESCE($4, m."externalMessageId"), ` +
            `attempts = m.attempts + 1, "lastError" = NULL, ` +
            `${MERGE_STAMP.replace('$STAMP', '$5')}, ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE m.tenant_id = $1 AND m.id = $2 ` +
            `AND m.status = 'QUEUED' AND ${OWNER_FENCE} ` +
            `RETURNING ${MESSAGE_COLUMNS}`,
          [tenantId, messageId, owner, externalMessageId, patch],
        );
        return rows.length ? mapMessageRow(rows[0]) : null;
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * QUEUED -> FAILED. With owner: owner-fenced terminal fail.
   * owner=null: markFailed leg — tenant-scoped, refuses rows
   * under a live claim. Returns whether a row flipped.
   */
  async failSend(
    tenantId: string,
    messageId: string,
    owner: string | null,
    reason: string,
    countAttempt: boolean,
  ): Promise<boolean> {
    const patch = stampPatch({
      claimOwner: null,
      claimUntil: null,
      outcome: 'failed',
      reason,
      nextAttemptAt: null,
      updatedAt: new Date().toISOString(),
    });
    const fence =
      owner !== null ? OWNER_FENCE : `NOT ${LIVE_CLAIM}`;
    const params: unknown[] =
      owner !== null
        ? [tenantId, messageId, owner, reason, countAttempt, patch]
        : [tenantId, messageId, reason, countAttempt, patch];
    const at = (n: number) => `$${owner !== null ? n : n - 1}`;
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `UPDATE "InboxMessage" m SET status = 'FAILED', ` +
            `"lastError" = ${at(4)}, ` +
            `attempts = m.attempts + CASE WHEN ${at(5)} THEN 1 ELSE 0 END, ` +
            `${MERGE_STAMP.replace('$STAMP', at(6))}, ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE m.tenant_id = $1 AND m.id = $2 ` +
            `AND m.status = 'QUEUED' AND ${fence} RETURNING m.id`,
          params,
        );
        return rows.length > 0;
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * Retryable failure: attempts+1, lastError, claim released,
   * row stays QUEUED for the queue's backoff retry.
   */
  async releaseForRetry(
    tenantId: string,
    messageId: string,
    owner: string,
    reason: string,
  ): Promise<boolean> {
    const patch = stampPatch({
      claimOwner: null,
      claimUntil: null,
      reason,
      updatedAt: new Date().toISOString(),
    });
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `UPDATE "InboxMessage" m SET ` +
            `attempts = m.attempts + 1, "lastError" = $4, ` +
            `${MERGE_STAMP.replace('$STAMP', '$5')}, ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE m.tenant_id = $1 AND m.id = $2 ` +
            `AND m.status = 'QUEUED' AND ${OWNER_FENCE} RETURNING m.id`,
          [tenantId, messageId, owner, reason, patch],
        );
        return rows.length > 0;
      },
      WRITE_OPTIONS,
    );
  }

  // ── Packet29-D safe send-path legs (see header) ──────────

  /**
   * Messaging-window leg 1: latest inbound createdAt for the
   * conversation (Prisma orderBy createdAt desc, id desc).
   * TIMESTAMP(3) wall-as-UTC, returned as a Date instant.
   */
  async lastInboundAt(
    tenantId: string,
    conversationId: string,
  ): Promise<Date | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT (m."createdAt" AT TIME ZONE 'UTC') AS "createdAt" ` +
            `FROM "InboxMessage" m ` +
            `WHERE m.tenant_id = $1 AND m."conversationId" = $2 ` +
            `AND m.direction = 'INBOUND' ` +
            `ORDER BY m."createdAt" DESC, m.id DESC LIMIT 1`,
          [tenantId, conversationId],
        );
        if (!rows.length) return null;
        const value = (rows[0] as { createdAt: unknown }).createdAt;
        return value instanceof Date ? value : new Date(value as string);
      },
      READ_OPTIONS,
    );
  }

  /**
   * Messaging-window leg 2 (TikTok 10-replies cap): outbound
   * SENT/DELIVERED/READ count strictly after the last inbound.
   * The bound is an instant; compare against the wall-as-UTC
   * column via AT TIME ZONE 'UTC' (exact Prisma gt parity).
   */
  async outboundRepliesSince(
    tenantId: string,
    conversationId: string,
    since: Date,
  ): Promise<number> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT count(*)::int AS n FROM "InboxMessage" m ` +
            `WHERE m.tenant_id = $1 AND m."conversationId" = $2 ` +
            `AND m.direction = 'OUTBOUND' ` +
            `AND m.status IN ('SENT', 'DELIVERED', 'READ') ` +
            `AND m."createdAt" > ($3::timestamptz AT TIME ZONE 'UTC')`,
          [tenantId, conversationId, since.toISOString()],
        );
        return Number((rows[0] as { n: unknown }).n);
      },
      READ_OPTIONS,
    );
  }

  /** Quoted-message lookup (buildSendParts): provider id + body. */
  async quotedMessageRef(
    tenantId: string,
    messageId: string,
  ): Promise<{ externalMessageId: string | null; body: string } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT m."externalMessageId", m.body FROM "InboxMessage" m ` +
            `WHERE m.tenant_id = $1 AND m.id = $2`,
          [tenantId, messageId],
        );
        if (!rows.length) return null;
        const row = rows[0] as {
          externalMessageId: string | null;
          body: string;
        };
        return { externalMessageId: row.externalMessageId, body: row.body };
      },
      READ_OPTIONS,
    );
  }

  /**
   * quoteDelivered=false after the plain-retry fallback.
   * Jsonb merge of the single key: every other metadata key,
   * including the live metadata.send claim stamp, survives
   * (the Prisma leg's stale whole-metadata overwrite would
   * wipe it flag-ON). No status/owner fence, exactly like
   * the Prisma updateMany it replaces.
   */
  async markQuoteUndelivered(
    tenantId: string,
    messageId: string,
  ): Promise<boolean> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `UPDATE "InboxMessage" m SET ` +
            `metadata = COALESCE(m.metadata, '{}'::jsonb) || ` +
            `jsonb_build_object('quoteDelivered', false), ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE m.tenant_id = $1 AND m.id = $2 RETURNING m.id`,
          [tenantId, messageId],
        );
        return rows.length > 0;
      },
      WRITE_OPTIONS,
    );
  }
}

/**
 * Dual-path selection ('inbox.claim-outbox' only). Enabled
 * but DatabaseService unwired throws — never silent Prisma
 * fallback. Flag OFF returns null: today's Prisma path.
 */
export function inboxClaimOutbox(
  repository: InboxClaimOutboxDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
): {
  repository: InboxClaimOutboxDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!flags.isClosureEnabled('inbox.claim-outbox', tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "inbox.claim-outbox" is enabled but DatabaseService ' +
        'is not wired into InboxModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}
