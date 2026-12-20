import { randomUUID } from 'node:crypto';
import {
  mintSystemContext,
  type PlatformAuditDescriptor,
  type PlatformTx,
} from '../database';
import { wallTime, type JobsDeps } from './jobs.reads.drizzle';

/**
 * Drizzle/SQL-first write path for billing-job sweeps (closure
 * `jobs.sweeps`, purpose `jobs.write` — already registered,
 * system-only, operationClass 'write'; platform P9-A). Pure
 * functions on a PlatformTx minted via withPlatform under
 * SYSTEM identity; parameterized pure SQL only. Every write tx
 * carries ONE D1 audit descriptor inserted by the facade in
 * the same tx, fail-closed (no audit, no mutation). The Prisma
 * path keeps its post-commit best-effort AuditService.record()
 * byte-identical; the SQL path never calls it. Audit gains at
 * flip (Boss call, DEC-27 soak): transitions/rolls/reminder
 * claims that Prisma left unaudited gain one SYSTEM audit row
 * each; existing job audits keep action/entity/after and move
 * in-tx with actorType SYSTEM (Prisma: PLATFORM, actorId null).
 *
 * Registered P9 integration: closure `jobs.sweeps` (env
 * PLATFORM_DRIZZLE_CLOSURE_JOBS_SWEEPS, OFF) + env companions.
 * Purpose `jobs.write` was already registered. Flag OFF =
 * Prisma byte-identical; jobsSweepsEnabled() snapshot-guards
 * fail-to-Prisma.
 *
 * CONVERTED (BillingJobsService lifecycle writes):
 * subscription+tenant transition pairs (trial free/free-months
 * ACTIVE rolls, trial PAID activation, trial PAST_DUE,
 * trial-plan PAST_DUE, paid metered/fixed renewal ACTIVE,
 * period-ended PAST_DUE, cancel-at-period-end), pending plan
 * apply pair, subscription period rolls (metered/fixed free
 * + zero-bill, decrement exactly once), InvoiceReminder
 * once-only claims (trial-ending/expired, renewal, invoice
 * due/overdue, margin-critical, email expiry warning).
 *
 * Closure grain: one tenant/subscription transition per tx —
 * the Prisma $transaction pair shape. Mail, invoice creation
 * (billing.money), pricing resolution, usage fetch and other
 * external/module legs stay outside the tx in the service,
 * exactly where Prisma had them; a scan read (jobs.reads)
 * never shares a tx with the per-row write (probe/mail gap).
 *
 * Exactly-once: reminder claims are INSERT ... ON CONFLICT
 * (tenantId, kind, referenceId) DO NOTHING — a concurrent tick
 * that already claimed returns false and the caller does not
 * count it (Prisma threw P2002 after the mail; email warn
 * already caught it, the other sites now match that shape).
 * Free-period decrement is conditional on
 * freePeriodsRemaining > 0 (Prisma decremented unconditionally
 * from a stale scan read and could go negative under a double
 * tick); a lost decrement throws JobsSweepConflictError and
 * rolls back — the next tick re-scans. Transition/roll
 * updates assert RETURNING row presence (Prisma P2025 parity:
 * a vanished row fails the tx, never a silent half-apply).
 *
 * PINNED on Prisma (delegated, other modules):
 * offers.recordRedemption coupon tx
 * (offers module, P8 pin), billingMode.applyPaidDeposit txs
 * (billing.money SQL form applyPaidDepositSql is unexported —
 * export it there, never duplicate money logic here),
 * invoices.createInvoice (billing.money), pricing
 * resolve/fetchPeriodUsage, ceilings.checkTenant,
 * maxHeld.snapshotPricedLimits, margins.getDashboard,
 * quotes.expireDue, retention cleanup, email/sms balance
 * expire/reconcile (email/sms-balance.money, P7). tenants
 * .updateStatus (grace suspend/cancel + trial-plan suspend)
 * converted P10-D: tenants.lifecycle Tx form
 * (tenants/tenants.lifecycle.drizzle.ts), SYSTEM job identity,
 * mail/refresh post-commit; flag OFF until coordinator
 * registers closure + purpose.
 */

export const JOBS_SWEEPS_CLOSURE = 'jobs.sweeps' as const;

/** Flag check, fail-to-Prisma (snapshot guard, P7/P8 shape). */
export function jobsSweepsEnabled(deps: JobsDeps): boolean {
  if (!deps.platformDb || !deps.closureFlags) return false;
  const known = deps.closureFlags
    .snapshot()
    .some((state) => state.key === (JOBS_SWEEPS_CLOSURE as string));
  return known && deps.closureFlags.isEnabled(JOBS_SWEEPS_CLOSURE);
}

