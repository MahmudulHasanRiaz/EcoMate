import type { TransactionClient } from '../database/shared-types';
import {
  findDeliveredTransition,
  resolveRevenueEvent,
  type TimelineEntry,
} from '../business-analytics/metric-contract';

/**
 * Chunk 1, Piece A — the SINGLE home for deriving Order.firstDeliveredAt /
 * revenueDate / revenueDateSource from (timeline, max Dispatch.deliveredAt).
 *
 * The rule is metric-contract.resolveRevenueEvent, reproduced exactly —
 * never re-implemented per writer:
 * - revenueDate = the LATEST parseable 'Delivered' timeline transition
 *   (latest-timestamp-wins, ties break toward the later array entry,
 *   unparseable timestamps ignored); else the MAX Dispatch.deliveredAt
 *   across the order's dispatches (dispatch fallback); else NULL.
 * - revenueDateSource = 'timeline' | 'dispatch' | NULL (NULL = unrecognised).
 * - firstDeliveredAt = the EARLIEST parseable 'Delivered' timeline
 *   transition (timeline only — the dispatch fallback never sets it).
 *
 * Deliberate scoping (the contract's other date rules are NOT folded in):
 * - Partial recognition (resolvePartialRecognition: latest 'Partial'
 *   transition, only when current status is 'Partial') is a separate
 *   fallback in computePnl — a Partial order with no Delivered transition
 *   keeps revenueDate NULL here; the sibling analytics pieces keep the
 *   JS partial fallback.
 * - Return reversals (resolveReturn, Return.receivedAt) are event-dated
 *   separately; a returned order KEEPS its revenueDate.
 * - A status of 'Delivered' with NO 'Delivered' timeline entry (e.g. the
 *   returns mark-original-delivered entry carries newValue only, and the
 *   CSV importer writes status 'COMPLETED') stays unrecognised unless a
 *   dispatch delivers — exactly as the JS contract reads it.
 *
 * Inherited contract quirk, reproduced faithfully (do NOT "fix" here):
 * findDeliveredTransition matches on entry.status only, with no entry-type
 * filter — so an entry that merely CARRIES status='Delivered' counts, e.g.
 * the trash() audit entry on a Delivered order, or the ignored-signal note
 * in the courier webhook. If the contract ever filters by type, this file
 * (and the backfill) must change with it — that is why every writer calls
 * these helpers instead of inlining the rule.
 *
 * Writer contract:
 * - Timeline writers use recognitionPatchFromTimeline(newTimeline) and
 *   spread it into the SAME order.update/create that writes the timeline.
 *   The patch is {} when the timeline has no Delivered entry, so a
 *   dispatch-fallback value is never clobbered by a status change.
 * - Dispatch writers use refreshOrderRecognition(tx, orderId) after a
 *   deliveredAt write/clear/retract/reassign/delete: it re-reads the live
 *   timeline + MAX(dispatch.deliveredAt) in the caller's transaction and
 *   writes the full derivation, skipping the update when nothing changed
 *   (so a refresh never bumps updatedAt on a no-op).
 */

export interface RecognitionDates {
  firstDeliveredAt: Date | null;
  revenueDate: Date | null;
  revenueDateSource: 'timeline' | 'dispatch' | null;
}

function asTimelineEntries(timeline: unknown): TimelineEntry[] {
  return Array.isArray(timeline) ? (timeline as TimelineEntry[]) : [];
}

