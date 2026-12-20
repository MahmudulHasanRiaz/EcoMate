import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import type {
  PlatformClosureKey,
  PlatformPurpose,
  PlatformTx,
} from '../database';
import {
  USER_COLUMNS,
  mapPlatformUserRow,
  toPlatformDate,
  type PlatformUserRow,
} from './users.drizzle';

/**
 * Coordinator integration (P12-B): strict purposes
 * 'users.create.write' / 'users.password.write' /
 * 'users.mfa.write' / 'users.invite.write' (SUPERADMIN only)
 * and 'users.invite.accept' (no operator roles, system job
 * 'invite-accept' only) are REGISTERED (P12-D, incl.
 * PLATFORM_PURPOSE_SYSTEM_JOBS fail-closed). Still needed
 * before enabling (batch report lines): closure
 * 'users.secrets' + PLATFORM_DRIZZLE_CLOSURE_USERS_SECRETS OFF,
 * and context.ts operationClass allowlist ['read','write']
 * for these purposes — 'read' is the existence/validity
 * decision read that must precede the central-ba call;
 * registered ['write'] alone makes that mint throw
 * (fail-closed). Do NOT enable before those lines + DEC-27
 * shadow/soak.
 */
export const USERS_SECRETS = 'users.secrets' as PlatformClosureKey;
export const USERS_CREATE_WRITE_PURPOSE =
  'users.create.write' as PlatformPurpose;
export const USERS_PASSWORD_WRITE_PURPOSE =
  'users.password.write' as PlatformPurpose;
export const USERS_MFA_WRITE_PURPOSE = 'users.mfa.write' as PlatformPurpose;
export const USERS_INVITE_WRITE_PURPOSE =
  'users.invite.write' as PlatformPurpose;
export const USERS_INVITE_ACCEPT_PURPOSE =
  'users.invite.accept' as PlatformPurpose;

/**
 * Drizzle/SQL-first SECRET path for platform users (P12-B;
 * Boss-approved P10-C secret design). Pure functions on a
 * PlatformTx minted via withPlatform under the strict purpose
 * for the operation class — never a generic users/secret
 * purpose. Parameterized pure SQL only.
 *
 * Secret discipline: passwordHash is a write-only bind (never
 * selected, never RETURNING — safe USER_COLUMNS only);
 * invite tokenHash is a write-only bind on create and a
 * WHERE-bind only on accept (never selected/returned);
 * temporary passwords / invite tokens are generated app-side
 * and returned once exactly as Prisma. Audit descriptors
 * (caller's, D1 in-tx) carry email/name/role/counts only.
 *
 * Ordering parity: central-ba calls stay OUTSIDE/before these
 * txs in UsersService (central-first, id = central id), so the
 * existence/validity decision reads below run first under
 * operationClass 'read', then the write tx. Invite mail is
 * dispatched after commit by the caller.
 *
 * Exactly-once: invite accept is a conditional claim
 * (usedAt IS NULL + unexpired, tokenHash WHERE-bind) + user
 * insert in ONE tx — concurrent accepts commit for exactly
 * one caller; the loser's tx rolls back whole. A duplicate
 * email surfacing at insert (23505) maps to the same Conflict
 * as the pre-read and un-claims the invite via rollback.
 */

function wallTime(value: Date): string {
  return value.toISOString().replace(/Z$/, '');
}

function sqlState(err: unknown): string | undefined {
  const e = err as { code?: unknown; cause?: { code?: unknown } };
  if (typeof e?.code === 'string') return e.code;
  if (typeof e?.cause?.code === 'string') return e.cause.code;
  return undefined;
}

/** Existence decision read (id only — no secret column touched). */
export async function platformUserExistsByEmail(
  tx: PlatformTx,
  email: string,
): Promise<boolean> {
  const rows = await tx.query(
    'SELECT id FROM "PlatformUser" WHERE email = $1',
    [email],
  );
  return rows.length > 0;
}

/** Existence decision read (id only — no secret column touched). */
export async function platformUserExistsById(
  tx: PlatformTx,
  id: string,
): Promise<boolean> {
  const rows = await tx.query('SELECT id FROM "PlatformUser" WHERE id = $1', [
    id,
  ]);
  return rows.length > 0;
}

export interface InsertPlatformUserInput {
  /** Central-ba id when present (id = central id invariant). */
  id?: string;
  email: string;
  name: string;
  role: string;
  /** bcrypt hash, write-only bind. */
  passwordHash: string;
}

/**
 * Insert one platform user; RETURNING is the safe userSelect
 * shape only. 23505 (concurrent create of the same email)
 * maps to the pre-read's Conflict — Prisma would surface an
 * unhandled P2002 here, so this is strictly stronger.
 */
export async function insertPlatformUser(
  tx: PlatformTx,
  input: InsertPlatformUserInput,
): Promise<PlatformUserRow> {
  const now = wallTime(new Date());
  try {
    const rows = await tx.query(
      'INSERT INTO "PlatformUser" (id, email, "passwordHash", name, ' +
        'role, "createdAt", "updatedAt") VALUES ' +
        '(COALESCE($1, gen_random_uuid()::text), $2, $3, $4, ' +
        `$5::"PlatformUserRole", $6, $6) RETURNING ${USER_COLUMNS}`,
      [input.id ?? null, input.email, input.passwordHash, input.name, input.role, now],
    );
    return mapPlatformUserRow(rows[0]);
  } catch (err) {
    if (sqlState(err) === '23505') {
      throw new ConflictException('A platform user with this email exists');
    }
    throw err;
  }
}

