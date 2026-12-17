import {
  courierLabel,
  formatCollectedAt,
} from './dispatch-cancel-eligibility';
import type { DispatchCancelPlan } from './dispatch-cancel.service';

/**
 * Packet29-A — DispatchCancelService.apply() SQL twin
 * (owning closure 'refunds.cancel-too', flag OFF,
 * fail-to-Prisma). Joins the caller's withTenant tx; never
 * opens its own. prepare() stays pre-tx and external (courier
 * push / eligibility read) exactly as on the Prisma path —
 * only the in-tx apply leg converts, so the refund + order
 * cancel + stock release + dispatch flip commit or roll back
 * together (refuse tx-split).
 *
 * Parity = DispatchCancelService.apply: per outcome, one
 * conditional flip (status <> 'CANCELLED') stamping
 * courierCancelRef/At/Mode/Response, MANUAL auto-confirm
 * (no reference, or PICKUP_FAILED dead booking) stamping
 * panelCancelConfirmedAt/By, otherwise the panel marker
 * stays NULL (pending); then ONE timeline append of all
 * audit entries (appendOrderTimeline's `||` live-row append;
 * entries never carry status='Delivered', so its recognition
 * refresh is a no-op here and is not replicated). Entry
 * strings/fields are byte-identical to the Prisma twin.
 * Pinned hardening: tenant_id = $1 + "orderId" predicates on
 * both statements (Prisma matched id only) — a cross-tenant
 * or cross-order plan flips/appends nothing. Timestamps bind
 * the app clock as timestamptz AT TIME ZONE 'UTC' (the
 * TIMESTAMP(3) convention); "updatedAt" bumps to the DB
 * clock as Prisma's @updatedAt does.
 *
 * SQL-first: parameterized pure SQL on tx.query ($1 tenant,
 * AS aliases, Rust-shareable), RLS defence in depth. A
 * null/undefined courier response writes SQL NULL (Prisma
 * DbNull for the optional Json column), never JSON 'null'.
 */

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

type Row = Record<string, unknown>;
export type DispatchCancelTx = {
  query: (sql: string, params?: unknown[]) => Promise<Row[]>;
};

export async function applyDispatchCancelInTx(
  tx: DispatchCancelTx,
  tenantId: string,
  plan: DispatchCancelPlan,
  actor?: string,
): Promise<void> {
  const outcomes = plan.outcomes ?? [];
  if (outcomes.length === 0) return;

  const now = new Date();
  const nowIso = now.toISOString();
  const performedBy = actor || 'system';
  const entries: Record<string, unknown>[] = [];
  for (const outcome of outcomes) {
    const label = courierLabel(outcome.courier);
    const pickupFailed =
      (outcome.response as { pickupFailed?: unknown } | null)
        ?.pickupFailed === true;
    // MANUAL outcomes with nothing owed in the courier panel
    // confirm themselves (mirrors the Prisma twin).
    const autoConfirmed =
      outcome.mode === 'MANUAL' && (!outcome.reference || pickupFailed);
    const hasResponse =
      outcome.response !== null && outcome.response !== undefined;

    const params: unknown[] = [
      tenantId,
      outcome.dispatchId,
      plan.orderId,
      outcome.reference,
      nowIso,
      outcome.mode,
    ];
    const bind = (value: unknown) => {
      params.push(value);
      return `$${params.length}`;
    };
    await tx.query(
      `UPDATE "Dispatch" AS d SET status = 'CANCELLED', ` +
        `"courierCancelRef" = $4, ` +
        `"courierCancelAt" = ($5::timestamptz AT TIME ZONE 'UTC'), ` +
        `"courierCancelMode" = $6::"CourierCancelMode", ` +
        `"courierCancelResponse" = ${hasResponse ? `${bind(JSON.stringify(outcome.response))}::jsonb` : 'NULL'}, ` +
        (autoConfirmed
          ? `"panelCancelConfirmedAt" = ($5::timestamptz AT TIME ZONE 'UTC'), ` +
            `"panelCancelConfirmedBy" = ${bind(performedBy)}, `
          : ``) +
        `"updatedAt" = ${NOW_UTC} ` +
        `WHERE d.tenant_id = $1 AND d.id = $2 AND d."orderId" = $3 ` +
        `AND d.status <> 'CANCELLED' ` +
        `RETURNING d.id AS id`,
      params,
    );

    if (outcome.mode === 'MANUAL' && pickupFailed) {
      entries.push({
        type: 'dispatch.cancelled',
        visibility: 'private',
        timestamp: nowIso,
        note:
          `Dispatch marked cancelled in EcoMate. The ${label} pickup had ` +
          `already failed, so the booking was already dead at the courier — ` +
          `no courier cancel was pushed and no panel cancellation is owed.`,
        performedBy,
        courier: outcome.courier,
        dispatchId: outcome.dispatchId,
        courierReference: outcome.reference,
        courierCancelMode: 'MANUAL',
        panelCancelPending: false,
      });
    } else if (outcome.mode === 'MANUAL' && outcome.reference) {
      entries.push({
        type: 'dispatch.cancelled',
        visibility: 'private',
        timestamp: nowIso,
        note:
          `Dispatch marked cancelled in EcoMate only. The ${label} booking ` +
          `${outcome.reference} is still active — it MUST be cancelled in ` +
          `the ${label} panel. Panel cancellation owed by ${performedBy} ` +
          `since ${formatCollectedAt(now)}.`,
        performedBy,
        courier: outcome.courier,
        dispatchId: outcome.dispatchId,
        courierReference: outcome.reference,
        courierCancelMode: 'MANUAL',
        panelCancelPending: true,
        panelCancelOwedBy: performedBy,
        panelCancelOwedAt: nowIso,
      });
    } else if (outcome.mode === 'MANUAL') {
      entries.push({
        type: 'dispatch.cancelled',
        visibility: 'private',
        timestamp: nowIso,
        note:
          `Dispatch marked cancelled in EcoMate. No ${label} booking ` +
          `reference was recorded, so no panel cancellation is owed.`,
        performedBy,
        courier: outcome.courier,
        dispatchId: outcome.dispatchId,
        courierCancelMode: 'MANUAL',
        panelCancelPending: false,
      });
    } else {
      entries.push({
        type: 'dispatch.cancelled',
        visibility: 'private',
        timestamp: nowIso,
        note:
          `Dispatch cancelled with ${label} ` +
          `(booking ${outcome.reference}) — the courier booking was cancelled ` +
          `as part of the order cancellation.`,
        performedBy,
        courier: outcome.courier,
        dispatchId: outcome.dispatchId,
        courierReference: outcome.reference,
        courierCancelMode: 'API',
        panelCancelPending: false,
      });
    }
  }

  if (entries.length > 0) {
    await tx.query(
      `UPDATE "Order" AS o SET ` +
        `timeline = COALESCE(o.timeline, '[]'::jsonb) || $3::jsonb, ` +
        `"updatedAt" = ${NOW_UTC} ` +
        `WHERE o.tenant_id = $1 AND o.id = $2 ` +
        `RETURNING o.id AS id`,
      [tenantId, plan.orderId, JSON.stringify(entries)],
    );
  }
}