/** Run one jobs sweep write with its D1 audit descriptor. */
export function runJobsSweep<T>(
  deps: JobsDeps,
  job: string,
  audit: PlatformAuditDescriptor | ((result: T) => PlatformAuditDescriptor),
  fn: (tx: PlatformTx) => Promise<T>,
): Promise<T> {
  return deps.platformDb!.withPlatform(
    mintSystemContext({
      job,
      purpose: 'jobs.write',
      operationClass: 'write',
    }),
    fn,
    { audit },
  );
}

/** A conditional sweep claim lost a race; tx rolled back, retry next tick. */
export class JobsSweepConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JobsSweepConflictError';
  }
}

// Whitelist: field name -> column + cast. Dynamic identifiers
// come only from this fixed map, never from caller strings.
const SUBSCRIPTION_FIELDS = {
  status: ['"status"', '::"SubscriptionStatus"'],
  trialEndsAt: ['"trialEndsAt"', '::timestamp'],
  currentPeriodStart: ['"currentPeriodStart"', '::timestamp'],
  currentPeriodEnd: ['"currentPeriodEnd"', '::timestamp'],
  freePeriodsRemaining: ['"freePeriodsRemaining"', '::int'],
  cancelAtPeriodEnd: ['"cancelAtPeriodEnd"', '::boolean'],
  canceledAt: ['"canceledAt"', '::timestamp'],
  endedAt: ['"endedAt"', '::timestamp'],
  planVersionId: ['"planVersionId"', ''],
  pendingPlanVersionId: ['"pendingPlanVersionId"', ''],
  pendingPlanEffectiveAt: ['"pendingPlanEffectiveAt"', '::timestamp'],
  entitlementsSnapshot: ['"entitlementsSnapshot"', '::jsonb'],
} as const;

const TENANT_FIELDS = {
  status: ['"status"', '::"TenantStatus"'],
  trialEndsAt: ['"trialEndsAt"', '::timestamp'],
  graceEndsAt: ['"graceEndsAt"', '::timestamp'],
  planVersionId: ['"planVersionId"', ''],
} as const;

export type SubscriptionSweepFields = Partial<
  Record<keyof typeof SUBSCRIPTION_FIELDS, string | number | boolean | Date | null | Record<string, unknown>>
>;
export type TenantSweepFields = Partial<
  Record<keyof typeof TENANT_FIELDS, string | Date | null>
>;

function bindValue(value: unknown): unknown {
  if (value instanceof Date) return wallTime(value);
  if (value !== null && typeof value === 'object') {
    return JSON.stringify(value);
  }
  return value;
}

async function updateRow(
  tx: PlatformTx,
  table: 'Subscription' | 'Tenant',
  id: string,
  fields: Record<string, unknown>,
  whitelist: Record<string, readonly [string, string]>,
  now: Date,
  extraWhere = '',
  extraParams: unknown[] = [],
): Promise<boolean> {
  const sets: string[] = [];
  const params: unknown[] = [id];
  for (const [field, value] of Object.entries(fields)) {
    const column = whitelist[field];
    if (!column) {
      throw new Error(`Jobs sweep field not whitelisted: ${table}.${field}`);
    }
    params.push(bindValue(value));
    sets.push(`${column[0]} = $${params.length}${column[1]}`);
  }
  params.push(wallTime(now));
  sets.push(`"updatedAt" = $${params.length}::timestamp`);
  const rows = await tx.query(
    `UPDATE "${table}" SET ${sets.join(', ')} WHERE id = $1${extraWhere} ` +
      'RETURNING id',
    [...params, ...extraParams],
  );
  return rows.length > 0;
}

/**
 * Subscription+tenant transition pair in one tx (the Prisma
 * $transaction([...]) shape). Either row vanished = throw,
 * whole pair rolls back.
 */
export async function applySubscriptionTenantTransition(
  tx: PlatformTx,
  input: {
    subscriptionId: string;
    tenantId: string;
    subscription: SubscriptionSweepFields;
    tenant: TenantSweepFields;
    now: Date;
  },
): Promise<void> {
  const subOk = await updateRow(
    tx,
    'Subscription',
    input.subscriptionId,
    input.subscription,
    SUBSCRIPTION_FIELDS,
    input.now,
  );
  if (!subOk) {
    throw new JobsSweepConflictError(
      `Subscription ${input.subscriptionId} no longer exists`,
    );
  }
  const tenantOk = await updateRow(
    tx,
    'Tenant',
    input.tenantId,
    input.tenant,
    TENANT_FIELDS,
    input.now,
  );
  if (!tenantOk) {
    throw new JobsSweepConflictError(
      `Tenant ${input.tenantId} no longer exists`,
    );
  }
}