/**
 * SUPERADMIN password reset write leg: hash replace + session
 * revoke, one tx (central leg already ran in the caller).
 * Missing user keeps the 404 (concurrent delete; Prisma's
 * update would P2025).
 */
export async function resetPlatformUserPassword(
  tx: PlatformTx,
  input: { id: string; passwordHash: string },
): Promise<void> {
  const now = wallTime(new Date());
  const rows = await tx.query(
    'UPDATE "PlatformUser" SET "passwordHash" = $2, "updatedAt" = $3 ' +
      'WHERE id = $1 RETURNING id',
    [input.id, input.passwordHash, now],
  );
  if (rows.length === 0) {
    throw new NotFoundException('Platform user not found');
  }
  await tx.query(
    'UPDATE "PlatformRefreshToken" SET "revokedAt" = $2 ' +
      'WHERE "userId" = $1 AND "revokedAt" IS NULL',
    [input.id, now],
  );
}

export interface CreatedInviteRow {
  id: string;
  email: string;
  name: string;
  role: string;
  expiresAt: Date;
}

/**
 * Invite create/replace, one tx: existing-user Conflict,
 * pending-invite replace (one live invite per email), insert.
 * tokenHash is a write-only bind, never RETURNING. Mail is
 * dispatched by the caller after commit; the D1 audit
 * descriptor therefore cannot carry delivered/deliveryError
 * (Prisma audited post-send) — reported divergence.
 */
export async function createPlatformUserInvite(
  tx: PlatformTx,
  input: {
    email: string;
    name: string;
    role: string;
    /** SHA-256 of the invite token, write-only bind. */
    tokenHash: string;
    expiresAt: Date;
    createdById: string;
  },
): Promise<CreatedInviteRow> {
  if (await platformUserExistsByEmail(tx, input.email)) {
    throw new ConflictException('A platform user with this email exists');
  }
  await tx.query(
    'DELETE FROM "PlatformUserInvite" WHERE email = $1 AND "usedAt" IS NULL',
    [input.email],
  );
  const rows = await tx.query(
    'INSERT INTO "PlatformUserInvite" (id, email, name, role, ' +
      '"tokenHash", "expiresAt", "createdById", "createdAt") VALUES ' +
      '(gen_random_uuid()::text, $1, $2, $3::"PlatformUserRole", $4, ' +
      '$5, $6, $7) RETURNING id, email, name, role::text AS role, ' +
      '("expiresAt" AT TIME ZONE \'UTC\') AS "expiresAt"',
    [
      input.email,
      input.name,
      input.role,
      input.tokenHash,
      wallTime(input.expiresAt),
      input.createdById,
      wallTime(new Date()),
    ],
  );
  const row = rows[0];
  return {
    id: row.id as string,
    email: row.email as string,
    name: row.name as string,
    role: row.role as string,
    expiresAt: toPlatformDate(row.expiresAt),
  };
}

export interface InviteForAcceptRow {
  email: string;
  name: string;
  role: string;
  expiresAt: Date;
  used: boolean;
  userExists: boolean;
}

/**
 * Accept decision read: tokenHash is a WHERE-bind only, never
 * selected. Null = unknown token; the caller collapses
 * missing/used/expired into the one non-leaking 400, then the
 * existing-user Conflict, in Prisma's order. Runs before the
 * central-ba create so a bad invite never creates a central
 * user.
 */
export async function readPlatformInviteForAccept(
  tx: PlatformTx,
  tokenHash: string,
): Promise<InviteForAcceptRow | null> {
  const rows = await tx.query(
    'SELECT email, name, role::text AS role, ' +
      '("expiresAt" AT TIME ZONE \'UTC\') AS "expiresAt", ' +
      '("usedAt" IS NOT NULL) AS used FROM "PlatformUserInvite" ' +
      'WHERE "tokenHash" = $1',
    [tokenHash],
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    email: row.email as string,
    name: row.name as string,
    role: row.role as string,
    expiresAt: toPlatformDate(row.expiresAt),
    used: row.used === true,
    userExists: await platformUserExistsByEmail(tx, row.email as string),
  };
}

/**
 * Accept claim + user create, one tx, exactly-once: the claim
 * is conditional on unused + unexpired (tokenHash WHERE-bind
 * only); a concurrent accept/revoke/expiry makes it 0 rows =
 * the same non-leaking 400, and no user is created. Email and
 * role come from the claimed row, never the request.
 */
export async function acceptPlatformUserInvite(
  tx: PlatformTx,
  input: {
    /** SHA-256 of the presented token, WHERE-bind only. */
    tokenHash: string;
    /** Central-ba id when present (id = central id invariant). */
    centralId?: string;
    name: string;
    /** bcrypt hash, write-only bind. */
    passwordHash: string;
  },
): Promise<PlatformUserRow> {
  const now = new Date();
  const claimed = await tx.query(
    'UPDATE "PlatformUserInvite" SET "usedAt" = $2 ' +
      'WHERE "tokenHash" = $1 AND "usedAt" IS NULL ' +
      'AND "expiresAt" > $2 RETURNING email, role::text AS role',
    [input.tokenHash, wallTime(now)],
  );
  if (claimed.length === 0) {
    throw new BadRequestException('Invalid or expired invite');
  }
  return insertPlatformUser(tx, {
    id: input.centralId,
    email: claimed[0].email as string,
    name: input.name,
    role: claimed[0].role as string,
    passwordHash: input.passwordHash,
  });
}
