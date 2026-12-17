import type { PlatformTx } from '../database';

/**
 * Drizzle/SQL-first read path for ad dispatch (ad-dispatch.reads
 * closure, P3-D; blog.reads pattern). Pure functions on a
 * PlatformTx; parameterized pure SQL only.
 *
 * Converted: ONLY the operator drawer read (listForLead — lead
 * existence + dispatch rows, one read-only tx).
 *
 * PINNED on Prisma (exactly-once dispatch surface — never split):
 * - enqueue existence/race re-reads guard the idempotent create.
 * - retry pre-read guards the failed->pending transition + audit.
 * - processDue due-row selection feeds sends; attempt() lead read
 *   feeds the sender payload. Converting the selection alone would
 *   split the dispatch closure from its outcome writes.
 * - Settings access-token config (getAdTrackingInternal) is
 *   secret-bearing and stays in SettingsService, pinned there.
 *
 * Shape: full AdDispatch scalars in Prisma key order; dates
 * timestamp(3) wall time = UTC via AT TIME ZONE 'UTC'. Ordering
 * createdAt ASC (specified) + id ASC tiebreaker (unspecified in
 * Prisma). No secret columns exist on AdDispatch/Lead selects here
 * (lead existence selects id only, as Prisma did).
 */

export interface AdDispatchRow {
  id: string;
  leadId: string;
  platform: string;
  eventName: string;
  status: string;
  attempts: number;
  lastError: string | null;
  nextRetryAt: Date | null;
  sentAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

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

/** Dispatch rows for a lead, or null when the lead does not exist. */
export async function listDispatchesForLead(
  tx: PlatformTx,
  leadId: string,
): Promise<AdDispatchRow[] | null> {
  const lead = await tx.query(`SELECT id FROM "Lead" WHERE id = $1 LIMIT 1`, [
    leadId,
  ]);
  if (lead.length === 0) return null;
  const rows = await tx.query(
    `SELECT id, "leadId", platform, "eventName", status, attempts, ` +
      `"lastError", ("nextRetryAt" AT TIME ZONE 'UTC') AS "nextRetryAt", ` +
      `("sentAt" AT TIME ZONE 'UTC') AS "sentAt", ` +
      `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
      `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt" ` +
      `FROM "AdDispatch" WHERE "leadId" = $1 ` +
      `ORDER BY "createdAt" ASC, id ASC`,
    [leadId],
  );
  return rows.map((row) => ({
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
  }));
}
