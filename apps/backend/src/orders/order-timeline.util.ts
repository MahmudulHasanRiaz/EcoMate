import type { TransactionClient } from '../database/shared-types';
import { refreshOrderRecognition } from './recognition-dates';

/**
 * Atomically append entries to `Order.timeline` (jsonb) inside the caller's
 * transaction.
 *
 * The timeline is an append-only audit trail but most writers do
 * read-modify-write: they read the array (often OUTSIDE the transaction that
 * writes it) and then replace the whole column. Two concurrent writers then
 * lose one side's entries permanently — e.g. a note added while a return is
 * being finalized. The SQL `||` operator appends to the LIVE row under the
 * row lock taken by this UPDATE, so no concurrent entry can ever be dropped.
 *
 * The append participates in the caller's transaction: a rollback removes the
 * appended entries together with the rest of the mutation.
 *
 * Chunk 1, Piece A: when an appended entry carries status='Delivered', the
 * revenue date moves under the analytics contract (latest Delivered
 * transition wins) — so the recognition columns are re-derived from the
 * live timeline + Dispatch MAX in the SAME transaction, via
 * refreshOrderRecognition. Entries without a 'Delivered' status cannot move
 * the date, so the re-derivation is skipped for them (the common case:
 * type-only notes). Callers that write the timeline by hand (updateStatus,
 * bulkStatusChange, create) stamp from their in-memory array instead —
 * see recognitionPatchFromTimeline.
 */
export async function appendOrderTimeline(
  tx: TransactionClient,
  orderId: string,
  entries: unknown[],
): Promise<void> {
  if (entries.length === 0) return;
  const payload = JSON.stringify(entries);
  await tx.$executeRaw`
    UPDATE "Order"
    SET "timeline" = COALESCE("timeline", '[]'::jsonb) || ${payload}::jsonb,
        "updatedAt" = NOW()
    WHERE "id" = ${orderId}
  `;
  const touchesDelivery = entries.some(
    (e) =>
      !!e &&
      typeof e === 'object' &&
      (e as Record<string, unknown>).status === 'Delivered',
  );
  if (!touchesDelivery) return;
  await refreshOrderRecognition(tx, orderId);
}
