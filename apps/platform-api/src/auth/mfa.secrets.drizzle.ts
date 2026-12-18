import {
  BadRequestException,
  UnauthorizedException,
} from '@nestjs/common';
import type {
  PlatformClosureKey,
  PlatformPurpose,
  PlatformTx,
} from '../database';

/**
 * Coordinator integration (P12-B): strict purpose
 * 'auth.mfa.secret.write' is REGISTERED (P12-D: all operator
 * roles, default 'write', no system jobs). Still needed before
 * enabling (batch report lines): closure 'auth.mfa.secrets' +
 * PLATFORM_DRIZZLE_CLOSURE_AUTH_MFA_SECRETS OFF, and context.ts
 * operationClass allowlist ['read','write'] for this purpose —
 * 'read' is the secret-state decision read, 'write' the audited
 * mutation; registered ['write'] alone makes the decision-read
 * mint throw (fail-closed). Do NOT enable before those lines +
 * DEC-27 shadow/soak.
 */
export const AUTH_MFA_SECRETS = 'auth.mfa.secrets' as PlatformClosureKey;
export const AUTH_MFA_SECRET_WRITE_PURPOSE =
  'auth.mfa.secret.write' as PlatformPurpose;

/**
 * Drizzle/SQL-first SECRET path for platform MFA (P12-B; Boss-
 * approved P10-C secret design). Pure functions on a PlatformTx
 * minted via withPlatform under purpose 'auth.mfa.secret.write'
 * (self setup/verify/disable/regenerate/recovery-consume) — the
 * SUPERADMIN reset leg reuses clearMfaSecretState under purpose
 * 'users.mfa.write' (users.secrets closure, wired by
 * UsersService). Parameterized pure SQL only.
 *
 * Secret discipline: encrypted mfaSecret/mfaPendingSecret and
 * recovery-code HASHES are selected only by readMfaSecretState
 * under this purpose, decrypt/verify stays app-side in
 * MfaService, and no function here returns secret material to a
 * wire shape (setup's plaintext secret is generated app-side and
 * returned once, exactly as Prisma; only its encrypted form is
 * bound). Secret values are never logged or audited — audit
 * descriptors (caller's, D1 in-tx) carry presence/counts only.
 * Pending/active secret equality binds are WHERE-only conditionals
 * (tokenHash precedent): they make activation/regeneration
 * exactly-once against a concurrent rotation/reset instead of
 * Prisma's read-modify-write.
 *
 * Exactly-once: recovery consume is one conditional
 * array_remove UPDATE gated on hash membership — concurrent
 * presentation of the same code commits for exactly one caller.
 * Activation is conditional on the pending secret still being
 * the one that was proved. Session revocation rides the same tx
 * as activation/clear (Prisma $transaction parity).
 */

function wallTime(value: Date): string {
  return value.toISOString().replace(/Z$/, '');
}

function p2025(): Error & { code: string } {
  const err = new Error(
    'An operation failed because it depends on one or more records ' +
      'that were required but not found.',
  ) as Error & { code: string };
  err.code = 'P2025';
  return err;
}

export interface MfaSecretState {
  email: string;
  role: string;
  status: string;
  /** Encrypted (enc:v1:) or null. Never leaves MfaService. */
  mfaSecret: string | null;
  /** Encrypted (enc:v1:) or null. Never leaves MfaService. */
  mfaPendingSecret: string | null;
  mfaEnabled: boolean;
  /** SHA-256 hashes only. Never leaves MfaService. */
  mfaRecoveryCodes: string[];
}

/**
 * Secret-state decision read (operationClass 'read' under the
 * write purpose). Null = no such user; the caller applies the
 * Prisma loadUser parity checks (missing/DISABLED = 401) in the
 * same order as the Prisma path.
 */
export async function readMfaSecretState(
  tx: PlatformTx,
  userId: string,
): Promise<MfaSecretState | null> {
  const rows = await tx.query(
    'SELECT email, role::text AS role, status::text AS status, ' +
      '"mfaSecret", "mfaPendingSecret", ' +
      '("mfaEnabledAt" IS NOT NULL) AS "mfaEnabled", ' +
      '"mfaRecoveryCodes" FROM "PlatformUser" WHERE id = $1',
    [userId],
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    email: row.email as string,
    role: row.role as string,
    status: row.status as string,
    mfaSecret: row.mfaSecret as string | null,
    mfaPendingSecret: row.mfaPendingSecret as string | null,
    mfaEnabled: row.mfaEnabled === true,
    mfaRecoveryCodes: (row.mfaRecoveryCodes as string[] | null) ?? [],
  };
}

