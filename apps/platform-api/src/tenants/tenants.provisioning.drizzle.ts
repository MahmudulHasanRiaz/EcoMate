import {
  BadRequestException,
  GoneException,
  NotFoundException,
} from "@nestjs/common";
import type { PlatformTx } from "../database";
import { mapTenant, TENANT_COLUMNS, type TenantRow } from "./tenants.drizzle";

/**
 * Drizzle/SQL-first provisioning/lifecycle/signup-sweep write path
 * (tenants.provisioning closure, platform P6-B; follows the
 * tenants.writes P5 pattern). Pure functions on a PlatformTx the
 * caller minted via withPlatform — this file opens no pool, holds no
 * flag logic, and never falls back to Prisma on error (flag-off is
 * the rollback; TenantLifecycleService / SignupService wire the
 * dual-path selection). Parameterized pure SQL only ($1
 * placeholders, Rust/SQLx-shareable); no raw-SQL escape hatch.
 * Secrets are never selected: SignupRequest reads/writes touch only
 * id/status/verificationExpiresAt/updatedAt (passwordHash and
 * verificationTokenHash never appear), TenantDomain writes touch
 * only status/updatedAt (verificationToken never appears).
 *
 * CENSUS (P5 pinned 15 provisioning + 7 signup; re-censused P6-B).
 * SAFE subset converted here — pure-DB, conditional and/or
 * idempotent, no external call inside the tx, no secret, no money:
 *  WIRED (editable dirs):
 *  - lifecycle softDelete: idempotent (already-DELETED is a no-write
 *    success; the service gates it behind a read tx so no audit row
 *    is written on the repeat, matching Prisma), conditional UPDATE
 *    so a concurrent delete wins exactly once. Audit already existed.
 *  - lifecycle restore: conditional on status='DELETED' + the exact
 *    deletedAt the operator saw + restore window; status re-derived
 *    in SQL exactly as Prisma (TRIAL iff trialEndsAt > now, else
 *    ACTIVE — preserved byte-for-byte, incl. the existing behaviour
 *    that a tenant deleted from PAYMENT_PENDING restores ACTIVE).
 *  - signup expireStale sweep: conditional bulk flip
 *    PENDING_EMAIL + verificationExpiresAt < now -> EXPIRED.
 *    AUDIT POLICY (the P5 blocker, resolved): a read-only EXISTS
 *    gate runs first; the write tx (and its one D1 audit row,
 *    action signup.expire_stale, after={expired:count}) runs ONLY
 *    when at least one row is stale. The normal 0-stale call writes
 *    nothing and audits nothing — no AuditLog spam per
 *    create/resend. Rows expiring between gate and assertAvailable
 *    behave exactly as on the Prisma path (sweep-then-check race
 *    class unchanged).
 *  PREPARED, NOT WIRED (provisioning/ is outside this batch's edit
 *  scope; coordinator wires ProvisioningService + registers the
 *  purpose — each function is one tx, mirroring today's per-update
 *  Prisma autocommit grain, external calls stay outside):
 *  - sweepStaleJobs: same gated-audit policy (60s tick, normally 0
 *    stale: read gate only, no write/audit; one audit row per
 *    non-empty sweep, after={failed:count}).
 *  - run() claim: conditional PENDING/FAILED -> RUNNING +
 *    attempts+1, claimed-count semantics identical to Prisma
 *    updateMany; claim+audit commit atomically before any external
 *    call (audit failure rolls the claim back, D1 fail-closed).
 *  - fail(): FAILED/step/error stamp, conditional on
 *    status<>'SUCCEEDED' (divergence: Prisma would overwrite a
 *    SUCCEEDED job if fail() raced completion; SQL refuses and
 *    returns the succeeded row unchanged — safer, Boss call at flip).
 *  - retry() reset: primary-domain PENDING + job
 *    PENDING/retrying/error=null in ONE tx (Prisma: two autocommits;
 *    atomicity gain, noted), conditional on job PENDING/FAILED
 *    (divergence: Prisma resets even a RUNNING job; SQL returns
 *    null and the caller returns the current job — safer).
 *
 * PINNED on Prisma (reasons):
 *  Provisioning (15): job create + ensureTenant/createTenantRow
 *  tenant+domain+subscription create (exactly-once identity,
 *  PAYMENT_PENDING/TRIAL entry, entitlements snapshot);
 *  attachPurchaseModules upsert / attachTrialAddOns createMany
 *  (entitlement grants); ensurePurchaseInvoice tx (money + coupon
 *  redemption + zero-total activation, delegated billing);
 *  seeded/preparing/completed step stamps + finalTenantStatus
 *  tenant update + domain ACTIVE (interleaved with central-auth,
 *  tenant bootstrap fetch carrying INTERNAL_SERVICE_SECRET +
 *  passwordHash, registry refresh, ready probe, welcome mail,
 *  balance grants — activation/routability gates, not pure steps);
 *  repairOwner domain ACTIVE (external/secret flow).
 *  Signup (7): create (passwordHash + verificationTokenHash
 *  secrets, central-auth, mail, provisioning trigger, compensating
 *  delete); verify VERIFIED flip (exactly-once provisioning claim;
 *  its EXPIRED flip alone is subsumed by expireStale semantics and
 *  stays with verify); resend token rotation + compensating
 *  restore (secret around mail send).
 *  Lifecycle: export/purge/purge-sweep (PII export, destructive,
 *  external purge fetch, secret), resetOwnerPassword (secret +
 *  external), tenants create/updateStatus/extendTrial/cancel/
 *  changePlan/repair/retry/impersonation (money/lifecycle/external,
 *  P5 census stands).
 *
 * Parity: validation order/messages match the Prisma paths;
 * updatedAt binds the caller's wall time (UTC text into
 * timestamp(3), the instant Prisma @updatedAt writes); dates return
 * as Date via AT TIME ZONE 'UTC'.
 */

