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
 * PINNED on Prisma (sends / exactly-once — never split):
 * - enqueue (idempotent create + race re-read) and processDue /
 *   attempt outcome updates: they feed / record external sends to
 *   Meta/TikTok with secret access tokens from SettingsService.
 * - the manual process endpoint's audit.record (send-run closure).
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
