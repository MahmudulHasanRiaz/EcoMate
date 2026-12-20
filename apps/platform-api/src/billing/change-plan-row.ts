import type { PlatformTx } from '../database';

/**
 * Platform P9-C: locally-declared interface for the tenants
 * module's PlatformTx plan-change leg, `changePlanRow(tx, ...)`.
 * PCR apply (plan-change-requests.money) and quotes accept
 * (billing.money) code against this shape. WIRED at P9
 * integration: TenantsService implements changePlanRow +
 * prepareChangePlanRow as an adapter over batch B's free
 * function (tenants/tenants.money.drizzle.ts) — tax snapshot,
 * couponsAvailable, close-out prepare recipe, descriptor as
 * extra in-tx audit row, slug refresh as afterCommit. A flag-ON
 * apply/accept therefore runs whole-op on one tx; if the leg
 * were ever missing, resolveChangePlanRow still fails closed
 * BEFORE opening a tx — never a tx-split around the Prisma
 * changePlan, never a silent Prisma fallback on a money flag.
 *
 * Assumed contract for batch B:
 * - Signature mirrors TenantsService.changePlan(id, dto, actorId)
 *   with the caller's PlatformTx first. Input fields are exactly
 *   ChangePlanDto's (planVersionId / effectiveAt / keepAddOnIds /
 *   couponCode); keepAddOnIds undefined = no add-on choice.
 * - Runs ENTIRELY on the caller's tx: guard reads, subscription
 *   lock + snapshot check, trial add-on selection, proration
 *   credit, tenant/subscription switch, plan + close-out
 *   invoices, coupon redemption. Same errors/messages as
 *   changePlan. It must NOT open its own transaction, call
 *   Prisma, or make external calls inside the tx.
 * - External legs are split out: the metered close-out usage
 *   fetch (HTTP today) belongs in the optional
 *   prepareChangePlanRow(tenantId, input, actorId), which the
 *   caller runs BEFORE opening the tx and passes back as the
 *   opaque `prepared` argument; post-commit legs (entitlement
 *   refresh push, non-audit notifications) return as
 *   result.afterCommit, invoked by the caller after COMMIT.
 *   afterCommit must be non-throwing (refresh-push warn pattern):
 *   the money tx is already committed when it runs.
 * - Audit: changePlanRow inserts its own AuditLog rows in-tx
 *   (tenant.plan.change / .scheduled / addon.trial-selection,
 *   email-balance extra-audit precedent); the caller's D1
 *   descriptor covers only the PCR-applied / quote-accepted row.
 *   Actor attribution comes from actorId (PLATFORM) — the caller
 *   has already minted an operator money context.
 *
 * Batch B shape (tenants/tenants.money.drizzle.ts): a FREE
 * function changePlanRow(tx, tenantId, params, actor?) whose
 * params additionally require couponsAvailable + tax snapshot
 * and accept prepared closeOut/closeOutFor; result carries slug
 * (refresh) and no afterCommit; its audit is
 * changePlanAuditDescriptor(result). The TenantsService adapter
 * bridges exactly that delta to THIS interface, so callers and
 * their D1 descriptors stay as written.
 */

export interface ChangePlanRowInput {
  planVersionId: string;
  effectiveAt?: 'immediate' | 'next_period';
  /** Undefined = no add-on choice; [] = keep none. */
  keepAddOnIds?: string[];
  couponCode?: string;
}

export interface ChangePlanRowResult {
  /** Post-commit intents (refresh push etc.), non-throwing. */
  afterCommit?: () => Promise<void>;
  [key: string]: unknown;
}

export type ChangePlanRowFn = (
  tx: PlatformTx,
  tenantId: string,
  input: ChangePlanRowInput,
  actorId?: string,
  prepared?: unknown,
) => Promise<ChangePlanRowResult>;

export type PrepareChangePlanRowFn = (
  tenantId: string,
  input: ChangePlanRowInput,
  actorId?: string,
) => Promise<unknown>;

export interface ChangePlanRowProvider {
  changePlanRow: ChangePlanRowFn;
  prepareChangePlanRow?: PrepareChangePlanRowFn;
}

/**
 * Resolve the tenants service's changePlanRow leg, bound to the
 * service. Throws (fail-closed, pre-tx) when the leg is absent
 * — a money flag ON without the tx form is a wiring error, not
 * a reason to split the operation.
 */
export function resolveChangePlanRow(
  tenants: unknown,
): ChangePlanRowProvider {
  const candidate = tenants as Partial<ChangePlanRowProvider> | null;
  if (!candidate || typeof candidate.changePlanRow !== 'function') {
    throw new Error(
      'changePlanRow(tx) is not available on TenantsService — ' +
        'the plan-change money closure cannot run whole-op ' +
        'without the tenants tx form (platform P9)',
    );
  }
  return {
    changePlanRow: candidate.changePlanRow.bind(tenants),
    prepareChangePlanRow:
      typeof candidate.prepareChangePlanRow === 'function'
        ? candidate.prepareChangePlanRow.bind(tenants)
        : undefined,
  };
}