/**
 * Setup: store the new ENCRYPTED pending secret (active secret
 * untouched). Conditional on ACTIVE — a missing/disabled account
 * is the loadUser 401, atomically. Returns email for the
 * otpauth URL (the plaintext secret never enters SQL).
 */
export async function setupMfaPendingSecret(
  tx: PlatformTx,
  input: { userId: string; encryptedPendingSecret: string },
): Promise<{ email: string }> {
  const rows = await tx.query(
    'UPDATE "PlatformUser" SET "mfaPendingSecret" = $2, ' +
      '"updatedAt" = $3 WHERE id = $1 AND status = \'ACTIVE\' ' +
      'RETURNING email',
    [input.userId, input.encryptedPendingSecret, wallTime(new Date())],
  );
  if (rows.length === 0) {
    throw new UnauthorizedException('Platform account is not active');
  }
  return { email: rows[0].email as string };
}

/**
 * Verify-setup activation: pending -> active, recovery hashes
 * replaced, sessions revoked, one tx. Conditional on the pending
 * secret still equalling the proved one (WHERE-bind only) — a
 * concurrent verify/rotation makes this 0 rows = the same 400 as
 * no-setup-in-progress, never a double activation.
 */
export async function activateMfaSecret(
  tx: PlatformTx,
  input: {
    userId: string;
    /** Encrypted pending secret that was proved; WHERE-bind only. */
    provedPendingSecret: string;
    recoveryCodeHashes: string[];
  },
): Promise<void> {
  const now = wallTime(new Date());
  const rows = await tx.query(
    'UPDATE "PlatformUser" SET "mfaSecret" = "mfaPendingSecret", ' +
      '"mfaPendingSecret" = NULL, "mfaEnabledAt" = $4, ' +
      '"mfaRecoveryCodes" = $3::text[], "updatedAt" = $4 ' +
      'WHERE id = $1 AND "mfaPendingSecret" = $2 ' +
      'AND status = \'ACTIVE\' RETURNING id',
    [input.userId, input.provedPendingSecret, input.recoveryCodeHashes, now],
  );
  if (rows.length === 0) {
    throw new BadRequestException(
      'No MFA setup in progress. Start setup first.',
    );
  }
  await tx.query(
    'UPDATE "PlatformRefreshToken" SET "revokedAt" = $2 ' +
      'WHERE "userId" = $1 AND "revokedAt" IS NULL',
    [input.userId, now],
  );
}

/**
 * Recovery-code consume: exactly-once conditional removal.
 * Returns the remaining count, or null when the hash is no
 * longer stored (already consumed / regenerated / cleared) —
 * the caller maps null to the same false as a wrong code.
 * array_remove drops every duplicate; hashes are unique in
 * practice (random codes), Prisma removed one index.
 */
export async function consumeMfaRecoveryCode(
  tx: PlatformTx,
  input: { userId: string; recoveryCodeHash: string },
): Promise<{ remaining: number } | null> {
  const rows = await tx.query(
    'UPDATE "PlatformUser" SET "mfaRecoveryCodes" = ' +
      'array_remove("mfaRecoveryCodes", $2), "updatedAt" = $3 ' +
      'WHERE id = $1 AND $2 = ANY("mfaRecoveryCodes") ' +
      'RETURNING cardinality("mfaRecoveryCodes") AS remaining',
    [input.userId, input.recoveryCodeHash, wallTime(new Date())],
  );
  if (rows.length === 0) return null;
  return { remaining: Number(rows[0].remaining) };
}

/**
 * Regenerate: replace all recovery hashes, conditional on the
 * active secret still being the proved one (WHERE-bind only)
 * and MFA still enabled — a concurrent reset/disable is the
 * same 400 as not-enabled, never resurrecting codes.
 */