function wallTime(value: Date): string {
  return value.toISOString().replace(/Z$/, "");
}

function toDateOrNull(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value;
  const text = String(value);
  const naive = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text);
  return new Date(naive ? `${text.replace(" ", "T")}Z` : text);
}

/** Prisma P2025 shape for a 0-row update of a missing record. */
function notFoundRace(model: string): Error & { code: string } {
  const err = new Error(
    "An operation failed because it depends on one or more records " +
      `that were required but not found. (${model})`,
  ) as Error & { code: string };
  err.code = "P2025";
  return err;
}

// ---------------------------------------------------------------------
// Tenant lifecycle (wired: TenantLifecycleService)
// ---------------------------------------------------------------------

export interface TenantLifecycleState {
  id: string;
  slug: string;
  status: string;
  deletedAt: Date | null;
}

/** Minimal lifecycle read (gate + pre-read). No secret columns exist
 *  on Tenant; only the four decision columns are selected anyway. */
export async function tenantLifecycleState(
  tx: PlatformTx,
  id: string,
): Promise<TenantLifecycleState | null> {
  const rows = await tx.query(
    'SELECT id, slug, status, ("deletedAt" AT TIME ZONE \'UTC\') AS "deletedAt" ' +
      'FROM "Tenant" WHERE id = $1 LIMIT 1',
    [id],
  );
  if (rows.length === 0) return null;
  return {
    id: String(rows[0].id),
    slug: String(rows[0].slug),
    status: String(rows[0].status),
    deletedAt: toDateOrNull(rows[0].deletedAt),
  };
}

export interface SoftDeleteResult {
  id: string;
  slug: string;
  deletedAt: Date;
  beforeStatus: string;
  /** True when a concurrent delete won the race (no write by us). */
  alreadyDeleted: boolean;
}

export async function softDeleteTenant(
  tx: PlatformTx,
  id: string,
  deletedAt: Date,
): Promise<SoftDeleteResult> {
  const tenant = await tenantLifecycleState(tx, id);
  if (!tenant) throw new NotFoundException("Tenant not found");
  if (tenant.status === "DELETED" && tenant.deletedAt) {
    return {
      id: tenant.id,
      slug: tenant.slug,
      deletedAt: tenant.deletedAt,
      beforeStatus: tenant.status,
      alreadyDeleted: true,
    };
  }
  const rows = await tx.query(
    'UPDATE "Tenant" SET status = \'DELETED\', "deletedAt" = $2, ' +
      '"suspendedAt" = NULL, "updatedAt" = $2 WHERE id = $1 ' +
      'AND NOT (status = \'DELETED\' AND "deletedAt" IS NOT NULL) ' +
      'RETURNING id, slug, ("deletedAt" AT TIME ZONE \'UTC\') AS "deletedAt"',
    [id, wallTime(deletedAt)],
  );
  if (rows.length === 0) {
    // Concurrent delete won between pre-read and UPDATE: idempotent
    // success with the winner's deletedAt (Prisma would have
    // overwritten deletedAt and audited again — divergence, noted).
    const winner = await tenantLifecycleState(tx, id);
    if (!winner) throw notFoundRace("Tenant");
    return {
      id: winner.id,
      slug: winner.slug,
      deletedAt: winner.deletedAt ?? deletedAt,
      beforeStatus: tenant.status,
      alreadyDeleted: true,
    };
  }
  return {
    id: String(rows[0].id),
    slug: String(rows[0].slug),
    deletedAt: toDateOrNull(rows[0].deletedAt) ?? deletedAt,
    beforeStatus: tenant.status,
    alreadyDeleted: false,
  };
}

