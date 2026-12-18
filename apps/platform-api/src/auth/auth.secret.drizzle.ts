import { UnauthorizedException } from '@nestjs/common';
import type {
  PlatformClosureKey,
  PlatformPurpose,
  PlatformTx,
} from '../database';

/**
 * Drizzle/SQL-first SECRET path for platform auth login/session/
 * password (platform P12-A; secret design approved in
 * PLATFORM-P10C-AUTH-USERS-REPORT.md). Pure functions on a
 * PlatformTx minted via withPlatform. Parameterized pure SQL only.
 *
 * Closures (flag OFF = Prisma byte-identical; coordinator must
 * register before any enable — unregistered keys fail to Prisma
 * in production and throw on isEnabled in dev/test). Purposes
 * and system jobs ARE registered (P12-D); the two decision-read
 * legs additionally need the context.ts operationClass allowlist
 * widened for auth.session.write/auth.password.write:
 *   'auth.login'    credential read + login write legs
 *   'auth.session'  refresh/logout(+central local) legs
 *   'auth.password' self changePassword(+central local) legs
 *
 * Strict per-class purposes — never a generic auth/secret purpose:
 *   'auth.credential.read' read-only, system job 'auth-login' only,
 *       no operator roles. Selects passwordHash + lockout/MFA
 *       presence by email/id; bcrypt compare + dummy-hash timing
 *       stay app-side in AuthService (no enumeration oracle).
 *   'auth.login.write' write, system job 'auth-login' only:
 *       failure/success counters, lockout, lastLoginAt,
 *       refresh-token insert, D1 audit in-tx.
 *   'auth.session.write' read+write, system jobs 'auth-refresh' /
 *       'auth-logout' / 'auth-logout-central' only (registered
 *       P12-D; decision-read leg needs the context.ts allowlist
 *       widened to ['read','write'] — coordinator line, same as
 *       the P12-B/C secret decision reads): tokenHash is a WHERE bind only, NEVER selected or
 *       returned; rotate is a conditional UPDATE ... WHERE
 *       revokedAt IS NULL RETURNING + insert in one tx
 *       (exactly-once rotation).
 *   'auth.password.write' read+write (allowlist widening as
 *       above), operator roles all four,
 *       operator=self enforced in SQL against the facade's
 *       app.operator_id GUC; the credential read leg for a
 *       password change runs under this purpose (read class),
 *       never under auth.credential.read.
 *
 * Secret rules (hard): passwordHash is selected only by the
 * credential/own-credential reads and bound only as a write value;
 * tokenHash is bound only (WHERE lookup / INSERT value), never in
 * a SELECT list or RETURNING; mfaSecret/mfaPendingSecret/
 * mfaRecoveryCodes are never referenced at all (MFA secret legs
 * are batch P12-B). Secrets are never logged, audited or returned
 * beyond today's wire shapes — audit descriptors in AuthService
 * carry presence/counts only. D1: every write tx carries an audit
 * descriptor, inserted in-tx fail-closed by the facade.
 *
 * Attribution: login/session descriptors use the P12-D gated
 * actorId override (secret purposes, system identity) so audits
 * keep Prisma's PLATFORM/actorId=user parity; unknown-email
 * failures have no user and audit SYSTEM/NULL (Prisma:
 * PLATFORM/NULL). Password change keeps PLATFORM/self parity
 * via the operator context.
 *
 * Dates are timestamp(3) wall-time = UTC: binds are ISO strings
 * with the Z stripped, reads use (col AT TIME ZONE 'UTC').
 */

export const AUTH_LOGIN = 'auth.login' as PlatformClosureKey;
export const AUTH_SESSION = 'auth.session' as PlatformClosureKey;
export const AUTH_PASSWORD = 'auth.password' as PlatformClosureKey;

export const AUTH_CREDENTIAL_READ_PURPOSE =
  'auth.credential.read' as PlatformPurpose;
export const AUTH_LOGIN_WRITE_PURPOSE =
  'auth.login.write' as PlatformPurpose;
export const AUTH_SESSION_WRITE_PURPOSE =
  'auth.session.write' as PlatformPurpose;
export const AUTH_PASSWORD_WRITE_PURPOSE =
  'auth.password.write' as PlatformPurpose;

/** System-job identities; registry must allowlist exactly these
 *  per purpose (PLATFORM_PURPOSE_SYSTEM_JOBS, P10-C design). */
export const AUTH_LOGIN_JOB = 'auth-login';
export const AUTH_REFRESH_JOB = 'auth-refresh';
export const AUTH_LOGOUT_JOB = 'auth-logout';
export const AUTH_LOGOUT_CENTRAL_JOB = 'auth-logout-central';

