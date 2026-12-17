import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import type { PlatformTx } from '../database';
import type { AdDispatchRow } from './ad-dispatch.drizzle';

/**
 * Drizzle/SQL-first write path for ad dispatch (ad-dispatch.writes
 * closure, P5-E; follows the blog.writes pattern). Pure function on a
 * PlatformTx the caller minted via withPlatform under purpose
 * 'ad-dispatch.write', operationClass 'write' — no pool, no flag
 * logic, no Prisma fallback (flag-off is the rollback;
 * AdDispatchService wires the dual-path selection). Parameterized
 * pure SQL only.
 *
 * Converted: ONLY the operator retry (failed -> pending, fresh
 * ladder). It is the whole logical operation — pre-read, conditional
 * transition and response row on one tx; the AuditLog row is NOT
 * written here: the service passes the audit descriptor to
 * withPlatform and the facade inserts it in the same tx (D1
 * fail-closed). The Prisma path keeps its post-commit
 * audit.record(); this path must never call it (no double audit).
 *
 * P11-B CONVERTED (ad-dispatch.writes, SYSTEM identity — job/
 * trigger callers have no operator): enqueue exactly-once
 * (INSERT ON CONFLICT DO NOTHING + same-tx re-read; audit only
 * on actual creation via sentinel rollback), due selection +
 * attempt lead read (sentinel read legs on the write purpose),
 * attempt outcome updates (conditional on status='pending' +
 * expected attempts, D1 audit in-tx). The external send itself
 * and the secret access tokens (SettingsService) stay outside
 * any tx, pinned external; outcome divergence: a concurrent
 * operator retry/reset is no longer overwritten by a late
 * outcome write (Prisma updated unconditionally).
 * PINNED: the manual process endpoint's audit.record (send-run
 * closure) and SettingsService token config.
 *
 * Parity with AdDispatchService.retry's Prisma path: same 404 /
 * 409 messages, same reset fields (status pending, attempts 0,
 * lastError/nextRetryAt null; sentAt untouched, as Prisma left it),
 * updatedAt bumped (wall-time text bind, blog.writes convention).
 *
 * Deliberate divergence (concurrent double-retry only): the UPDATE
 * is conditional on status='failed', so a second concurrent retry
 * matches 0 rows and 409s with the fresh status instead of
 * re-resetting + double-auditing as the Prisma read-then-write
 * does. Single-operator behaviour is identical.
 */

export interface RetryDispatchResult {
  dispatch: AdDispatchRow;
  /** Pre-retry identity fields for the audit descriptor. */
  leadId: string;
  platform: string;
  eventName: string;
}

const SCALARS =
  'id, "leadId", platform, "eventName", status, attempts, ' +
  '"lastError", ("nextRetryAt" AT TIME ZONE \'UTC\') AS "nextRetryAt", ' +
  '("sentAt" AT TIME ZONE \'UTC\') AS "sentAt", ' +
  '("createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
  '("updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt"';

function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  const text = String(value);
  const naive = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(
    text,
  );
  return new Date(naive ? `${text.replace(' ', 'T')}Z` : text);
}

function toDateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