export async function regenerateMfaRecoveryCodes(
  tx: PlatformTx,
  input: {
    userId: string;
    /** Encrypted active secret that was proved; WHERE-bind only. */
    provedSecret: string;
    recoveryCodeHashes: string[];
  },
): Promise<void> {
  const rows = await tx.query(
    'UPDATE "PlatformUser" SET "mfaRecoveryCodes" = $3::text[], ' +
      '"updatedAt" = $4 WHERE id = $1 AND "mfaSecret" = $2 ' +
      'AND "mfaEnabledAt" IS NOT NULL RETURNING id',
    [
      input.userId,
      input.provedSecret,
      input.recoveryCodeHashes,
      wallTime(new Date()),
    ],
  );
  if (rows.length === 0) {
    throw new BadRequestException('MFA is not enabled for this account');
  }
}

/**
 * Clear all MFA state + revoke sessions, one tx. Shared by
 * self-disable (purpose auth.mfa.secret.write) and the
 * SUPERADMIN reset (purpose users.mfa.write); the caller's
 * audit descriptor carries the respective action. A missing
 * user is P2025-shaped, like Prisma's update.
 */
export async function clearMfaSecretState(
  tx: PlatformTx,
  userId: string,
): Promise<void> {
  const now = wallTime(new Date());
  const rows = await tx.query(
    'UPDATE "PlatformUser" SET "mfaSecret" = NULL, ' +
      '"mfaPendingSecret" = NULL, "mfaEnabledAt" = NULL, ' +
      '"mfaRecoveryCodes" = \'{}\'::text[], "updatedAt" = $2 ' +
      'WHERE id = $1 RETURNING id',
    [userId, now],
  );
  if (rows.length === 0) throw p2025();
  await tx.query(
    'UPDATE "PlatformRefreshToken" SET "revokedAt" = $2 ' +
      'WHERE "userId" = $1 AND "revokedAt" IS NULL',
    [userId, now],
  );
}

/**
 * Packet27-B MFA challenge user read (login second step). The
 * controller's full-row Prisma read, narrowed to exactly the
 * columns the challenge flow consumes: status/mfaEnabledAt
 * guard, lockout fields (assertNotLocked/recordFailedLogin),
 * role (actor mint after mfaToken verification), and the
 * encrypted mfaSecret + recovery-code HASHES verifyLoginCode
 * checks app-side. passwordHash/mfaPendingSecret are never
 * selected. Identity: SYSTEM job 'auth-mfa-challenge' under
 * purpose 'auth.mfa.challenge.read' — minted only AFTER
 * verifyMfaToken proves the subject (guard-identity
 * precedent); COORDINATOR registers purpose (roles [],
 * system jobs ['auth-mfa-challenge'], default 'read',
 * classes ['read'], secret-purpose list) before flag ON;
 * the service guard keeps Prisma until then.
 */
export interface MfaChallengeUser {
  id: string;
  role: string;
  status: string;
  mfaEnabledAt: Date | null;
  lockedUntil: Date | null;
  failedLoginCount: number | null;
  mfaSecret: string | null;
  mfaRecoveryCodes: string[];
}

export async function mfaChallengeUserRow(
  tx: PlatformTx,
  userId: string,
): Promise<MfaChallengeUser | null> {
  const rows = await tx.query(
    'SELECT id, role::text AS role, status::text AS status, ' +
      '("mfaEnabledAt" AT TIME ZONE \'UTC\') AS "mfaEnabledAt", ' +
      '("lockedUntil" AT TIME ZONE \'UTC\') AS "lockedUntil", ' +
      '"failedLoginCount", "mfaSecret", "mfaRecoveryCodes" ' +
      'FROM "PlatformUser" WHERE id = $1',
    [userId],
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  const asDate = (v: unknown): Date | null =>
    v === null || v === undefined
      ? null
      : v instanceof Date
        ? v
        : new Date(v as string);
  return {
    id: row.id as string,
    role: row.role as string,
    status: row.status as string,
    mfaEnabledAt: asDate(row.mfaEnabledAt),
    lockedUntil: asDate(row.lockedUntil),
    failedLoginCount: row.failedLoginCount as number | null,
    mfaSecret: row.mfaSecret as string | null,
    mfaRecoveryCodes: (row.mfaRecoveryCodes as string[] | null) ?? [],
  };
}