function wallTime(value: Date): string {
  return value.toISOString().replace(/Z$/, '');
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

export interface CredentialRow {
  id: string;
  email: string;
  name: string;
  role: string;
  status: string;
  avatarKey: string | null;
  /** Null when the read leg did not select it (completeMfaLogin,
   *  central change-password pre-read) — least privilege. */
  passwordHash: string | null;
  mfaEnabled: boolean;
  failedLoginCount: number;
  lockedUntil: Date | null;
}

const CREDENTIAL_COLUMNS =
  'id, email, name, role::text AS role, status::text AS status, ' +
  '"avatarKey", ("mfaEnabledAt" IS NOT NULL) AS "mfaEnabled", ' +
  '"failedLoginCount", ("lockedUntil" AT TIME ZONE \'UTC\') AS "lockedUntil"';

function toCredentialRow(row: Record<string, unknown>): CredentialRow {
  return {
    id: row.id as string,
    email: row.email as string,
    name: row.name as string,
    role: row.role as string,
    status: row.status as string,
    avatarKey: row.avatarKey as string | null,
    passwordHash: (row.passwordHash as string | null) ?? null,
    mfaEnabled: row.mfaEnabled === true,
    failedLoginCount: Number(row.failedLoginCount ?? 0),
    lockedUntil: toDateOrNull(row.lockedUntil),
  };
}

/** Login credential read by email (auth.credential.read). The one
 *  leg that selects passwordHash for a pre-auth caller; the hash
 *  goes to the app-side bcrypt compare and nowhere else. */
export async function credentialByEmail(
  tx: PlatformTx,
  email: string,
): Promise<CredentialRow | null> {
  const rows = await tx.query(
    `SELECT ${CREDENTIAL_COLUMNS}, "passwordHash" ` +
      'FROM "PlatformUser" WHERE email = $1',
    [email],
  );
  return rows.length === 0 ? null : toCredentialRow(rows[0]);
}

/** Credential read by id (auth.credential.read). completeMfaLogin
 *  passes includePasswordHash=false: the MFA proof already
 *  happened, so the hash never leaves the DB on that leg. */
export async function credentialById(
  tx: PlatformTx,
  userId: string,
  includePasswordHash: boolean,
): Promise<CredentialRow | null> {
  const rows = await tx.query(
    `SELECT ${CREDENTIAL_COLUMNS}` +
      (includePasswordHash ? ', "passwordHash"' : '') +
      ' FROM "PlatformUser" WHERE id = $1',
    [userId],
  );
  return rows.length === 0 ? null : toCredentialRow(rows[0]);
}

/**
 * Own-credential read for changePassword (auth.password.write,
 * read class). operator=self is enforced in SQL against the
 * facade-minted app.operator_id GUC — a context minted for
 * another operator reads zero rows even if the service passed a
 * different userId.
 */
export async function ownCredentialById(
  tx: PlatformTx,
  userId: string,
  includePasswordHash: boolean,
): Promise<CredentialRow | null> {
  const rows = await tx.query(
    `SELECT ${CREDENTIAL_COLUMNS}` +
      (includePasswordHash ? ', "passwordHash"' : '') +
      ' FROM "PlatformUser" WHERE id = $1 ' +
      "AND id::text = current_setting('app.operator_id', true)",
    [userId],
  );
  return rows.length === 0 ? null : toCredentialRow(rows[0]);
}

export interface RefreshTokenInsert {
  id: string;
  userId: string;
  /** SHA-256 hex of the refresh token; bind-only, never returned. */
  tokenHash: string;
  familyId: string;
  expiresAt: Date;
  userAgent: string | null;
  ipAddress: string | null;
  lastUsedAt: Date;
}

async function insertRefreshToken(
  tx: PlatformTx,
  token: RefreshTokenInsert,
): Promise<void> {
  await tx.query(
    'INSERT INTO "PlatformRefreshToken" ' +
      '(id, "userId", "tokenHash", "familyId", "expiresAt", ' +
      '"userAgent", "ipAddress", "lastUsedAt") ' +
      'VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
    [
      token.id,
      token.userId,
      token.tokenHash,
      token.familyId,
      wallTime(token.expiresAt),
      token.userAgent,
      token.ipAddress,
      wallTime(token.lastUsedAt),
    ],
  );
}

/**
 * Failed-login counter + progressive lockout (auth.login.write).
 * The increment is atomic (SET count = count + 1 ... RETURNING)
 * and the row lock is held to commit, so concurrent failures
 * serialise and lockedUntil never regresses. lockoutMinutesFor
 * is AuthService's single-source formula, passed in to avoid a
 * circular import. The caller passes the D1 audit descriptor
 * (reason/count/lockedUntil only).
 */
export async function recordFailedLoginRow(
  tx: PlatformTx,
  input: {
    userId: string;
    now: Date;
    lockoutMinutesFor: (failedCount: number) => number;
  },
): Promise<{ failedLoginCount: number; lockedUntil: Date | null }> {
  const bumped = await tx.query(
    'UPDATE "PlatformUser" ' +
      'SET "failedLoginCount" = "failedLoginCount" + 1, ' +
      '"updatedAt" = $2 WHERE id = $1 ' +
      'RETURNING "failedLoginCount"',
    [input.userId, wallTime(input.now)],
  );
  if (bumped.length === 0) {
    throw new Error('Platform user not found');
  }
  const failedLoginCount = Number(bumped[0].failedLoginCount);
  const minutes = input.lockoutMinutesFor(failedLoginCount);
  const lockedUntil =
    minutes > 0 ? new Date(input.now.getTime() + minutes * 60_000) : null;
  await tx.query(
    'UPDATE "PlatformUser" SET "lockedUntil" = $2, ' +
      '"updatedAt" = $3 WHERE id = $1',
    [
      input.userId,
      lockedUntil ? wallTime(lockedUntil) : null,
      wallTime(input.now),
    ],
  );
  return { failedLoginCount, lockedUntil };
}

/**
 * Successful-login whole-op (auth.login.write): clear counters +
 * lastLoginAt and insert the refresh token in one tx with the D1
 * audit (caller descriptor). Prisma did these as three separate
 * statements; a failure mid-way could reset counters without
 * issuing a session or vice versa.
 */
export async function recordLoginSuccessRow(
  tx: PlatformTx,
  input: { userId: string; now: Date; token: RefreshTokenInsert },
): Promise<{ familyId: string }> {
  const updated = await tx.query(
    'UPDATE "PlatformUser" SET "lastLoginAt" = $2, ' +
      '"failedLoginCount" = 0, "lockedUntil" = NULL, ' +
      '"updatedAt" = $2 WHERE id = $1 RETURNING id',
    [input.userId, wallTime(input.now)],
  );
  if (updated.length === 0) {
    throw new Error('Platform user not found');
  }
  await insertRefreshToken(tx, input.token);
  return { familyId: input.token.familyId };
}

export interface SessionRow {
  tokenId: string;
  userId: string;
  familyId: string;
  expiresAt: Date;
  revokedAt: Date | null;
  userAgent: string | null;
  ipAddress: string | null;
  user: {
    id: string;
    email: string;
    name: string;
    role: string;
    status: string;
    avatarKey: string | null;
  };
}

/**
 * Refresh session read (auth.session.write, read class).
 * tokenHash is the WHERE bind only — it is not in the SELECT
 * list and never reaches the caller. The joined user row carries
 * safe columns only.
 */
export async function sessionByTokenHash(
  tx: PlatformTx,
  tokenHash: string,
): Promise<SessionRow | null> {
  const rows = await tx.query(
    'SELECT t.id AS "tokenId", t."userId", t."familyId", ' +
      '(t."expiresAt" AT TIME ZONE \'UTC\') AS "expiresAt", ' +
      '(t."revokedAt" AT TIME ZONE \'UTC\') AS "revokedAt", ' +
      't."userAgent", t."ipAddress", ' +
      'u.id AS "uId", u.email AS "uEmail", u.name AS "uName", ' +
      'u.role::text AS "uRole", u.status::text AS "uStatus", ' +
      'u."avatarKey" AS "uAvatarKey" ' +
      'FROM "PlatformRefreshToken" t ' +
      'JOIN "PlatformUser" u ON u.id = t."userId" ' +
      'WHERE t."tokenHash" = $1',
    [tokenHash],
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    tokenId: row.tokenId as string,
    userId: row.userId as string,
    familyId: row.familyId as string,
    expiresAt: toDateOrNull(row.expiresAt) as Date,
    revokedAt: toDateOrNull(row.revokedAt),
    userAgent: row.userAgent as string | null,
    ipAddress: row.ipAddress as string | null,
    user: {
      id: row.uId as string,
      email: row.uEmail as string,
      name: row.uName as string,
      role: row.uRole as string,
      status: row.uStatus as string,
      avatarKey: row.uAvatarKey as string | null,
    },
  };
}

/**
 * Sentinel: a concurrent rotation already revoked this token.
 * Thrown inside the tx so it rolls back with no insert and no
 * audit row; AuthService maps it to the same 401 as an invalid
 * refresh token. Exactly one rotation of a token can commit.
 */
export class SessionRotateLostError extends Error {
  constructor() {
    super('Refresh token already rotated');
    this.name = 'SessionRotateLostError';
  }
}

/**
 * Exactly-once rotation (auth.session.write): conditional revoke
 * of the presented token + insert of its replacement in one tx
 * with the D1 audit (caller descriptor). Prisma revoked and
 * inserted as separate statements, so two concurrent refreshes
 * of one token could both succeed.
 */
export async function rotateSessionRow(
  tx: PlatformTx,
  input: {
    tokenId: string;
    userId: string;
    now: Date;
    token: RefreshTokenInsert;
  },
): Promise<{ familyId: string; rotatedCount: number }> {
  const revoked = await tx.query(
    'UPDATE "PlatformRefreshToken" SET "revokedAt" = $3 ' +
      'WHERE id = $1 AND "userId" = $2 AND "revokedAt" IS NULL ' +
      'RETURNING id',
    [input.tokenId, input.userId, wallTime(input.now)],
  );
  if (revoked.length === 0) throw new SessionRotateLostError();
  await insertRefreshToken(tx, input.token);
  return { familyId: input.token.familyId, rotatedCount: 1 };
}

/**
 * Reuse-detection family revoke (auth.session.write): every live
 * token in the family, count returned for the audit descriptor.
 * tokenHash never read or bound here.
 */
export async function revokeSessionFamilyRow(
  tx: PlatformTx,
  input: { familyId: string; now: Date },
): Promise<{ revokedCount: number }> {
  const rows = await tx.query(
    'UPDATE "PlatformRefreshToken" SET "revokedAt" = $2 ' +
      'WHERE "familyId" = $1 AND "revokedAt" IS NULL RETURNING id',
    [input.familyId, wallTime(input.now)],
  );
  return { revokedCount: rows.length };
}

/**
 * Sentinel: the write matched nothing (unknown/already-revoked
 * token, no live sessions). Thrown inside the tx so it rolls
 * back with NO audit row — logout stays idempotent and
 * audit-free on a no-op, exactly like the Prisma path;
 * AuthService catches it outside and returns success.
 */
export class SessionNoopError extends Error {
  constructor() {
    super('No live session matched');
    this.name = 'SessionNoopError';
  }
}

/**
 * Logout by presented token (auth.session.write): tokenHash is
 * the WHERE bind only, never selected. No match = sentinel
 * rollback (no audit); a match revokes + audits in-tx (audit
 * gain vs Prisma, which recorded nothing — D1 requires the row).
 */
export async function logoutTokenRow(
  tx: PlatformTx,
  input: { tokenHash: string; now: Date },
): Promise<{ tokenId: string; userId: string; familyId: string }> {
  const rows = await tx.query(
    'UPDATE "PlatformRefreshToken" SET "revokedAt" = $2 ' +
      'WHERE "tokenHash" = $1 AND "revokedAt" IS NULL ' +
      'RETURNING id, "userId", "familyId"',
    [input.tokenHash, wallTime(input.now)],
  );
  if (rows.length === 0) throw new SessionNoopError();
  return {
    tokenId: rows[0].id as string,
    userId: rows[0].userId as string,
    familyId: rows[0].familyId as string,
  };
}

/**
 * Revoke every live session of a user (auth.session.write for
 * central logout; auth.password.write inside changePasswordRow).
 * Count only — tokenHash never read or bound.
 */
export async function revokeUserSessionsRow(
  tx: PlatformTx,
  input: { userId: string; now: Date },
): Promise<{ revokedCount: number }> {
  const rows = await tx.query(
    'UPDATE "PlatformRefreshToken" SET "revokedAt" = $2 ' +
      'WHERE "userId" = $1 AND "revokedAt" IS NULL RETURNING id',
    [input.userId, wallTime(input.now)],
  );
  return { revokedCount: rows.length };
}

/**
 * Self password change whole-op (auth.password.write): new hash
 * (bind-only) + revoke all live sessions in one tx with the D1
 * audit (caller descriptor, counts only). operator=self and
 * ACTIVE are re-checked in the UPDATE predicate against the
 * app.operator_id GUC, so a status flip or identity mismatch
 * between the credential read and this write fails closed with
 * the same 401 as the pre-read. Central-ba ordering is the
 * caller's: BA change first, this local dual-write second.
 */
export async function changePasswordRow(
  tx: PlatformTx,
  input: { userId: string; newPasswordHash: string; now: Date },
): Promise<{ revokedCount: number }> {
  const updated = await tx.query(
    'UPDATE "PlatformUser" SET "passwordHash" = $2, ' +
      '"updatedAt" = $3 WHERE id = $1 ' +
      "AND id::text = current_setting('app.operator_id', true) " +
      "AND status = 'ACTIVE' RETURNING id",
    [input.userId, input.newPasswordHash, wallTime(input.now)],
  );
  if (updated.length === 0) {
    throw new UnauthorizedException('Platform account is not active');
  }
  return revokeUserSessionsRow(tx, {
    userId: input.userId,
    now: input.now,
  });
}
