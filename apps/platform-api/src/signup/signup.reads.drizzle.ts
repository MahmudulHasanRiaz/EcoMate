import type { PlatformTx } from '../database';

/**
 * Drizzle/SQL-first signup public-read path (signup.reads closure,
 * platform P10-B). Pure functions on a PlatformTx the caller minted
 * via withPlatform — this file opens no pool, holds no flag logic,
 * and never falls back to Prisma on error (flag OFF / closure or
 * purpose unregistered is the rollback; SignupService wires the
 * dual-path selection). Parameterized pure SQL only ($1
 * placeholders, Rust/SQLx-shareable); no raw-SQL escape hatch.
 *
 * Identity (D2): pre-auth public surface, so the caller mints the
 * public-capture identity with its own purpose
 * 'signup.public-capture' (source 'public-signup') — never a fake
 * operator, never the leads capture purpose. Purpose, identity
 * source and closure/env registered at P10 integration (flag OFF).
 *
 * Secrets: passwordHash and verificationTokenHash are NEVER
 * selected, returned or logged. The verification token hash appears
 * only as a bound lookup parameter (possession of the token is the
 * credential for status/retry, exactly as on the Prisma path; the
 * Prisma path additionally loaded the full row incl. both hashes
 * into memory — the SQL path does not).
 *
 * CENSUS (P9 residue: signup 20 sites, 1 converted expireStale,
 * 19 pinned; the census regex misses 3 multiline delegate sites —
 * create's compensating delete, status invoice, resend restore —
 * adjudicated here too, 22 pinned-or-converted + expireStale).
 * CONVERTED here (13 census sites + status invoice = 14 delegate
 * sites), whole-op reads, no write tx split:
 *  - checkSubdomainAvailability: tenant-by-slug + pending-signup
 *    existence (2) as one EXISTS query.
 *  - assertAvailable: tenant slug/email/phone + pending signup
 *    slug/email/phone existence (6) as one EXISTS query; the
 *    service keeps the exact conflict order/messages. This is a
 *    pre-read for the pinned create insert — no tx existed to
 *    split (Prisma ran 6 parallel autocommits; SQL is one
 *    snapshot, a consistency gain).
 *  - status: signup-by-token-hash + provisioning job + tenant
 *    (3) in one read tx, latest invoice (1) in its own read tx so
 *    the Prisma path's invoice-error -> null swallow is preserved
 *    exactly.
 *  - retryProvisioning decision read: signup-by-token-hash + job
 *    (2); the provisioning trigger stays outside the tx on both
 *    paths.
 * PINNED on Prisma (6 census sites + delete + restore):
 *  - create insert + compensating delete: writes passwordHash +
 *    verificationTokenHash (secrets), then central-auth + mail +
 *    provisioning trigger (external/exactly-once).
 *  - verify lookup + EXPIRED flip + VERIFIED flip: secret-token
 *    claim that triggers provisioning exactly once (external).
 *  - resend lookup + token rotation + compensating restore:
 *    selects/rotates the verification token hash (secret) around
 *    the mail send (external).
 *  - validateBasket / validateCouponQuote delegate sites live in
 *    provisioning/direct-purchase helpers (catalogue/money-input
 *    reads taking the Prisma client) — not signup sites, not
 *    converted here; converting them belongs to that closure.
 *
 * Parity: predicates, conflict order and response shapes match the
 * Prisma paths; dates return as Date via AT TIME ZONE 'UTC';
 * invoice total returns as exact numeric text (the service's
 * Number(...) conversion is unchanged). Latest-invoice ties break
 * by id DESC (Prisma left ties unspecified — determinism gain).
 */

function wallTime(value: Date): string {
  return value.toISOString().replace(/Z$/, '');
}

function toDateOrNull(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value;
  const text = String(value);
  const naive = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text);
  return new Date(naive ? `${text.replace(' ', 'T')}Z` : text);
}

