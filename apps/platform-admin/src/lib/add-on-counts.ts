import type { SubscriptionAddOn } from '../types';

/**
 * One labelled add-on count model for tenant detail (console
 * P0, 2026-12-27): footprint, tab badge, KPI strips and the
 * add-ons section must all read the same numbers with the same
 * labels. Before this, footprint showed 22 (live), the tab
 * badge 16 (trial only) and the rows totalled 24 — three
 * unlabelled counts for one tenant.
 *
 *  live   = attached now (not ended) — the headline count
 *  billed = live and billing (incl. confirmed trial rows)
 *  trial  = live, trial-granted, not yet confirmed (not billed)
 *  ended  = history rows, never in the headline count
 */
export interface AddOnCounts {
  live: number;
  billed: number;
  trial: number;
  ended: number;
  total: number;
}

export function addOnCounts(
  rows: SubscriptionAddOn[],
  now: number = Date.now(),
): AddOnCounts {
  let billed = 0;
  let trial = 0;
  let ended = 0;
  for (const row of rows) {
    if (row.endedAt && new Date(row.endedAt).getTime() <= now) {
      ended += 1;
    } else if (row.trialGranted && !row.confirmedAt) {
      trial += 1;
    } else {
      billed += 1;
    }
  }
  return { live: billed + trial, billed, trial, ended, total: rows.length };
}

/** "6 billed · 16 trial · 2 ended" — zero legs omitted. */
export function addOnCountsLabel(counts: AddOnCounts): string {
  const parts: string[] = [];
  if (counts.billed > 0) parts.push(`${counts.billed} billed`);
  if (counts.trial > 0) parts.push(`${counts.trial} trial`);
  if (counts.ended > 0) parts.push(`${counts.ended} ended`);
  return parts.join(' · ');
}
