import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import {
  mapMessageRow,
  type InboxMessageRow,
} from './inbox-drizzle.repository';

/**
 * Packet34-B — inbox webhook-ingest owning closures, D-safe
 * subset only (Boss inbox D1-D8 still pending; design:
 * prisma-migration/INBOX-CLAIM-OUTBOX-DESIGN.md). Flag OFF,
 * fail-to-Prisma, no DDL, no send-behaviour change:
 * - NO stuck-QUEUED sweep (D4), NO SENDING status (D5), NO
 *   parts-shape change (D3), NO lease change (D1): claim/
 *   outbox legs stay exactly as packet28/29 left them.
 * - Messaging-window + website-config reads were already
 *   converted (packet29-D / packet14); not repeated here.
 *
 * Converted whole-operation legs under 'inbox.webhook-ingest'
 * (coordinator registers key + env companions; cast until
 * then, unknown key fails to Prisma in prod):
 * - ingestInbound's ledger+conversation+message transaction
 *   WHOLE (D7's recommended shape, decision-independent: it
 *   is already one atomic Prisma tx, converted without
 *   splitting; the pre-tx customer-name fetch stays Prisma
 *   because it reads accessTokenEnc — secret columns are
 *   never selected here — and auto-reply/publish stay after
 *   commit). Echo-of-own-send claim and quote resolve ride
 *   inside the same tx exactly as today.
 * - maybeAutoReply (channels) DB legs WHOLE in one tx:
 *   conversation FOR UPDATE serialises dedupe+cooldown+
 *   create+conversation-preview; publish/enqueue after
 *   commit, existing order. Today those are separate
 *   autocommits with check-then-create races.
 * - ingestStatus rank-guarded conditional update + fetch as
 *   ONE statement (UPDATE ... RETURNING; the rank guard was
 *   already atomic, the fetch could race a newer status).
 * - ingestReadWatermark / ingestDeliveryWatermark whole:
 *   conversation resolve + monotonic watermark + bulk status
 *   flip in one tx (watermark advance is conditional in SQL,
 *   not read-check-write).
 * - ingestMessageEdit as one jsonb-merge UPDATE (Prisma leg
 *   overwrites whole metadata from a stale read — flag-ON
 *   that could wipe a live metadata.send claim stamp).
 * - ingestReaction target lookup (read-only).
 * 'inbox.reaction-record' (separate key: recordReaction is
 * shared by webhook ingest AND staff sendReaction, whose
 * provider call stays outside/before): delete or atomic
 * upsert on the (tenant,message,actorKey) unique instead of
 * findFirst-then-create/update.
 *
 * Pinned flag-ON divergences (golden-asserted): conversation
 * upsert ON CONFLICT removes the Prisma upsert unique-race
 * P2002 (message no longer lost to a concurrent first
 * message on the thread); echo/edit metadata jsonb-merge
 * instead of stale whole-overwrite; tenant predicate added
 * where Prisma updated by id alone (echo claim, auto-reply
 * preview, watermark); auto-reply dedupe/cooldown errors no
 * longer swallowed (.catch(()=>null) today) — they abort the
 * tx and surface to ingest's existing auto-reply warn catch,
 * so no reply is created on a failed dedupe check;
 * clientMessageId/autoReplyRuleId metadata match is ->>
 * text equality (a non-string JSON value would match its
 * text form; Prisma path-equals would not); reaction upsert
 * updates actorType on the actorKey unique (Prisma
 * findFirst includes actorType, so a same-actorKey/
 * different-actorType row P2002s today); tie stabilisations
 * (echo candidates + rules gain id tiebreaker); 23505 ->
 * P2002 / 23503 -> P2003 coded errors preserve caller shapes.
 *
 * REFUSED here: postMessage whole-op (catalog product
 * resolve is another domain's reads, enqueue sits BETWEEN
 * create and conversation update today so atomicising
 * reorders the D4 crash window, dedupe-heal re-enqueue and
 * websiteChatEnabled ride other closures — needs its own
 * design, not a leg swap); InboxService.maybeAutoReply
 * (rides postMessage, no production caller found);
 * findByClientMessageId standalone (postMessage heal +
 * visitor paths); visitor/website ops, OAuth/connect,
 * provider/token legs, recordProviderEvent audit path.
 *
 * Tenant isolation: withTenant GUC + FORCE RLS AND explicit
 * tenant_id = $1 on every statement. SQL-first parameterized
 * pure SQL on tx.query; TIMESTAMP(3) wall-as-UTC. No
 * external call inside any tx. Golden:
 * __tests__/packet34b-inbox-webhook-ingest.golden.spec.ts.
 */

