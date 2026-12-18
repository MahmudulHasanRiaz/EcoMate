import { randomUUID } from 'node:crypto';
import type { PlatformTx } from '../database';

/**
 * Drizzle/SQL-first signup SECRET legs (signup.secret closure,
 * platform P12-C; Boss-approved secret design, P10-C report).
 * Pure functions on a PlatformTx the caller minted via
 * withPlatform — no pool, no flag logic, no Prisma fallback.
 * Parameterized pure SQL only ($1 placeholders).
 *
 * Strict purpose 'signup.secret.write' (registered P12-D;
 * closure unregistered — flag fails to Prisma until the
 * coordinator registers it), system job per class:
 *  - 'signup-create' insert + compensating delete; passwordHash
 *    + verificationTokenHash are write-only binds, never selected
 *  - 'signup-verify' exactly-once claim; token hash is a WHERE
 *    bind only, never selected/returned
 *  - 'signup-resend' rotation; the previous hash is selected
 *    ONLY so the compensating restore can reinstate it — held
 *    in memory, never logged/audited/returned
 * Identity is minted by SignupService only after rate-limit +
 * captcha pass (the public surface's abuse controls stay outside
 * the tx, unchanged). D1 audit in-tx on every write leg; audit
 * payloads carry status/intent presence only — never hashes,
 * tokens, email or slug.
 *
 * Exactly-once: verify locks the row (FOR UPDATE) and flips with
 * a status-conditional UPDATE, so concurrent verifies serialise
 * and exactly one observes the PENDING_EMAIL -> VERIFIED flip
 * (the loser sees alreadyVerified, same wire shape as Prisma's
 * idempotent re-verify). Resend rotation is conditional on the
 * previous hash; restore is conditional on the rotated hash, so
 * a later rotation is never clobbered by an earlier restore.
 * External legs (central-auth, verification mail, provisioning
 * trigger) stay outside every tx, in the service, unchanged.
 */

function wallTime(value: Date): string {
  return value.toISOString().replace(/Z$/, '');
}
function wallTimeOrNull(value: Date | null): string | null {
  return value ? wallTime(value) : null;
}
function toDateOrNull(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value;
  const text = String(value);
  const naive = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text);
  return new Date(naive ? `${text.replace(' ', 'T')}Z` : text);
}

/** 23505 -> Prisma P2002 shape (service maps it to the same 409). */
function shapeUnique(err: unknown): unknown {
  const code = (err as { code?: unknown })?.code;
  const causeCode = (err as { cause?: { code?: unknown } })?.cause?.code;
  if (code !== '23505' && causeCode !== '23505') return err;
  return Object.assign(
    new Error('Unique constraint failed on the fields: (`slug`)'),
    { code: 'P2002' },
  );
}

export interface SignupCreateRow {
  id: string;
  tenantName: string;
  status: string;
}

export interface SignupCreateInput {
  tenantName: string;
  slug: string;
  ownerEmail: string;
  ownerPhone: string | null;
  intent: string;
  planSlug: string | null;
  billingMonths: number | null;
  modules: unknown;
  couponCode: string | null;
  /** Write-only bind; never selected back. */
  passwordHash: string;
  status: string;
  /** Write-only bind; never selected back. */
  verificationTokenHash: string | null;
  verificationExpiresAt: Date | null;
  verifiedAt: Date | null;
  ipAddress: string | null;
  userAgent: string | null;
  now: Date;
}