/**
 * Pending next-period plan apply: subscription plan switch +
 * entitlements snapshot, tenant planVersionId mirror. Prisma
 * ran the pair as two sequential updates (non-atomic); one tx
 * here is an atomicity gain at flip.
 */
export async function applyPendingPlan(
  tx: PlatformTx,
  input: {
    subscriptionId: string;
    tenantId: string;
    pendingPlanVersionId: string;
    entitlementsSnapshot: Record<string, unknown>;
    now: Date;
  },
): Promise<void> {
  await applySubscriptionTenantTransition(tx, {
    subscriptionId: input.subscriptionId,
    tenantId: input.tenantId,
    subscription: {
      planVersionId: input.pendingPlanVersionId,
      pendingPlanVersionId: null,
      pendingPlanEffectiveAt: null,
      entitlementsSnapshot: input.entitlementsSnapshot,
    },
    tenant: { planVersionId: input.pendingPlanVersionId },
    now: input.now,
  });
}

/**
 * Period roll with no invoice (free period / zero bill).
 * decrementFreePeriods is conditional on a positive counter —
 * exactly-once under a double tick; losing the race throws
 * JobsSweepConflictError (rollback, no audit, next tick
 * re-scans) instead of Prisma's unconditional decrement.
 */
export async function rollSubscriptionPeriod(
  tx: PlatformTx,
  input: {
    subscriptionId: string;
    currentPeriodStart: Date;
    currentPeriodEnd: Date;
    decrementFreePeriods?: boolean;
    now: Date;
  },
): Promise<void> {
  if (input.decrementFreePeriods) {
    const rows = await tx.query(
      'UPDATE "Subscription" SET "currentPeriodStart" = $2::timestamp, ' +
        '"currentPeriodEnd" = $3::timestamp, ' +
        '"freePeriodsRemaining" = "freePeriodsRemaining" - 1, ' +
        '"updatedAt" = $4::timestamp ' +
        'WHERE id = $1 AND "freePeriodsRemaining" > 0 RETURNING id',
      [
        input.subscriptionId,
        wallTime(input.currentPeriodStart),
        wallTime(input.currentPeriodEnd),
        wallTime(input.now),
      ],
    );
    if (rows.length === 0) {
      throw new JobsSweepConflictError(
        `Subscription ${input.subscriptionId} has no free period left to consume`,
      );
    }
    return;
  }
  const ok = await updateRow(
    tx,
    'Subscription',
    input.subscriptionId,
    {
      currentPeriodStart: input.currentPeriodStart,
      currentPeriodEnd: input.currentPeriodEnd,
    },
    SUBSCRIPTION_FIELDS,
    input.now,
  );
  if (!ok) {
    throw new JobsSweepConflictError(
      `Subscription ${input.subscriptionId} no longer exists`,
    );
  }
}

/**
 * InvoiceReminder once-only claim. Returns true when this
 * caller inserted the row, false when a concurrent tick
 * already claimed it (unique tenantId+kind+referenceId).
 * sentAt binds the claim wall time (Prisma @default(now())).
 */
export async function claimReminder(
  tx: PlatformTx,
  input: {
    tenantId: string;
    kind: string;
    referenceId: string;
    now: Date;
  },
): Promise<boolean> {
  const rows = await tx.query(
    'INSERT INTO "InvoiceReminder" (id, "tenantId", kind, "referenceId", "sentAt") ' +
      'VALUES ($1, $2, $3, $4, $5::timestamp) ' +
      'ON CONFLICT ("tenantId", kind, "referenceId") DO NOTHING RETURNING id',
    [
      randomUUID(),
      input.tenantId,
      input.kind,
      input.referenceId,
      wallTime(input.now),
    ],
  );
  return rows.length > 0;
}

/**
 * Sentinel: reminder already claimed — throw inside the sweep
 * tx to roll back so the D1 audit row is not written for a
 * duplicate claim; the service catches it and returns false.
 */
export class ReminderAlreadyClaimedError extends Error {
  constructor() {
    super('InvoiceReminder already claimed');
    this.name = 'ReminderAlreadyClaimedError';
  }
}