/**
 * checkSubdomainAvailability existence leg: a tenant owns the slug,
 * or a signup blocks it (VERIFIED, or PENDING_EMAIL whose link has
 * not expired — exactly equivalent to create's expire-then-check
 * without a write per check). Existence only; never who owns it.
 */
export async function signupSlugTaken(
  tx: PlatformTx,
  slug: string,
  now: Date,
): Promise<boolean> {
  const rows = await tx.query(
    'SELECT (' +
      'EXISTS (SELECT 1 FROM "Tenant" WHERE slug = $1) OR ' +
      'EXISTS (SELECT 1 FROM "SignupRequest" WHERE slug = $1 AND (' +
      "status = 'VERIFIED' OR " +
      "(status = 'PENDING_EMAIL' AND \"verificationExpiresAt\" > $2::timestamp)" +
      '))' +
      ') AS taken',
    [slug, wallTime(now)],
  );
  return rows[0]?.taken === true;
}

export interface SignupAvailabilityConflicts {
  tenantSlug: boolean;
  pendingSlug: boolean;
  tenantEmail: boolean;
  pendingEmail: boolean;
  tenantPhone: boolean;
  pendingPhone: boolean;
}

/**
 * assertAvailable existence legs in one snapshot. No status filter
 * on Tenant (a deleted tenant still blocks, as Prisma), pending
 * signups block only while PENDING_EMAIL/VERIFIED (expireStale has
 * already run on both paths). Empty phones match nothing.
 */
export async function signupAvailabilityConflicts(
  tx: PlatformTx,
  input: { slug: string; ownerEmail: string; phones: string[] },
): Promise<SignupAvailabilityConflicts> {
  const rows = await tx.query(
    'SELECT ' +
      'EXISTS (SELECT 1 FROM "Tenant" WHERE slug = $1) AS "tenantSlug", ' +
      'EXISTS (SELECT 1 FROM "SignupRequest" WHERE slug = $1 ' +
      "AND status IN ('PENDING_EMAIL', 'VERIFIED')) AS \"pendingSlug\", " +
      'EXISTS (SELECT 1 FROM "Tenant" WHERE "ownerEmail" = $2) AS "tenantEmail", ' +
      'EXISTS (SELECT 1 FROM "SignupRequest" WHERE "ownerEmail" = $2 ' +
      "AND status IN ('PENDING_EMAIL', 'VERIFIED')) AS \"pendingEmail\", " +
      'EXISTS (SELECT 1 FROM "Tenant" WHERE "ownerPhone" = ANY($3::text[])) AS "tenantPhone", ' +
      'EXISTS (SELECT 1 FROM "SignupRequest" WHERE "ownerPhone" = ANY($3::text[]) ' +
      "AND status IN ('PENDING_EMAIL', 'VERIFIED')) AS \"pendingPhone\"",
    [input.slug, input.ownerEmail, input.phones],
  );
  const row = rows[0] ?? {};
  return {
    tenantSlug: row.tenantSlug === true,
    pendingSlug: row.pendingSlug === true,
    tenantEmail: row.tenantEmail === true,
    pendingEmail: row.pendingEmail === true,
    tenantPhone: row.tenantPhone === true,
    pendingPhone: row.pendingPhone === true,
  };
}

export interface SignupStatusRow {
  signup: {
    id: string;
    status: string;
    slug: string;
    tenantName: string;
    intent: string | null;
    planSlug: string | null;
    billingMonths: number | null;
    modules: unknown;
    couponCode: string | null;
  };
  job: { status: string; step: string; attempts: number } | null;
  tenant: { id: string; status: string } | null;
}

/**
 * status() read leg: signup by verification-token hash (bound
 * parameter only, hash never selected) + its provisioning job +
 * tenant by slug, one snapshot. Job signupId and tenant slug are
 * unique, so the joins yield at most one row.
 */