function mapRow(row: Record<string, unknown>): AdDispatchRow {
  return {
    id: row.id as string,
    leadId: row.leadId as string,
    platform: row.platform as string,
    eventName: row.eventName as string,
    status: row.status as string,
    attempts: row.attempts as number,
    lastError: row.lastError as string | null,
    nextRetryAt: toDateOrNull(row.nextRetryAt),
    sentAt: toDateOrNull(row.sentAt),
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

/** Operator retry of a terminal `failed` dispatch row. */
export async function retryDispatch(
  tx: PlatformTx,
  id: string,
): Promise<RetryDispatchResult> {
  const found = await tx.query(
    `SELECT ${SCALARS} FROM "AdDispatch" WHERE id = $1 LIMIT 1`,
    [id],
  );
  if (found.length === 0) {
    throw new NotFoundException('Dispatch not found');
  }
  const row = mapRow(found[0]);
  if (row.status !== 'failed') {
    throw new ConflictException(
      `Only a failed dispatch can be retried (current status: ${row.status})`,
    );
  }
  const now = new Date().toISOString().replace('Z', '');
  const updated = await tx.query(
    `UPDATE "AdDispatch" SET status = 'pending', attempts = 0, ` +
      `"lastError" = NULL, "nextRetryAt" = NULL, ` +
      `"updatedAt" = $2::timestamp ` +
      `WHERE id = $1 AND status = 'failed' RETURNING ${SCALARS}`,
    [id, now],
  );
  if (updated.length === 0) {
    // Lost a concurrent transition between the pre-read and the
    // conditional UPDATE: report the fresh state, never re-reset.
    const fresh = await tx.query(
      `SELECT status FROM "AdDispatch" WHERE id = $1 LIMIT 1`,
      [id],
    );
    if (fresh.length === 0) {
      throw new NotFoundException('Dispatch not found');
    }
    throw new ConflictException(
      `Only a failed dispatch can be retried (current status: ${fresh[0].status as string})`,
    );
  }
  return {
    dispatch: mapRow(updated[0]),
    leadId: row.leadId,
    platform: row.platform,
    eventName: row.eventName,
  };
}

/** Sentinel: read leg / no-create leg — rollback, no audit row. */
export class AdDispatchNoOp<T> extends Error {
  constructor(readonly result: T) {
    super('ad-dispatch no-op (rollback, no audit)');
    this.name = 'AdDispatchNoOp';
  }
}

function wallTime(value: Date): string {
  return value.toISOString().replace('Z', '');
}

/**
 * Idempotent enqueue: insert-unique on (leadId, platform,
 * eventName); a conflict re-reads the winner in the same tx
 * (created=false — caller sentinel-rolls-back so no audit row
 * lands for a re-fire, Prisma parity).
 */
export async function enqueueDispatchRow(
  tx: PlatformTx,
  leadId: string,
  platform: string,
  eventName: string,
): Promise<{ dispatch: AdDispatchRow; created: boolean }> {
  const now = wallTime(new Date());
  const inserted = await tx.query(
    'INSERT INTO "AdDispatch" (id, "leadId", platform, ' +
      '"eventName", status, attempts, "createdAt", "updatedAt") ' +
      "VALUES ($5, $1, $2, $3, 'pending', 0, " +
      '$4::timestamp, $4::timestamp) ' +
      `ON CONFLICT ("leadId", platform, "eventName") DO NOTHING ` +
      `RETURNING ${SCALARS}`,
    [leadId, platform, eventName, now, randomUUID()],
  );
  if (inserted.length > 0) {
    return { dispatch: mapRow(inserted[0]), created: true };
  }
  const existing = await tx.query(
    `SELECT ${SCALARS} FROM "AdDispatch" WHERE "leadId" = $1 ` +
      'AND platform = $2 AND "eventName" = $3 LIMIT 1',
    [leadId, platform, eventName],
  );
  return { dispatch: mapRow(existing[0]), created: false };
}

/** Due pending rows, oldest first (id ASC tiebreaker pinned). */
export async function dueDispatchRows(
  tx: PlatformTx,
  now: Date,
  limit: number,
): Promise<AdDispatchRow[]> {
  const rows = await tx.query(
    `SELECT ${SCALARS} FROM "AdDispatch" ` +
      "WHERE status = 'pending' " +
      'AND ("nextRetryAt" IS NULL OR "nextRetryAt" <= $1::timestamp) ' +
      'ORDER BY "createdAt" ASC, id ASC LIMIT $2',
    [wallTime(now), limit],
  );
  return rows.map(mapRow);
}

export interface DispatchLeadRow {
  id: string;
  name: string;
  contact: string;
  contactType: string;
  fbp: string | null;
  fbc: string | null;
  eventId: string | null;
  ttclid: string | null;
  tiktokEventId: string | null;
  ip: string | null;
  userAgent: string | null;
  createdAt: Date;
}

/** Lead payload for one attempt (consumed columns only), or null. */
export async function dispatchLeadRow(
  tx: PlatformTx,
  leadId: string,
): Promise<DispatchLeadRow | null> {
  const rows = await tx.query(
    'SELECT id, name, contact, "contactType", fbp, fbc, ' +
      '"eventId", ttclid, "tiktokEventId", ip, "userAgent", ' +
      '("createdAt" AT TIME ZONE \'UTC\') AS "createdAt" ' +
      'FROM "Lead" WHERE id = $1 LIMIT 1',
    [leadId],
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    id: row.id as string,
    name: row.name as string,
    contact: row.contact as string,
    contactType: row.contactType as string,
    fbp: row.fbp as string | null,
    fbc: row.fbc as string | null,
    eventId: row.eventId as string | null,
    ttclid: row.ttclid as string | null,
    tiktokEventId: row.tiktokEventId as string | null,
    ip: row.ip as string | null,
    userAgent: row.userAgent as string | null,
    createdAt: toDate(row.createdAt),
  };
}

/**
 * Outcome write after the external send: conditional on the row
 * still being the pending attempt we sent (status + attempts
 * CAS). False = a concurrent transition won; caller logs and
 * keeps its outcome bucket (the send already happened).
 */
export async function dispatchOutcomeRow(
  tx: PlatformTx,
  input: {
    id: string;
    expectedAttempts: number;
    status: string;
    attempts: number;
    lastError: string | null;
    nextRetryAt: Date | null;
    sentAt: Date | null;
    now: Date;
  },
): Promise<boolean> {
  const rows = await tx.query(
    'UPDATE "AdDispatch" SET status = $3, attempts = $4, ' +
      '"lastError" = $5, "nextRetryAt" = $6::timestamp, ' +
      '"sentAt" = COALESCE($7::timestamp, "sentAt"), ' +
      '"updatedAt" = $8::timestamp ' +
      "WHERE id = $1 AND status = 'pending' AND attempts = $2 " +
      'RETURNING id',
    [
      input.id,
      input.expectedAttempts,
      input.status,
      input.attempts,
      input.lastError,
      input.nextRetryAt ? wallTime(input.nextRetryAt) : null,
      input.sentAt ? wallTime(input.sentAt) : null,
      wallTime(input.now),
    ],
  );
  return rows.length > 0;
}