/** Parse an entry timestamp; null when missing or unparseable. */
function entryDate(e: TimelineEntry): Date | null {
  if (!e || e.timestamp === undefined || e.timestamp === null) return null;
  const d =
    e.timestamp instanceof Date ? e.timestamp : new Date(e.timestamp);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Earliest parseable 'Delivered' transition (ties: first array entry). */
function findFirstDeliveredTransition(
  timeline: TimelineEntry[],
): TimelineEntry | null {
  let best: TimelineEntry | null = null;
  let bestTime = Infinity;
  for (const e of timeline) {
    if (!e || e.status !== 'Delivered') continue;
    const d = entryDate(e);
    if (!d) continue;
    const t = d.getTime();
    if (t < bestTime) {
      best = e;
      bestTime = t;
    }
  }
  return best;
}

/**
 * Full derivation from a timeline + the order's MAX Dispatch.deliveredAt.
 * The revenue half delegates to resolveRevenueEvent (single source of
 * truth); firstDeliveredAt is the earliest timeline delivery.
 */
export function deriveRecognition(
  timeline: unknown,
  dispatchDeliveredAt: Date | string | null | undefined,
  currentStatus?: string,
): RecognitionDates {
  const entries = asTimelineEntries(timeline);
  const first = findFirstDeliveredTransition(entries);
  const rev = resolveRevenueEvent({
    timeline: entries,
    dispatchDeliveredAt: dispatchDeliveredAt ?? null,
    currentStatus,
  });
  return {
    firstDeliveredAt: first ? entryDate(first) : null,
    revenueDate: rev.revenueDate,
    revenueDateSource: rev.revenueDateSource,
  };
}

/**
 * Timeline-only derivation (no dispatch read): the patch for order.update /
 * order.create calls that write a new timeline array. Returns {} when the
 * timeline has no parseable 'Delivered' entry — the caller spreads it, so
 * existing (e.g. dispatch-fallback) columns are left untouched.
 */
export function recognitionPatchFromTimeline(
  timeline: unknown,
): Partial<RecognitionDates> {
  const entries = asTimelineEntries(timeline);
  if (!findDeliveredTransition(entries)) return {};
  const first = findFirstDeliveredTransition(entries);
  const latest = findDeliveredTransition(entries)!;
  return {
    firstDeliveredAt: first ? entryDate(first) : null,
    revenueDate: entryDate(latest),
    revenueDateSource: 'timeline',
  };
}

/**
 * Dispatch-side refresh: re-derive from the LIVE timeline + MAX
 * Dispatch.deliveredAt inside the caller's transaction (covers the
 * dispatch-fallback set, the RETURNED retraction that clears deliveredAt,
 * a dispatch reassign/delete that moves the MAX, and the
 * timeline-wins-over-dispatch precedence). Skips the write when the
 * derived values equal the stored ones.
 */
export async function refreshOrderRecognition(
  tx: TransactionClient,
  orderId: string,
): Promise<void> {
  const order = await tx.order.findFirst({
    where: { id: orderId },
    select: {
      timeline: true,
      firstDeliveredAt: true,
      revenueDate: true,
      revenueDateSource: true,
    },
  });
  if (!order) return;
  const agg = await tx.dispatch.aggregate({
    where: { orderId },
    _max: { deliveredAt: true },
  });
  const derived = deriveRecognition(
    order.timeline,
    agg._max.deliveredAt ?? null,
  );
  const same = (a: Date | null, b: Date | null): boolean =>
    (a === null && b === null) ||
    (a !== null && b !== null && a.getTime() === b.getTime());
  // Prisma reads these nullable columns as Date | null, never undefined;
  // `?? null` normalizes partial selects (and mocks) so an unset column
  // compares equal to a derived NULL instead of forcing a no-op write
  // (which would bump updatedAt on every refresh).
  const storedFirst = order.firstDeliveredAt ?? null;
  const storedRevenue = order.revenueDate ?? null;
  const storedSource = order.revenueDateSource ?? null;
  if (
    same(derived.firstDeliveredAt, storedFirst) &&
    same(derived.revenueDate, storedRevenue) &&
    derived.revenueDateSource === storedSource
  ) {
    return;
  }
  await tx.order.update({
    where: { id: orderId },
    data: {
      firstDeliveredAt: derived.firstDeliveredAt,
      revenueDate: derived.revenueDate,
      revenueDateSource: derived.revenueDateSource,
    },
  });
}