/** create insert: RETURNING carries no secret column. */
export async function insertSignupRow(
  tx: PlatformTx,
  input: SignupCreateInput,
): Promise<SignupCreateRow> {
  try {
    const rows = await tx.query(
      'INSERT INTO "SignupRequest" (id, "tenantName", slug, "ownerEmail", ' +
        '"ownerPhone", "passwordHash", intent, "planSlug", "billingMonths", ' +
        'modules, "couponCode", status, "verificationTokenHash", ' +
        '"verificationExpiresAt", "verifiedAt", "ipAddress", "userAgent", ' +
        '"createdAt", "updatedAt") VALUES ' +
        '($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12::"SignupStatus",$13,' +
        '$14,$15,$16,$17,$18,$18) ' +
        'RETURNING id, "tenantName", status',
      [
        randomUUID(),
        input.tenantName,
        input.slug,
        input.ownerEmail,
        input.ownerPhone,
        input.passwordHash,
        input.intent,
        input.planSlug,
        input.billingMonths,
        JSON.stringify(input.modules ?? []),
        input.couponCode,
        input.status,
        input.verificationTokenHash,
        wallTimeOrNull(input.verificationExpiresAt),
        wallTimeOrNull(input.verifiedAt),
        input.ipAddress,
        input.userAgent,
        wallTime(input.now),
      ],
    );
    const row = rows[0];
    return {
      id: String(row.id),
      tenantName: String(row.tenantName),
      status: String(row.status),
    };
  } catch (err) {
    throw shapeUnique(err);
  }
}

/** Compensating delete after verification-mail failure. */
export async function deleteSignupRow(
  tx: PlatformTx,
  id: string,
): Promise<boolean> {
  const rows = await tx.query(
    'DELETE FROM "SignupRequest" WHERE id = $1 RETURNING id',
    [id],
  );
  return rows.length > 0;
}

export interface SignupVerifyRow {
  id: string;
  slug: string;
  tenantName: string;
  intent: string | null;
  planSlug: string | null;
  status: string;
}

export type SignupVerifyClaim =
  | { kind: 'not-found' }
  | { kind: 'already-verified'; signup: SignupVerifyRow }
  | { kind: 'cancelled'; signup: SignupVerifyRow }
  | { kind: 'expired'; signup: SignupVerifyRow; flipped: boolean }
  | { kind: 'verified'; signup: SignupVerifyRow };

/**
 * verify claim, whole-op in one tx: row-locked decision read
 * (safe columns only; the token hash is the WHERE bind) +
 * status-conditional flip. Decision order mirrors the Prisma
 * path exactly (VERIFIED idempotent, CANCELLED gone, expired
 * flips EXPIRED once, else VERIFIED + verifiedAt).
 */
export async function claimSignupVerification(
  tx: PlatformTx,
  input: { tokenHash: string; now: Date },
): Promise<SignupVerifyClaim> {
  const rows = await tx.query(
    'SELECT id, slug, "tenantName", intent, "planSlug", status, ' +
      '("verificationExpiresAt" AT TIME ZONE \'UTC\') AS "verificationExpiresAt" ' +
      'FROM "SignupRequest" WHERE "verificationTokenHash" = $1 ' +
      'LIMIT 1 FOR UPDATE',
    [input.tokenHash],
  );
  if (rows.length === 0) return { kind: 'not-found' };
  const row = rows[0];
  const signup: SignupVerifyRow = {
    id: String(row.id),
    slug: String(row.slug),
    tenantName: String(row.tenantName),
    intent: (row.intent as string | null) ?? null,
    planSlug: (row.planSlug as string | null) ?? null,
    status: String(row.status),
  };
  if (signup.status === 'VERIFIED') {
    return { kind: 'already-verified', signup };
  }
  if (signup.status === 'CANCELLED') {
    return { kind: 'cancelled', signup };
  }
  const expiresAt = toDateOrNull(row.verificationExpiresAt);
  const expired =
    signup.status === 'EXPIRED' ||
    !expiresAt ||
    expiresAt.getTime() < input.now.getTime();
  if (expired) {
    let flipped = false;
    if (signup.status !== 'EXPIRED') {
      const updated = await tx.query(
        'UPDATE "SignupRequest" SET status = \'EXPIRED\'::"SignupStatus", ' +
          '"updatedAt" = $2 WHERE id = $1 AND status = \'PENDING_EMAIL\'::"SignupStatus" ' +
          'RETURNING id',
        [signup.id, wallTime(input.now)],
      );
      flipped = updated.length > 0;
    }
    return { kind: 'expired', signup, flipped };
  }
  const updated = await tx.query(
    'UPDATE "SignupRequest" SET status = \'VERIFIED\'::"SignupStatus", ' +
      '"verifiedAt" = $2, "updatedAt" = $2 ' +
      'WHERE id = $1 AND status = \'PENDING_EMAIL\'::"SignupStatus" ' +
      'RETURNING id',
    [signup.id, wallTime(input.now)],
  );
  if (updated.length === 0) {
    // Unreachable under the row lock unless the status was a
    // value outside the Prisma decision tree; fail closed as
    // already-verified is wrong, so surface it loudly.
    throw new Error(
      `Signup ${signup.id} verification claim matched no row (status ${signup.status})`,
    );
  }
  return { kind: 'verified', signup: { ...signup, status: 'VERIFIED' } };
}