// Coordinator registers both keys + env companions in the
// packet34 integration packet (not touched here).
const WEBHOOK_KEY = 'inbox.webhook-ingest' as ClosureKey;
const REACTION_KEY = 'inbox.reaction-record' as ClosureKey;

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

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

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function coded(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

/** 23505 -> P2002, 23503 -> P2003 (Prisma shapes); else raw. */
function rethrowMapped(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505') throw coded('P2002', 'Unique constraint failed (inbox webhook)', err);
  if (code === '23503') throw coded('P2003', 'Foreign key constraint failed (inbox webhook)', err);
  throw err;
}

export interface IngestInboundTxInput {
  channel: string;
  connectionId: string;
  externalThreadId: string;
  externalMessageId: string;
  body: string;
  customerName?: string | null;
  customerPhone?: string | null;
  providerEventId: string;
  metadata: Record<string, unknown>;
  replyToExternalMessageId?: string | null;
  direction: 'INBOUND' | 'OUTBOUND';
  /** richPreview computed by the service (shared both paths). */
  preview: string;
  providerTimestamp?: Date | null;
}

export class InboxWebhookDrizzleRepository {
  constructor(
    private readonly database: Pick<DatabaseService, 'withTenant'>,
  ) {}

  /**
   * Ledger + conversation upsert + (echo claim | quote +
   * message create) in ONE withTenant tx — the exact unit
   * the Prisma $transaction owns today. Returns the stored/
   * claimed message, or null for a true duplicate delivery.
   * Unique races throw coded P2002 (caller maps to false).
   */
  async ingestInboundTx(
    tenantId: string,
    input: IngestInboundTxInput,
  ): Promise<InboxMessageRow | null> {
    const inbound = input.direction === 'INBOUND';
    try {
      return await this.database.withTenant(
        tenantId,
        async (tx) => {
          const seen = await tx.query(
            `SELECT e.id FROM "InboxWebhookEvent" e ` +
              `WHERE e.tenant_id = $1 AND e.provider = $2 AND e."eventId" = $3`,
            [tenantId, input.channel, input.providerEventId],
          );
          if (seen.length) {
            const existing = await tx.query(
              `SELECT m.id FROM "InboxMessage" m ` +
                `WHERE m.tenant_id = $1 AND m."externalMessageId" = $2`,
              [tenantId, input.externalMessageId],
            );
            if (existing.length) return null; // true duplicate
            // Ledger without message: heal (no new ledger row).
          } else {
            await tx.query(
              `INSERT INTO "InboxWebhookEvent" AS e ` +
                `(tenant_id, id, provider, "eventId", payload, "processedAt", "createdAt") ` +
                `VALUES ($1, gen_random_uuid()::text, $2, $3, $4::jsonb, ${NOW_UTC}, ${NOW_UTC})`,
              [
                tenantId,
                input.channel,
                input.providerEventId,
                JSON.stringify({ externalMessageId: input.externalMessageId }),
              ],
            );
          }
          const convRows = await tx.query(
            `INSERT INTO "InboxConversation" AS c ` +
              `(tenant_id, id, "connectionId", channel, "externalThreadId", ` +
              `"customerName", "customerPhone", status, "unreadCount", ` +
              `"lastMessageAt", "lastMessagePreview", "createdAt", "updatedAt") ` +
              `VALUES ($1, gen_random_uuid()::text, $2, $3, $4, $5, $6, 'OPEN', ` +
              `CASE WHEN $8 THEN 1 ELSE 0 END, ${NOW_UTC}, $7, ${NOW_UTC}, ${NOW_UTC}) ` +
              `ON CONFLICT (tenant_id, "connectionId", "externalThreadId") DO UPDATE SET ` +
              `status = CASE WHEN $8 THEN 'OPEN' ELSE c.status END, ` +
              `"unreadCount" = c."unreadCount" + CASE WHEN $8 THEN 1 ELSE 0 END, ` +
              `"lastMessageAt" = ${NOW_UTC}, "lastMessagePreview" = $7, ` +
              `"customerName" = COALESCE($9, c."customerName"), ` +
              `"customerPhone" = COALESCE($10, c."customerPhone"), ` +
              `"updatedAt" = ${NOW_UTC} ` +
              `RETURNING c.id, c."customerName"`,
            [
              tenantId,
              input.connectionId,
              input.channel,
              input.externalThreadId,
              input.customerName ?? null,
              input.customerPhone ?? null,
              input.preview.slice(0, 200),
              inbound,
              input.customerName ? input.customerName : null,
              input.customerPhone ? input.customerPhone : null,
            ],
          );
          const conversation = convRows[0] as {
            id: string;
            customerName: string | null;
          };
          // Echo of our own send: claim the recent staff row
          // (same heuristic as the Prisma leg, in-tx).
          if (input.direction === 'OUTBOUND' && input.metadata.echo) {
            const anchor = input.providerTimestamp ?? new Date();
            const candidates = await tx.query(
              `SELECT ${MESSAGE_COLUMNS} FROM "InboxMessage" m ` +
                `WHERE m.tenant_id = $1 AND m."conversationId" = $2 ` +
                `AND m.direction = 'OUTBOUND' ` +
                `AND m.status IN ('QUEUED', 'SENT', 'DELIVERED', 'READ') ` +
                `AND m."createdAt" >= ($3::timestamptz AT TIME ZONE 'UTC') ` +
                `ORDER BY m."createdAt" DESC, m.id DESC LIMIT 10`,
              [
                tenantId,
                conversation.id,
                new Date(anchor.getTime() - 15 * 60_000).toISOString(),
              ],
            );
            const kindOf = (metadata: unknown) => {
              const att = asRecord(asRecord(metadata).attachment);
              return att.kind === 'photo' ? 'image' : String(att.kind ?? '');
            };
            const echoKind = kindOf(input.metadata);
            const norm = (body: string) =>
              ['[image]', '[video]', '[file]', 'Photo', ''].includes(body.trim())
                ? ''
                : body.trim();
            const match = (candidates as Array<Record<string, unknown>>)
              .map((row) => mapMessageRow(row))
              .find(
                (c) =>
                  c.externalMessageId !== input.externalMessageId &&
                  norm(c.body) === norm(input.body) &&
                  kindOf(c.metadata) === echoKind &&
                  (c.senderUserId ||
                    asRecord(c.metadata).clientMessageId),
              );
            if (match) {
              const rows = await tx.query(
                `UPDATE "InboxMessage" m SET ` +
                  `status = CASE WHEN m.status = 'QUEUED' THEN 'SENT' ELSE m.status END, ` +
                  `"externalMessageId" = COALESCE(m."externalMessageId", $3), ` +
                  `metadata = COALESCE(m.metadata, '{}'::jsonb) || ` +
                  `jsonb_build_object('echoExternalMessageId', $3::text), ` +
                  `"updatedAt" = ${NOW_UTC} ` +
                  `WHERE m.tenant_id = $1 AND m.id = $2 ` +
                  `RETURNING ${MESSAGE_COLUMNS}`,
                [tenantId, match.id, input.externalMessageId],
              );
              return rows.length ? mapMessageRow(rows[0]) : null;
            }
          }
          let quote: {
            replyToMessageId: string | null;
            quotedBody: string | null;
            quotedDirection: string | null;
            quotedSenderLabel: string | null;
          } = {
            replyToMessageId: null,
            quotedBody: null,
            quotedDirection: null,
            quotedSenderLabel: null,
          };
          if (input.replyToExternalMessageId) {
            const targets = await tx.query(
              `SELECT m.id, m.body, m.direction FROM "InboxMessage" m ` +
                `WHERE m.tenant_id = $1 AND m."conversationId" = $2 ` +
                `AND m."externalMessageId" = $3`,
              [tenantId, conversation.id, input.replyToExternalMessageId],
            );
            if (targets.length) {
              const target = targets[0] as {
                id: string;
                body: string;
                direction: string;
              };
              quote = {
                replyToMessageId: target.id,
                quotedBody: target.body.slice(0, 2000),
                quotedDirection: target.direction,
                quotedSenderLabel:
                  target.direction === 'INBOUND'
                    ? (conversation.customerName ??
                      input.customerName ??
                      'Customer')
                    : 'Store',
              };
            }
          }
          const rows = await tx.query(
            `INSERT INTO "InboxMessage" AS m ` +
              `(tenant_id, id, "conversationId", direction, body, ` +
              `"externalMessageId", status, "replyToMessageId", "quotedBody", ` +
              `"quotedDirection", "quotedSenderLabel", metadata, ` +
              `"createdAt", "updatedAt") ` +
              `VALUES ($1, gen_random_uuid()::text, $2, $3, $4, $5, $6, ` +
              `$7, $8, $9, $10, $11::jsonb, ${NOW_UTC}, ${NOW_UTC}) ` +
              `RETURNING ${MESSAGE_COLUMNS}`,
            [
              tenantId,
              conversation.id,
              input.direction,
              input.body,
              input.externalMessageId,
              inbound ? 'RECEIVED' : 'SENT',
              quote.replyToMessageId,
              quote.quotedBody,
              quote.quotedDirection,
              quote.quotedSenderLabel,
              Object.keys(input.metadata).length
                ? JSON.stringify(input.metadata)
                : null,
            ],
          );
          return mapMessageRow(rows[0]);
        },
        WRITE_OPTIONS,
      );
    } catch (err) {
      rethrowMapped(err);
    }
  }

  /**
   * Auto-reply DB legs whole: rules + dedupe + cooldown +
   * create + conversation preview in one tx, serialised on
   * the conversation row. Publish/enqueue stay with the
   * caller, after commit. Null = no reply (no rule, dedupe,
   * or cooldown — same outcomes as today).
   */
  async autoReplyTx(
    tenantId: string,
    input: {
      conversationId: string;
      channel: string;
      body: string;
      inboundMessageId: string;
    },
  ): Promise<{
    message: InboxMessageRow;
    ruleId: string;
    status: string;
  } | null> {
    try {
      return await this.database.withTenant(
        tenantId,
        async (tx) => {
          const conv = await tx.query(
            `SELECT c.id FROM "InboxConversation" c ` +
              `WHERE c.tenant_id = $1 AND c.id = $2 FOR UPDATE OF c`,
            [tenantId, input.conversationId],
          );
          if (!conv.length) {
            throw coded('P2025', 'Conversation not found (auto-reply)');
          }
          const rules = (await tx.query(
            `SELECT r.id, r."triggerKeywords", r."replyBody" ` +
              `FROM "InboxAutoReplyRule" r ` +
              `WHERE r.tenant_id = $1 AND r."isEnabled" = true ` +
              `AND (r.channel IS NULL OR r.channel = $2) ` +
              `ORDER BY r."createdAt" ASC, r.id ASC`,
            [tenantId, input.channel],
          )) as Array<{
            id: string;
            triggerKeywords: string[] | null;
            replyBody: string;
          }>;
          if (!rules.length) return null;
          const haystack = ` ${input.body.toLowerCase()} `;
          const rule = rules.find((r) =>
            (r.triggerKeywords ?? []).some(
              (k) => k.trim() && haystack.includes(k.trim().toLowerCase()),
            ),
          );
          if (!rule || !String(rule.replyBody ?? '').trim()) return null;
          const clientMessageId =
            `auto:${input.inboundMessageId}:${rule.id}`.slice(0, 100);
          const existing = await tx.query(
            `SELECT m.id FROM "InboxMessage" m ` +
              `WHERE m.tenant_id = $1 AND m."conversationId" = $2 ` +
              `AND m.metadata ->> 'clientMessageId' = $3 LIMIT 1`,
            [tenantId, input.conversationId, clientMessageId],
          );
          if (existing.length) return null;
          const recent = await tx.query(
            `SELECT m.id FROM "InboxMessage" m ` +
              `WHERE m.tenant_id = $1 AND m."conversationId" = $2 ` +
              `AND m.direction = 'OUTBOUND' ` +
              `AND m."createdAt" > ($3::timestamptz AT TIME ZONE 'UTC') ` +
              `AND m.metadata ->> 'autoReplyRuleId' = $4 LIMIT 1`,
            [
              tenantId,
              input.conversationId,
              new Date(Date.now() - 3600_000).toISOString(),
              rule.id,
            ],
          );
          if (recent.length) return null;
          const status = input.channel === 'WEBSITE' ? 'SENT' : 'QUEUED';
          const rows = await tx.query(
            `INSERT INTO "InboxMessage" AS m ` +
              `(tenant_id, id, "conversationId", direction, body, status, ` +
              `metadata, "createdAt", "updatedAt") ` +
              `VALUES ($1, gen_random_uuid()::text, $2, 'OUTBOUND', $3, $4, ` +
              `$5::jsonb, ${NOW_UTC}, ${NOW_UTC}) ` +
              `RETURNING ${MESSAGE_COLUMNS}`,
            [
              tenantId,
              input.conversationId,
              String(rule.replyBody),
              status,
              JSON.stringify({
                clientMessageId,
                autoReplyRuleId: rule.id,
                autoReply: true,
              }),
            ],
          );
          const message = mapMessageRow(rows[0]);
          await tx.query(
            `UPDATE "InboxConversation" c SET ` +
              `"lastMessageAt" = ($3::timestamptz AT TIME ZONE 'UTC'), ` +
              `"lastMessagePreview" = $4, "updatedAt" = ${NOW_UTC} ` +
              `WHERE c.tenant_id = $1 AND c.id = $2`,
            [
              tenantId,
              input.conversationId,
              message.createdAt.toISOString(),
              String(rule.replyBody).slice(0, 200),
            ],
          );
          return { message, ruleId: rule.id, status };
        },
        WRITE_OPTIONS,
      );
    } catch (err) {
      rethrowMapped(err);
    }
  }

  /**
   * Rank-guarded status flip + fetch in one statement.
   * allowedFrom is computed by the caller from the shared
   * rank table (same values both paths). Null = unknown id
   * or stale status (no publish, as today).
   */
  async applyStatusRank(
    tenantId: string,
    externalMessageId: string,
    mapped: string,
    allowedFrom: string[],
    error?: string,
  ): Promise<InboxMessageRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `UPDATE "InboxMessage" m SET status = $3, ` +
            `"lastError" = COALESCE($5, m."lastError"), ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE m.tenant_id = $1 AND m."externalMessageId" = $2 ` +
            `AND m.status = ANY($4::text[]) ` +
            `RETURNING ${MESSAGE_COLUMNS}`,
          [tenantId, externalMessageId, mapped, allowedFrom, error || null],
        );
        return rows.length ? mapMessageRow(rows[0]) : null;
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * Read watermark whole: resolve conversation (tenant+
   * connection+thread), resolve through (watermark, else
   * seen-mid createdAt — tenant-scoped, not conversation-
   * scoped, exactly as today — else now), monotonic
   * conditional advance, bulk SENT/DELIVERED -> READ.
   */
  async readWatermark(
    tenantId: string,
    input: {
      connectionId: string;
      externalThreadId: string;
      watermark?: Date | null;
      seenExternalMessageId?: string | null;
    },
  ): Promise<{ conversationId: string; through: Date } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const conv = await tx.query(
          `SELECT c.id FROM "InboxConversation" c ` +
            `WHERE c.tenant_id = $1 AND c."connectionId" = $2 ` +
            `AND c."externalThreadId" = $3`,
          [tenantId, input.connectionId, input.externalThreadId],
        );
        if (!conv.length) return null;
        const conversationId = (conv[0] as { id: string }).id;
        let through = input.watermark ?? null;
        if (!through && input.seenExternalMessageId) {
          const seen = await tx.query(
            `SELECT (m."createdAt" AT TIME ZONE 'UTC') AS "createdAt" ` +
              `FROM "InboxMessage" m ` +
              `WHERE m.tenant_id = $1 AND m."externalMessageId" = $2`,
            [tenantId, input.seenExternalMessageId],
          );
          if (seen.length) {
            const value = (seen[0] as { createdAt: unknown }).createdAt;
            through = value instanceof Date ? value : new Date(value as string);
          }
        }
        if (!through) through = new Date();
        const throughIso = through.toISOString();
        await tx.query(
          `UPDATE "InboxConversation" c SET ` +
            `"customerReadThroughAt" = ($3::timestamptz AT TIME ZONE 'UTC'), ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE c.tenant_id = $1 AND c.id = $2 ` +
            `AND (c."customerReadThroughAt" IS NULL OR ` +
            `c."customerReadThroughAt" < ($3::timestamptz AT TIME ZONE 'UTC'))`,
          [tenantId, conversationId, throughIso],
        );
        await tx.query(
          `UPDATE "InboxMessage" m SET status = 'READ', ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE m.tenant_id = $1 AND m."conversationId" = $2 ` +
            `AND m.direction = 'OUTBOUND' ` +
            `AND m.status IN ('SENT', 'DELIVERED') ` +
            `AND m."createdAt" <= ($3::timestamptz AT TIME ZONE 'UTC')`,
          [tenantId, conversationId, throughIso],
        );
        return { conversationId, through };
      },
      WRITE_OPTIONS,
    );
  }

  /** Delivery watermark whole: resolve + SENT -> DELIVERED. */
  async deliveryWatermark(
    tenantId: string,
    input: {
      connectionId: string;
      externalThreadId: string;
      watermark: Date;
    },
  ): Promise<{ conversationId: string } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const conv = await tx.query(
          `SELECT c.id FROM "InboxConversation" c ` +
            `WHERE c.tenant_id = $1 AND c."connectionId" = $2 ` +
            `AND c."externalThreadId" = $3`,
          [tenantId, input.connectionId, input.externalThreadId],
        );
        if (!conv.length) return null;
        const conversationId = (conv[0] as { id: string }).id;
        await tx.query(
          `UPDATE "InboxMessage" m SET status = 'DELIVERED', ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE m.tenant_id = $1 AND m."conversationId" = $2 ` +
            `AND m.direction = 'OUTBOUND' AND m.status = 'SENT' ` +
            `AND m."createdAt" <= ($3::timestamptz AT TIME ZONE 'UTC')`,
          [tenantId, conversationId, input.watermark.toISOString()],
        );
        return { conversationId };
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * Provider edit/delete as one jsonb-merge UPDATE (claim
   * stamp and every other metadata key survive). Null =
   * unknown external id.
   */
  async messageEdit(
    tenantId: string,
    externalMessageId: string,
    input: { body?: string | null; deleted?: boolean },
  ): Promise<InboxMessageRow | null> {
    const deleted = Boolean(input.deleted);
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `UPDATE "InboxMessage" m SET ` +
            `body = CASE WHEN $3 THEN '' WHEN $4::text IS NOT NULL THEN $4 ELSE m.body END, ` +
            `"deletedAt" = CASE WHEN $3 THEN ${NOW_UTC} ELSE m."deletedAt" END, ` +
            `"editedAt" = CASE WHEN $3 THEN m."editedAt" ELSE ${NOW_UTC} END, ` +
            `metadata = COALESCE(m.metadata, '{}'::jsonb) || $5::jsonb, ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE m.tenant_id = $1 AND m."externalMessageId" = $2 ` +
            `RETURNING ${MESSAGE_COLUMNS}`,
          [
            tenantId,
            externalMessageId,
            deleted,
            input.body ?? null,
            JSON.stringify(deleted ? { deleted: true } : { edited: true }),
          ],
        );
        return rows.length ? mapMessageRow(rows[0]) : null;
      },
      WRITE_OPTIONS,
    );
  }

  /** ingestReaction target lookup (id + conversation only). */
  async reactionTarget(
    tenantId: string,
    externalMessageId: string,
  ): Promise<{ id: string; conversationId: string } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT m.id, m."conversationId" FROM "InboxMessage" m ` +
            `WHERE m.tenant_id = $1 AND m."externalMessageId" = $2`,
          [tenantId, externalMessageId],
        );
        return rows.length
          ? (rows[0] as { id: string; conversationId: string })
          : null;
      },
      READ_OPTIONS,
    );
  }

  /**
   * Reaction record ('inbox.reaction-record'): empty emoji
   * deletes (tenant+message+actorType+actorKey, as today);
   * otherwise atomic upsert on (tenant,message,actorKey).
   */
  async recordReaction(
    tenantId: string,
    input: {
      messageId: string;
      actorType: string;
      actorKey: string;
      actorUserId?: string | null;
      emoji: string;
    },
  ): Promise<void> {
    try {
      await this.database.withTenant(
        tenantId,
        async (tx) => {
          if (!input.emoji) {
            await tx.query(
              `DELETE FROM "InboxMessageReaction" AS r ` +
                `WHERE r.tenant_id = $1 AND r."messageId" = $2 ` +
                `AND r."actorType" = $3 AND r."actorKey" = $4`,
              [tenantId, input.messageId, input.actorType, input.actorKey],
            );
            return;
          }
          await tx.query(
            `INSERT INTO "InboxMessageReaction" AS r ` +
              `(tenant_id, id, "messageId", "actorType", "actorKey", ` +
              `"actorUserId", emoji, "createdAt", "updatedAt") ` +
              `VALUES ($1, gen_random_uuid()::text, $2, $3, $4, $5, $6, ` +
              `${NOW_UTC}, ${NOW_UTC}) ` +
              `ON CONFLICT (tenant_id, "messageId", "actorKey") DO UPDATE SET ` +
              `"actorType" = EXCLUDED."actorType", ` +
              `"actorUserId" = EXCLUDED."actorUserId", ` +
              `emoji = EXCLUDED.emoji, "updatedAt" = ${NOW_UTC}`,
            [
              tenantId,
              input.messageId,
              input.actorType,
              input.actorKey,
              input.actorUserId ?? null,
              input.emoji,
            ],
          );
        },
        WRITE_OPTIONS,
      );
    } catch (err) {
      rethrowMapped(err);
    }
  }
}

function select(
  repository: InboxWebhookDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
  key: ClosureKey,
): { repository: InboxWebhookDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!flags.isClosureEnabled(key, tenantId)) return null;
  if (!repository) {
    throw new Error(
      `Closure "${key}" is enabled but DatabaseService ` +
        'is not wired into InboxModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

/** Dual-path selection ('inbox.webhook-ingest' only). */
export function inboxWebhookIngest(
  repository: InboxWebhookDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
) {
  return select(repository, flags, WEBHOOK_KEY);
}

/** Dual-path selection ('inbox.reaction-record' only). */
export function inboxReactionRecord(
  repository: InboxWebhookDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
) {
  return select(repository, flags, REACTION_KEY);
}
