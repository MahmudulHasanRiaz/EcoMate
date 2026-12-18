import { courierLabel, formatCollectedAt } from './dispatch-cancel-eligibility';
import type { DispatchCancelPlan } from './dispatch-cancel.service';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';
import { money, type MoneyValue } from '../common/finance/money';
import { CLOSED_DISPATCH_STATUSES } from './dispatch-cancel-eligibility';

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
      (outcome.response as { pickupFailed?: unknown } | null)?.pickupFailed ===
      true;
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

/**
 * Packet33-B residue (flag OFF, fail-to-Prisma; registry + env
 * companions coordinator-owned, keys proposed NOT registered):
 *  - 'dispatch-cancel.evaluate': evaluateOrder eligibility read
 *    (1 site). The read feeds prepare()'s irreversible courier
 *    push, which stays OUTSIDE any tx exactly as today; only the
 *    pre-tx read converts, tenant-predicated (Prisma relied on
 *    RLS alone). Closed-status set bound as text[].
 *  - 'dispatch-cancel.confirm': confirmManualPanelCancel
 *    (pre-read + CAS claim + timeline append + full-row return,
 *    3 sites). Claim + timeline + return run in ONE withTenant
 *    tx (Prisma $transaction parity); CAS predicate identical
 *    (MANUAL + panelCancelConfirmedAt IS NULL) plus tenant_id.
 *    Timeline entry is service-built, byte-identical; entries
 *    never carry status='Delivered' so appendOrderTimeline's
 *    recognition refresh is a no-op and not replicated (apply
 *    twin precedent). courierAmount is exact bignumber money
 *    (::text -> money(), DEC-13; never float). No credential /
 *    secret column selected (credentialSetId FK scalar only,
 *    as Prisma returns it).
 * Context rule (packet32-E pattern): SQL engages only with an
 * ALS tenant context; context-less callers stay Prisma (pinned
 * default-tenant RLS scope preserved). Enabled-but-unwired
 * throws. SQL-first parameterized pure SQL + RLS.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

function selectDispatchCancel(
  key: string,
  flags: ClosureFlagsService | undefined,
  repository: DispatchCancelDrizzleRepository | undefined,
): { repository: DispatchCancelDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null; // context-less: pinned Prisma leg
  if (!flags.isClosureEnabled(key as ClosureKey, tenantId)) return null;
  if (!repository) {
    throw new Error(
      `Closure "${key}" is enabled but DatabaseService is not wired ` +
        'into DispatchCancelModule; refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export const selectDispatchCancelEvaluate = (
  flags: ClosureFlagsService | undefined,
  repository: DispatchCancelDrizzleRepository | undefined,
) => selectDispatchCancel('dispatch-cancel.evaluate', flags, repository);

export const selectDispatchCancelConfirm = (
  flags: ClosureFlagsService | undefined,
  repository: DispatchCancelDrizzleRepository | undefined,
) => selectDispatchCancel('dispatch-cancel.confirm', flags, repository);

const ts = (col: string) =>
  `(${col} AT TIME ZONE 'UTC') AS "${col.replace(/"/g, '')}"`;
const FULL_COLUMNS = [
  'tenant_id AS "tenantId"',
  'id',
  '"orderId"',
  'courier::text AS courier',
  '"courierInvoiceRef"',
  '"consignmentId"',
  '"trackingCode"',
  '"trackingUrl"',
  'status::text AS status',
  '"courierStatus"',
  ts('"courierStatusAt"'),
  '"courierAmount"::text AS "courierAmount"',
  '"courierCancelRef"',
  ts('"courierCancelAt"'),
  '"courierCancelResponse"',
  '"courierCancelMode"::text AS "courierCancelMode"',
  ts('"panelCancelConfirmedAt"'),
  '"panelCancelConfirmedBy"',
  '"credentialSetId"',
  '"courierStoreShopId"',
  ts('"lastSyncedAt"'),
  ts('"handedOverAt"'),
  ts('"pickedUpAt"'),
  ts('"deliveredAt"'),
  '"productMapping"',
  'notes',
  ts('"flaggedAt"'),
  ts('"createdAt"'),
  ts('"updatedAt"'),
].join(', ');

const dateOrNull = (v: unknown): Date | null =>
  v == null ? null : v instanceof Date ? v : new Date(v as string);

export interface DispatchCancelRow {
  tenantId: string;
  id: string;
  orderId: string | null;
  courier: string;
  courierInvoiceRef: string | null;
  consignmentId: string | null;
  trackingCode: string | null;
  trackingUrl: string | null;
  status: string;
  courierStatus: string | null;
  courierStatusAt: Date | null;
  courierAmount: MoneyValue | null;
  courierCancelRef: string | null;
  courierCancelAt: Date | null;
  courierCancelResponse: unknown;
  courierCancelMode: string | null;
  panelCancelConfirmedAt: Date | null;
  panelCancelConfirmedBy: string | null;
  credentialSetId: string | null;
  courierStoreShopId: string | null;
  lastSyncedAt: Date | null;
  handedOverAt: Date | null;
  pickedUpAt: Date | null;
  deliveredAt: Date | null;
  productMapping: unknown;
  notes: string | null;
  flaggedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

function mapFullRow(r: Row): DispatchCancelRow {
  return {
    tenantId: r.tenantId as string,
    id: r.id as string,
    orderId: (r.orderId as string | null) ?? null,
    courier: r.courier as string,
    courierInvoiceRef: (r.courierInvoiceRef as string | null) ?? null,
    consignmentId: (r.consignmentId as string | null) ?? null,
    trackingCode: (r.trackingCode as string | null) ?? null,
    trackingUrl: (r.trackingUrl as string | null) ?? null,
    status: r.status as string,
    courierStatus: (r.courierStatus as string | null) ?? null,
    courierStatusAt: dateOrNull(r.courierStatusAt),
    courierAmount:
      r.courierAmount == null ? null : money(r.courierAmount as string),
    courierCancelRef: (r.courierCancelRef as string | null) ?? null,
    courierCancelAt: dateOrNull(r.courierCancelAt),
    courierCancelResponse: r.courierCancelResponse ?? null,
    courierCancelMode: (r.courierCancelMode as string | null) ?? null,
    panelCancelConfirmedAt: dateOrNull(r.panelCancelConfirmedAt),
    panelCancelConfirmedBy: (r.panelCancelConfirmedBy as string | null) ?? null,
    credentialSetId: (r.credentialSetId as string | null) ?? null,
    courierStoreShopId: (r.courierStoreShopId as string | null) ?? null,
    lastSyncedAt: dateOrNull(r.lastSyncedAt),
    handedOverAt: dateOrNull(r.handedOverAt),
    pickedUpAt: dateOrNull(r.pickedUpAt),
    deliveredAt: dateOrNull(r.deliveredAt),
    productMapping: r.productMapping ?? null,
    notes: (r.notes as string | null) ?? null,
    flaggedAt: dateOrNull(r.flaggedAt),
    createdAt: dateOrNull(r.createdAt),
    updatedAt: dateOrNull(r.updatedAt),
  };
}

export class DispatchCancelDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** evaluateOrder read: live dispatches for the order, oldest first. */
  async evaluateDispatches(tenantId: string, orderId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT id, courier::text AS courier, status::text AS status, ` +
            `"consignmentId", "trackingCode", ${ts('"pickedUpAt"')}, ` +
            `${ts('"handedOverAt"')}, ${ts('"deliveredAt"')}, "courierStatus", ` +
            `${ts('"courierStatusAt"')} FROM "Dispatch" ` +
            `WHERE tenant_id = $1 AND "orderId" = $2 ` +
            `AND status::text <> ALL($3::text[]) ` +
            `ORDER BY "createdAt" ASC, id ASC`,
          [tenantId, orderId, [...CLOSED_DISPATCH_STATUSES]],
        );
        return rows.map((r) => ({
          id: r.id as string,
          courier: r.courier as string,
          status: r.status as string,
          consignmentId: (r.consignmentId as string | null) ?? null,
          trackingCode: (r.trackingCode as string | null) ?? null,
          pickedUpAt: dateOrNull(r.pickedUpAt),
          handedOverAt: dateOrNull(r.handedOverAt),
          deliveredAt: dateOrNull(r.deliveredAt),
          courierStatus: (r.courierStatus as string | null) ?? null,
          courierStatusAt: dateOrNull(r.courierStatusAt),
        }));
      },
      READ_OPTIONS,
    );
  }

  /** confirmManualPanelCancel pre-read (service keeps throw logic). */
  async confirmCandidate(tenantId: string, dispatchId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT id, "orderId", courier::text AS courier, ` +
            `status::text AS status, ` +
            `"courierCancelMode"::text AS "courierCancelMode", ` +
            `"courierCancelRef", ${ts('"panelCancelConfirmedAt"')}, ` +
            `"panelCancelConfirmedBy" FROM "Dispatch" ` +
            `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, dispatchId],
        );
        if (!rows[0]) return null;
        const r = rows[0];
        return {
          id: r.id as string,
          orderId: (r.orderId as string | null) ?? null,
          courier: r.courier as string,
          status: r.status as string,
          courierCancelMode: (r.courierCancelMode as string | null) ?? null,
          courierCancelRef: (r.courierCancelRef as string | null) ?? null,
          panelCancelConfirmedAt: dateOrNull(r.panelCancelConfirmedAt),
          panelCancelConfirmedBy:
            (r.panelCancelConfirmedBy as string | null) ?? null,
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * CAS claim + timeline append + full-row return, ONE tx.
   * Null = claim lost (service throws its Conflict, parity).
   */
  async confirmClaim(
    tenantId: string,
    dispatchId: string,
    orderId: string,
    performedBy: string,
    now: Date,
    entry: Record<string, unknown>,
  ): Promise<DispatchCancelRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const claimed = await tx.query(
          `UPDATE "Dispatch" SET ` +
            `"panelCancelConfirmedAt" = ($3::timestamptz AT TIME ZONE 'UTC'), ` +
            `"panelCancelConfirmedBy" = $4, "updatedAt" = ${NOW_UTC} ` +
            `WHERE tenant_id = $1 AND id = $2 ` +
            `AND "courierCancelMode" = 'MANUAL'::"CourierCancelMode" ` +
            `AND "panelCancelConfirmedAt" IS NULL RETURNING id`,
          [tenantId, dispatchId, now.toISOString(), performedBy],
        );
        if (claimed.length === 0) return null;
        await tx.query(
          `UPDATE "Order" AS o SET ` +
            `timeline = COALESCE(o.timeline, '[]'::jsonb) || $3::jsonb, ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE o.tenant_id = $1 AND o.id = $2 RETURNING o.id AS id`,
          [tenantId, orderId, JSON.stringify([entry])],
        );
        const rows = await tx.query(
          `SELECT ${FULL_COLUMNS} FROM "Dispatch" ` +
            `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, dispatchId],
        );
        return rows[0] ? mapFullRow(rows[0]) : null;
      },
      WRITE_OPTIONS,
    );
  }
}