export interface SignupResendRotation {
  id: string;
  tenantName: string;
  /** Previous hash/expiry for the compensating restore only. */
  previous: {
    verificationTokenHash: string | null;
    verificationExpiresAt: Date | null;
  };
}

/**
 * resend rotation, whole-op: latest PENDING_EMAIL row for the
 * email (row-locked; id DESC tiebreak where Prisma left ties
 * unspecified) + hash-conditional rotation. Null = no pending
 * signup (service returns the enumeration-safe message) or the
 * rotation lost a race (the winner's link is the live one; this
 * call sends nothing — stronger than Prisma's overwrite).
 */
export async function rotateSignupVerification(
  tx: PlatformTx,
  input: {
    ownerEmail: string;
    newTokenHash: string;
    expiresAt: Date;
    now: Date;
  },
): Promise<SignupResendRotation | null> {
  const rows = await tx.query(
    'SELECT id, "tenantName", "verificationTokenHash", ' +
      '("verificationExpiresAt" AT TIME ZONE \'UTC\') AS "verificationExpiresAt" ' +
      'FROM "SignupRequest" WHERE "ownerEmail" = $1 ' +
      'AND status = \'PENDING_EMAIL\'::"SignupStatus" ' +
      'ORDER BY "createdAt" DESC, id DESC LIMIT 1 FOR UPDATE',
    [input.ownerEmail],
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  const previous = {
    verificationTokenHash:
      (row.verificationTokenHash as string | null) ?? null,
    verificationExpiresAt: toDateOrNull(row.verificationExpiresAt),
  };
  const updated = await tx.query(
    'UPDATE "SignupRequest" SET "verificationTokenHash" = $2, ' +
      '"verificationExpiresAt" = $3, status = \'PENDING_EMAIL\'::"SignupStatus", ' +
      '"updatedAt" = $4 WHERE id = $1 ' +
      'AND status = \'PENDING_EMAIL\'::"SignupStatus" ' +
      'AND "verificationTokenHash" IS NOT DISTINCT FROM $5 RETURNING id',
    [
      String(row.id),
      input.newTokenHash,
      wallTime(input.expiresAt),
      wallTime(input.now),
      previous.verificationTokenHash,
    ],
  );
  if (updated.length === 0) return null;
  return {
    id: String(row.id),
    tenantName: String(row.tenantName),
    previous,
  };
}

/**
 * Compensating restore after mail failure: conditional on the
 * rotated hash still being current, so a newer rotation (whose
 * mail may have landed) is never clobbered.
 */
export async function restoreSignupVerification(
  tx: PlatformTx,
  input: {
    id: string;
    rotatedTokenHash: string;
    previous: {
      verificationTokenHash: string | null;
      verificationExpiresAt: Date | null;
    };
    now: Date;
  },
): Promise<boolean> {
  const rows = await tx.query(
    'UPDATE "SignupRequest" SET "verificationTokenHash" = $3, ' +
      '"verificationExpiresAt" = $4, "updatedAt" = $5 ' +
      'WHERE id = $1 AND "verificationTokenHash" = $2 RETURNING id',
    [
      input.id,
      input.rotatedTokenHash,
      input.previous.verificationTokenHash,
      wallTimeOrNull(input.previous.verificationExpiresAt),
      wallTime(input.now),
    ],
  );
  return rows.length > 0;
}
