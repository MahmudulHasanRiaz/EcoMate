import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';

/**
 * Packet29-E — order-SMS exactly-once owning closure (proposed
 * key 'order-sms.exactly-once', flag OFF; registry + env
 * companions coordinator-owned, NOT edited here).
 *
 * Converted legs (11 Prisma sites; BullMQ enqueue + platform
 * relay send stay OUTSIDE any tx): enqueueInner setting rows +
 * order read + latest-transition + store_name as ONE read tx,
 * OrderSmsLog create (dedupe), enqueue-failed update; processor
 * log + transition-proof reads as ONE read tx, sent / attempt /
 * failed settling updates as conditional txs.
 *
 * Exactly-once: dedupe create is INSERT ... ON CONFLICT
 * (tenant_id, "dedupeKey") DO NOTHING RETURNING id — concurrent
 * same-transition enqueues produce exactly one log row/job
 * (Prisma: P2002 catch, same outcome, no aborted-tx noise).
 * Settling updates only transition out of 'queued': a duplicate
 * processor delivery can never overwrite a settled sent/failed
 * row or double-record attempts (Prisma updated unconditionally;
 * pinned hardening). Enqueue-failed likewise only from 'queued'.
 * Money: order.total Decimal(10,2) selected ::text exact and
 * formatted by formatDecimal2 (string arithmetic, NO Number()/
 * float — Prisma leg's Number(total).toFixed(2) is the pinned
 * divergence this fixes). costUnits/segments are INTEGER counts.
 * Context-less enqueue stays Prisma (selector in service);
 * processor tenant comes from the re-validated job payload.
 *
 * SQL-first: parameterized pure SQL, tenant_id = $1 explicit on
 * every statement + withTenant RLS GUC (Prisma legs relied on
 * RLS alone). TIMESTAMP(3) AT TIME ZONE 'UTC'; JSONB ::jsonb.
 */

const READ_OPTIONS = { accessMode: 'read-only', operationClass: 'read' } as const;
const WRITE_OPTIONS = { accessMode: 'read-write', operationClass: 'write' } as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;
type Row = Record<string, unknown>;

/** Exact decimal text -> 2dp string, string arithmetic only. */
export function formatDecimal2(text: string): string {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text.trim());
  if (!m) throw new Error(`formatDecimal2: not a decimal: ${text}`);
  const [, sign, int, frac = ''] = m;
  let cents = (frac + '00').slice(0, 2);
  let whole = int.replace(/^0+(?=\d)/, '');
  if (frac.length > 2 && frac[2] >= '5') {
    const bumped = (BigInt(whole) * 100n + BigInt(cents) + 1n).toString().padStart(3, '0');
    whole = bumped.slice(0, -2); cents = bumped.slice(-2);
  }
  const isZero = whole === '0' && cents === '00';
  return `${isZero ? '' : sign}${whole}.${cents}`;
}

export interface EnqueuePrecompute {
  settingRows: { type: string; enabled: boolean; config: unknown }[];
  order: {
    id: string; displayId: string; totalText: string;
    guestName: string | null; guestPhone: string | null;
    customerPhone: string | null; customerFirstName: string | null;
    customerLastName: string | null; courierTrackingCode: string | null;
    trashedAt: Date | null;
  } | null;
  storeName: string;
  latestTransitionId: string | null;
}

export interface CreateLogInput {
  orderId: string; displayId: string | null; eventType: string;
  fromStatus: string | null; toStatus: string; transitionId: string | null;
  recipient: string; message: string; status: string; segments: number;
  costUnits: number; dedupeKey: string; error: string | null;
  failed: boolean;
}

export interface ProcessorLog {
  id: string; orderId: string; displayId: string | null;
  eventType: string; transitionId: string | null; recipient: string;
  message: string; status: string; error: string | null;
  /** Real send attempts so far + outbox age anchor (circuit breaker). */
  attempts: number; createdAt: Date | string | null;
}

export class OrderSmsExactlyOnceDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** enqueueInner reads (4 sites) in one read-only tx. */
  async enqueuePrecompute(
    tenantId: string, channel: string, orderId: string, toStatus: string,
  ): Promise<EnqueuePrecompute> {
    return this.database.withTenant(tenantId, async (tx) => {
      const settingRows = await tx.query(
        `SELECT type, enabled, config FROM "NotificationSetting"
         WHERE tenant_id = $1 AND channel = $2 ORDER BY type, id`,
        [tenantId, channel],
      );
      const orders = await tx.query(
        `SELECT id, "displayId", total::text AS "totalText", "guestName", "guestPhone",
                "customerPhone", "customerFirstName", "customerLastName",
                "courierTrackingCode", ("trashedAt" AT TIME ZONE 'UTC') AS "trashedAt"
         FROM "Order" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [tenantId, orderId],
      );
      const store = await tx.query(
        `SELECT value FROM "SystemSetting" WHERE tenant_id = $1 AND key = 'store_name' LIMIT 1`,
        [tenantId],
      );
      const transition = await tx.query(
        `SELECT id FROM "OrderStatusTransition"
         WHERE tenant_id = $1 AND "orderId" = $2 AND "toStatus" = $3
         ORDER BY "occurredAt" DESC, "createdAt" DESC, id DESC LIMIT 1`,
        [tenantId, orderId, toStatus],
      );
      const o = orders[0] as Row | undefined;
      return {
        settingRows: settingRows as EnqueuePrecompute['settingRows'],
        order: o
          ? {
              id: o.id as string, displayId: o.displayId as string,
              totalText: o.totalText as string,
              guestName: (o.guestName as string) ?? null,
              guestPhone: (o.guestPhone as string) ?? null,
              customerPhone: (o.customerPhone as string) ?? null,
              customerFirstName: (o.customerFirstName as string) ?? null,
              customerLastName: (o.customerLastName as string) ?? null,
              courierTrackingCode: (o.courierTrackingCode as string) ?? null,
              trashedAt: o.trashedAt
                ? o.trashedAt instanceof Date ? o.trashedAt : new Date(o.trashedAt as string)
                : null,
            }
          : null,
        storeName: ((store[0]?.value as string) ?? '').trim() || 'EcoMate',
        latestTransitionId: (transition[0]?.id as string) ?? null,
      };
    }, READ_OPTIONS);
  }

  /** Dedupe create: returns new log id, or null = already queued. */
  async createLog(tenantId: string, input: CreateLogInput): Promise<string | null> {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `INSERT INTO "OrderSmsLog" (tenant_id, id, "orderId", "displayId", "eventType",
           "fromStatus", "toStatus", "transitionId", recipient, message, status,
           segments, "costUnits", attempts, "dedupeKey", error, "failedAt",
           "createdAt", "updatedAt")
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,0,$14,$15,
           CASE WHEN $16 THEN ${NOW_UTC} ELSE NULL END, ${NOW_UTC}, ${NOW_UTC})
         ON CONFLICT (tenant_id, "dedupeKey") DO NOTHING RETURNING id`,
        [
          tenantId, randomUUID(), input.orderId, input.displayId, input.eventType,
          input.fromStatus, input.toStatus, input.transitionId, input.recipient,
          input.message, input.status, input.segments, input.costUnits,
          input.dedupeKey, input.error, input.failed,
        ],
      );
      return rows.length ? (rows[0].id as string) : null;
    }, WRITE_OPTIONS);
  }

  /** Enqueue-failed mark, only while still queued. */
  async markEnqueueFailed(tenantId: string, id: string, error: string): Promise<void> {
    await this.database.withTenant(tenantId, async (tx) => {
      await tx.query(
        `UPDATE "OrderSmsLog" SET status = 'failed', error = $3,
           "failedAt" = ${NOW_UTC}, "updatedAt" = ${NOW_UTC}
         WHERE tenant_id = $1 AND id = $2 AND status = 'queued'`,
        [tenantId, id, error],
      );
    }, WRITE_OPTIONS);
  }

  /** Processor load (2 sites): log + transition proof, one tx. */
  async loadForSend(
    tenantId: string, logId: string,
  ): Promise<{ log: ProcessorLog | null; transitionExists: boolean }> {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT id, "orderId", "displayId", "eventType", "transitionId",
                recipient, message, status, error, attempts,
                ("createdAt" AT TIME ZONE 'UTC') AS "createdAt"
         FROM "OrderSmsLog" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [tenantId, logId],
      );
      if (!rows.length) return { log: null, transitionExists: false };
      const log = rows[0] as unknown as ProcessorLog;
      let transitionExists = true;
      if (log.transitionId) {
        const t = await tx.query(
          `SELECT id FROM "OrderStatusTransition" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, log.transitionId],
        );
        transitionExists = t.length > 0;
      }
      return { log, transitionExists };
    }, READ_OPTIONS);
  }

  async settleSent(
    tenantId: string, id: string,
    input: { attempts: number; segments: number; providerMessageId: string | null;
             providerResponse: unknown; remainingBalanceAfter: number },
  ): Promise<boolean> {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `UPDATE "OrderSmsLog" SET status = 'sent', attempts = $3, segments = $4,
           "costUnits" = $4, "providerMessageId" = $5, "providerResponse" = $6::jsonb,
           "remainingBalanceAfter" = $7, error = NULL, "sentAt" = ${NOW_UTC},
           "updatedAt" = ${NOW_UTC}
         WHERE tenant_id = $1 AND id = $2 AND status = 'queued' RETURNING id`,
        [tenantId, id, input.attempts, input.segments, input.providerMessageId,
         JSON.stringify(input.providerResponse), input.remainingBalanceAfter],
      );
      return rows.length > 0;
    }, WRITE_OPTIONS);
  }

  async recordAttempt(
    tenantId: string, id: string,
    input: { attempts: number; error: string; providerResponse?: unknown },
  ): Promise<boolean> {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = input.providerResponse !== undefined
        ? await tx.query(
            `UPDATE "OrderSmsLog" SET attempts = $3, error = $4,
               "providerResponse" = $5::jsonb, "updatedAt" = ${NOW_UTC}
             WHERE tenant_id = $1 AND id = $2 AND status = 'queued' RETURNING id`,
            [tenantId, id, input.attempts, input.error, JSON.stringify(input.providerResponse)],
          )
        : await tx.query(
            `UPDATE "OrderSmsLog" SET attempts = $3, error = $4, "updatedAt" = ${NOW_UTC}
             WHERE tenant_id = $1 AND id = $2 AND status = 'queued' RETURNING id`,
            [tenantId, id, input.attempts, input.error],
          );
      return rows.length > 0;
    }, WRITE_OPTIONS);
  }

  async settleFailed(
    tenantId: string, id: string,
    input: { attempts: number; error: string;
             providerResponse?: { remaining: number; segments: number } & Record<string, unknown> },
  ): Promise<boolean> {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = input.providerResponse !== undefined
        ? await tx.query(
            `UPDATE "OrderSmsLog" SET status = 'failed', attempts = $3, error = $4,
               "failedAt" = ${NOW_UTC}, "providerResponse" = $5::jsonb,
               "remainingBalanceAfter" = $6, segments = $7, "costUnits" = 0,
               "updatedAt" = ${NOW_UTC}
             WHERE tenant_id = $1 AND id = $2 AND status = 'queued' RETURNING id`,
            [tenantId, id, input.attempts, input.error,
             JSON.stringify(input.providerResponse),
             input.providerResponse.remaining, input.providerResponse.segments],
          )
        : await tx.query(
            `UPDATE "OrderSmsLog" SET status = 'failed', attempts = $3, error = $4,
               "failedAt" = ${NOW_UTC}, "updatedAt" = ${NOW_UTC}
             WHERE tenant_id = $1 AND id = $2 AND status = 'queued' RETURNING id`,
            [tenantId, id, input.attempts, input.error],
          );
      return rows.length > 0;
    }, WRITE_OPTIONS);
  }
}