export interface RestoreResult {
  tenant: TenantRow;
  beforeDeletedAt: Date;
}

export async function restoreTenant(
  tx: PlatformTx,
  id: string,
  now: Date,
  purgeCutoff: Date,
): Promise<RestoreResult> {
  const tenant = await tenantLifecycleState(tx, id);
  if (!tenant) throw new NotFoundException("Tenant not found");
  if (tenant.status !== "DELETED" || !tenant.deletedAt) {
    throw new BadRequestException("Tenant is not deleted");
  }
  if (tenant.deletedAt.getTime() < purgeCutoff.getTime()) {
    throw new GoneException("The restore window for this tenant has passed");
  }
  const rows = await tx.query(
    'UPDATE "Tenant" AS t SET status = (CASE WHEN t."trialEndsAt" > $3 ' +
      "THEN 'TRIAL' ELSE 'ACTIVE' END)::\"TenantStatus\", " +
      '"deletedAt" = NULL, "suspendedAt" = NULL, "updatedAt" = $3 ' +
      'WHERE t.id = $1 AND t.status = \'DELETED\' AND t."deletedAt" = $2 ' +
      `RETURNING ${TENANT_COLUMNS}`,
    [id, wallTime(tenant.deletedAt), wallTime(now)],
  );
  if (rows.length === 0) {
    // Restored/purged concurrently: same client-visible outcome as
    // a fresh read (Prisma would have re-restored unconditionally).
    const fresh = await tenantLifecycleState(tx, id);
    if (!fresh) throw new NotFoundException("Tenant not found");
    throw new BadRequestException("Tenant is not deleted");
  }
  return { tenant: mapTenant(rows[0]), beforeDeletedAt: tenant.deletedAt };
}

// ---------------------------------------------------------------------
// Signup stale-expiry sweep (wired: SignupService.expireStale)
// ---------------------------------------------------------------------

/** Read gate for the sweep audit policy (see header). */
export async function hasStaleSignup(
  tx: PlatformTx,
  now: Date,
): Promise<boolean> {
  const rows = await tx.query(
    'SELECT 1 AS one FROM "SignupRequest" WHERE status = \'PENDING_EMAIL\' ' +
      'AND "verificationExpiresAt" < $1 LIMIT 1',
    [wallTime(now)],
  );
  return rows.length > 0;
}

export async function expireStaleSignups(
  tx: PlatformTx,
  now: Date,
): Promise<{ expired: number }> {
  const rows = await tx.query(
    'UPDATE "SignupRequest" SET status = \'EXPIRED\', "updatedAt" = $1 ' +
      'WHERE status = \'PENDING_EMAIL\' AND "verificationExpiresAt" < $1 ' +
      "RETURNING id",
    [wallTime(now)],
  );
  return { expired: rows.length };
}

// ---------------------------------------------------------------------
// Provisioning job steps (prepared; coordinator wires provisioning/)
// ---------------------------------------------------------------------

const JOB_COLUMNS =
  'id, "tenantId", "signupId", status, step, error, attempts, ' +
  '("createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
  '("updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt"';

export interface ProvisioningJobRow {
  id: string;
  tenantId: string;
  signupId: string | null;
  status: string;
  step: string;
  error: string | null;
  attempts: number;
  createdAt: Date | null;
  updatedAt: Date | null;
}