export async function signupStatusRow(
  tx: PlatformTx,
  tokenHash: string,
): Promise<SignupStatusRow | null> {
  const rows = await tx.query(
    'SELECT s.id AS "signupId", s.status AS "signupStatus", s.slug, ' +
      's."tenantName", s.intent, s."planSlug", s."billingMonths", ' +
      's.modules, s."couponCode", ' +
      'j.status AS "jobStatus", j.step AS "jobStep", ' +
      'j.attempts AS "jobAttempts", ' +
      't.id AS "tenantId", t.status AS "tenantStatus" ' +
      'FROM "SignupRequest" s ' +
      'LEFT JOIN "ProvisioningJob" j ON j."signupId" = s.id ' +
      'LEFT JOIN "Tenant" t ON t.slug = s.slug ' +
      'WHERE s."verificationTokenHash" = $1 LIMIT 1',
    [tokenHash],
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    signup: {
      id: String(row.signupId),
      status: String(row.signupStatus),
      slug: String(row.slug),
      tenantName: String(row.tenantName),
      intent: (row.intent as string | null) ?? null,
      planSlug: (row.planSlug as string | null) ?? null,
      billingMonths:
        row.billingMonths === null || row.billingMonths === undefined
          ? null
          : Number(row.billingMonths),
      modules: row.modules ?? [],
      couponCode: (row.couponCode as string | null) ?? null,
    },
    job:
      row.jobStatus === null || row.jobStatus === undefined
        ? null
        : {
            status: String(row.jobStatus),
            step: String(row.jobStep),
            attempts: Number(row.jobAttempts),
          },
    tenant:
      row.tenantId === null || row.tenantId === undefined
        ? null
        : { id: String(row.tenantId), status: String(row.tenantStatus) },
  };
}

export interface SignupLatestInvoice {
  id: string;
  number: string;
  status: string;
  /** Exact numeric text; the service applies Number(...) as before. */
  total: string;
  currency: string;
  dueAt: Date | null;
}

/** Latest invoice for the purchase-status leg (own read tx). */
export async function signupLatestInvoice(
  tx: PlatformTx,
  tenantId: string,
): Promise<SignupLatestInvoice | null> {
  const rows = await tx.query(
    'SELECT id, number, status, total::text AS total, currency, ' +
      '("dueAt" AT TIME ZONE \'UTC\') AS "dueAt" ' +
      'FROM "Invoice" WHERE "tenantId" = $1 ' +
      'ORDER BY "createdAt" DESC, id DESC LIMIT 1',
    [tenantId],
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    id: String(row.id),
    number: String(row.number),
    status: String(row.status),
    total: String(row.total),
    currency: String(row.currency),
    dueAt: toDateOrNull(row.dueAt),
  };
}

export interface SignupRetryRow {
  signup: { id: string; status: string };
  job: {
    id: string;
    status: string;
    step: string;
    attempts: number;
  } | null;
}

/**
 * retryProvisioning decision read: signup by token hash (bound
 * parameter only) + its job. The start/retry trigger itself stays
 * outside the tx in the service, on both paths.
 */
export async function signupRetryRow(
  tx: PlatformTx,
  tokenHash: string,
): Promise<SignupRetryRow | null> {
  const rows = await tx.query(
    'SELECT s.id AS "signupId", s.status AS "signupStatus", ' +
      'j.id AS "jobId", j.status AS "jobStatus", j.step AS "jobStep", ' +
      'j.attempts AS "jobAttempts" ' +
      'FROM "SignupRequest" s ' +
      'LEFT JOIN "ProvisioningJob" j ON j."signupId" = s.id ' +
      'WHERE s."verificationTokenHash" = $1 LIMIT 1',
    [tokenHash],
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    signup: {
      id: String(row.signupId),
      status: String(row.signupStatus),
    },
    job:
      row.jobId === null || row.jobId === undefined
        ? null
        : {
            id: String(row.jobId),
            status: String(row.jobStatus),
            step: String(row.jobStep),
            attempts: Number(row.jobAttempts),
          },
  };
}
