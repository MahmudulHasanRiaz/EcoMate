import { UnauthorizedException } from '@nestjs/common';
import type { PlatformTx } from '../database';

/**
 * Drizzle/SQL-first read path for platform auth self-reads
 * (auth.reads closure, P10-C; users.reads pattern). Pure functions
 * on a PlatformTx minted via withPlatform under purpose
 * 'auth.read', operationClass 'read'. Parameterized pure SQL only.
 *
 * Registered at P10 integration: closure 'auth.reads' + env
 * pass-throughs OFF, purpose 'auth.read' (SUPERADMIN/BILLING/
 * SUPPORT/READONLY — own-profile self-read for every role, same
 * set as auth.write; default/allowlist 'read'). Flag OFF = Prisma.
 *
 * SECRET RULE (hard, P10-C): passwordHash, mfaSecret,
 * mfaPendingSecret, mfaRecoveryCodes (values) and every tokenHash
 * are NEVER selected here — not even as a WHERE bind. MFA state is
 * read as presence (`IS NOT NULL`) and recovery-code state as
 * `cardinality(...)` count only. Converted legs are whole
 * non-secret operations: AuthService.me, MfaService.status,
 * MfaService.backupCodesPresentedStatus. Everything that reads or
 * writes a secret/session stays pinned on Prisma pending the
 * secret-purpose design (P10-C report): login/completeMfaLogin/
 * challenge, refresh/logout(+Central), changePassword(+Central),
 * MFA setup/verify/disable/regenerate/clearMfa, guard identity
 * reads (pre-context), users create/invite/acceptInvite/
 * resetPassword/resetMfa.
 *
 * Parity: same shapes/exceptions as the Prisma legs (me 401
 * 'Platform account not found'; status 401 'Platform account is
 * not active' incl. DISABLED, matching loadUser). Dates are
 * timestamp(3) wall-time = UTC: `(col AT TIME ZONE 'UTC')`.
 */

export const AUTH_READS = 'auth.reads' as const;
export const AUTH_READ_PURPOSE = 'auth.read' as const;

/** Authenticated operator identity for dual-path context minting. */
export interface AuthActor {
  id: string;
  role: string;
}

function toDateOrNull(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value;
  const text = String(value);
  const naive = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(
    text,
  );
  return new Date(naive ? `${text.replace(' ', 'T')}Z` : text);
}

export interface PlatformMeRow {
  id: string;
  email: string;
  name: string;
  role: string;
  status: string;
  avatarKey: string | null;
  lastLoginAt: Date | null;
  /** Local MFA enrolment presence (service may override, central-ba). */
  mfaEnabled: boolean;
  mfaRequired: boolean;
}

/** GET /auth/me row — safe columns only, MFA as presence. */
export async function platformMeRow(
  tx: PlatformTx,
  userId: string,
): Promise<PlatformMeRow> {
  const rows = await tx.query(
    'SELECT id, email, name, role::text AS role, ' +
      'status::text AS status, "avatarKey", ' +
      '("lastLoginAt" AT TIME ZONE \'UTC\') AS "lastLoginAt", ' +
      '("mfaEnabledAt" IS NOT NULL) AS "mfaEnabled" ' +
      'FROM "PlatformUser" WHERE id = $1',
    [userId],
  );
  if (rows.length === 0) {
    throw new UnauthorizedException('Platform account not found');
  }
  const row = rows[0];
  const role = row.role as string;
  return {
    id: row.id as string,
    email: row.email as string,
    name: row.name as string,
    role,
    status: row.status as string,
    avatarKey: row.avatarKey as string | null,
    lastLoginAt: toDateOrNull(row.lastLoginAt),
    mfaEnabled: row.mfaEnabled === true,
    mfaRequired: role === 'SUPERADMIN',
  };
}

export interface MfaStatusRow {
  enabled: boolean;
  required: boolean;
  recoveryCodesRemaining: number;
}

/**
 * GET /auth/mfa/status — enrolment presence + recovery-code COUNT
 * (cardinality only; the hashes themselves never leave the DB).
 * DISABLED/missing = 401, matching MfaService.loadUser.
 */
export async function mfaStatusRow(
  tx: PlatformTx,
  userId: string,
): Promise<MfaStatusRow> {
  const rows = await tx.query(
    'SELECT role::text AS role, status::text AS status, ' +
      '("mfaEnabledAt" IS NOT NULL) AS "mfaEnabled", ' +
      'coalesce(cardinality("mfaRecoveryCodes"), 0) AS "recoveryCount" ' +
      'FROM "PlatformUser" WHERE id = $1',
    [userId],
  );
  if (rows.length === 0 || rows[0].status !== 'ACTIVE') {
    throw new UnauthorizedException('Platform account is not active');
  }
  return {
    enabled: rows[0].mfaEnabled === true,
    required: rows[0].role === 'SUPERADMIN',
    recoveryCodesRemaining: Number(rows[0].recoveryCount ?? 0),
  };
}

export interface BackupCodesPresentedRow {
  presented: boolean;
  presentedAt: string | null;
}

/**
 * Fresh-BA-backup-codes marker read: earliest AuditLog marker row
 * for this operator. No secret material involved.
 */
export async function backupCodesPresentedRow(
  tx: PlatformTx,
  userId: string,
  action: string,
): Promise<BackupCodesPresentedRow> {
  const rows = await tx.query(
    'SELECT ("createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
      '("after"->>\'presentedAt\') AS "presentedAt" ' +
      'FROM "AuditLog" WHERE "actorId" = $1 AND action = $2 ' +
      'ORDER BY "createdAt" ASC, id ASC LIMIT 1',
    [userId, action],
  );
  if (rows.length === 0) return { presented: false, presentedAt: null };
  // Stored after.presentedAt is the timestamp the marking call
  // returned; createdAt (DB default) lands a few ms later.
  // Fall back to createdAt for a marker without a parseable payload.
  const stored =
    typeof rows[0].presentedAt === 'string'
      ? toDateOrNull(rows[0].presentedAt)
      : null;
  const at =
    stored && !Number.isNaN(stored.getTime())
      ? stored
      : toDateOrNull(rows[0].createdAt);
  return {
    presented: true,
    presentedAt: at && !Number.isNaN(at.getTime()) ? at.toISOString() : null,
  };
}