function mapJob(row: Record<string, unknown>): ProvisioningJobRow {
  return {
    id: String(row.id),
    tenantId: String(row.tenantId),
    signupId: (row.signupId as string | null) ?? null,
    status: String(row.status),
    step: String(row.step),
    error: (row.error as string | null) ?? null,
    attempts: Number(row.attempts),
    createdAt: toDateOrNull(row.createdAt),
    updatedAt: toDateOrNull(row.updatedAt),
  };
}

export const STALE_JOB_ERROR =
  "Provisioning was interrupted. Retry to resume; your workspace data is safe.";

/** Read gate for the stale-job sweep audit policy (see header). */
export async function hasStaleProvisioningJob(
  tx: PlatformTx,
  cutoff: Date,
): Promise<boolean> {
  const rows = await tx.query(
    'SELECT 1 AS one FROM "ProvisioningJob" WHERE status = \'RUNNING\' ' +
      'AND "updatedAt" < $1 LIMIT 1',
    [wallTime(cutoff)],
  );
  return rows.length > 0;
}

export async function sweepStaleProvisioningJobs(
  tx: PlatformTx,
  cutoff: Date,
  now: Date,
): Promise<{ failed: number }> {
  const rows = await tx.query(
    'UPDATE "ProvisioningJob" SET status = \'FAILED\', step = \'failed\', ' +
      'error = $3, "updatedAt" = $2 WHERE status = \'RUNNING\' ' +
      'AND "updatedAt" < $1 RETURNING id',
    [wallTime(cutoff), wallTime(now), STALE_JOB_ERROR],
  );
  return { failed: rows.length };
}

/** Exactly-once claim; claimed=false mirrors Prisma updateMany count 0. */
export async function claimProvisioningJob(
  tx: PlatformTx,
  jobId: string,
  now: Date,
): Promise<{ claimed: boolean; job: ProvisioningJobRow | null }> {
  const rows = await tx.query(
    'UPDATE "ProvisioningJob" SET status = \'RUNNING\', step = \'seeding\', ' +
      'error = NULL, attempts = attempts + 1, "updatedAt" = $2 ' +
      "WHERE id = $1 AND status IN ('PENDING', 'FAILED') " +
      `RETURNING ${JOB_COLUMNS}`,
    [jobId, wallTime(now)],
  );
  return rows.length > 0
    ? { claimed: true, job: mapJob(rows[0]) }
    : { claimed: false, job: null };
}

export async function failProvisioningJob(
  tx: PlatformTx,
  jobId: string,
  message: string,
  now: Date,
): Promise<ProvisioningJobRow> {
  const rows = await tx.query(
    'UPDATE "ProvisioningJob" SET status = \'FAILED\', step = \'failed\', ' +
      'error = $2, "updatedAt" = $3 WHERE id = $1 ' +
      `AND status <> 'SUCCEEDED' RETURNING ${JOB_COLUMNS}`,
    [jobId, message.slice(0, 2_000), wallTime(now)],
  );
  if (rows.length > 0) return mapJob(rows[0]);
  const existing = await tx.query(
    `SELECT ${JOB_COLUMNS} FROM "ProvisioningJob" WHERE id = $1 LIMIT 1`,
    [jobId],
  );
  if (existing.length === 0) throw notFoundRace("ProvisioningJob");
  return mapJob(existing[0]); // SUCCEEDED: unchanged (see header)
}

/**
 * Retry reset in one tx. Returns null when the job is not
 * PENDING/FAILED (caller returns the current job unchanged).
 */
export async function resetProvisioningJobForRetry(
  tx: PlatformTx,
  jobId: string,
  tenantId: string,
  now: Date,
): Promise<{ job: ProvisioningJobRow; domainsReset: number } | null> {
  const rows = await tx.query(
    'UPDATE "ProvisioningJob" SET status = \'PENDING\', step = \'retrying\', ' +
      'error = NULL, "updatedAt" = $2 WHERE id = $1 ' +
      `AND status IN ('PENDING', 'FAILED') RETURNING ${JOB_COLUMNS}`,
    [jobId, wallTime(now)],
  );
  if (rows.length === 0) return null;
  const domains = await tx.query(
    'UPDATE "TenantDomain" SET status = \'PENDING\', "updatedAt" = $2 ' +
      'WHERE "tenantId" = $1 AND "isPrimary" = true RETURNING id',
    [tenantId, wallTime(now)],
  );
  return { job: mapJob(rows[0]), domainsReset: domains.length };
}
