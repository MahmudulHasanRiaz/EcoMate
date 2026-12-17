import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import type { PlatformTx } from '../database';
import {
  USER_COLUMNS,
  mapPlatformUserRow,
  type PlatformUserRow,
} from './users.drizzle';

/**
 * Drizzle/SQL-first write path for platform users (users.writes
 * closure, P5-D; follows the blog.writes pattern). Pure functions on
 * a PlatformTx the caller minted via withPlatform under purpose
 * 'users.write', operationClass 'write' — no pool, no flag logic,
 * never falls back to Prisma. Parameterized pure SQL only.
 *
 * SAFE subset only. PINNED on Prisma (secret/password/MFA/
 * external-central ordering — never split, never select secrets):
 * create + acceptInvite (passwordHash write, central create first),
 * resetPassword, resetMfa (via MfaService.clearMfa), invite
 * (tokenHash write + mail send). This file never selects
 * passwordHash / mfaSecret / mfaPendingSecret / mfaRecoveryCodes /
 * any tokenHash — pre-reads name only the safe columns the
 * guards/audit consume (the Prisma pre-reads were full-row; the
 * wire/audit shapes are unchanged). P10-C: revokeSession's legacy
 * family revoke converted below — familyId is a session
 * identifier, not a secret; tokenHash is never read or bound.
 * Central-ba session revoke stays on the central service.
 *
 * Converted: remove (P6-D, see deletePlatformUser), update
 * (name/role/status only; self + last-superadmin
 * guards re-checked inside the tx on a FOR UPDATE row; the central
 * role-sync/session-revoke stays post-commit in UsersService,
 * exactly as on the Prisma path) and revokeInvite (delete; audit
 * before = email/role only).
 *
 * Audit: not written here — UsersService passes the descriptor to
 * withPlatform and the facade inserts it in the same tx (D1
 * fail-closed). The Prisma path keeps its post-commit
 * audit.record(); the SQL path must never call it (no double audit).
 *
 * Parity: same exceptions/messages/order as UsersService's Prisma
 * path; updatedAt binds wall-time text (timestamp(3) = UTC) and
 * bumps even on an empty-data update, like Prisma @updatedAt;
 * role/status bind with enum casts (the service only routes
 * enum-valid values here, invalid stays on Prisma). A 0-row
 * DELETE after the existence check throws a P2025-shaped error.
 * Pre-existing race kept: the last-superadmin count is not
 * serialised against a concurrent demotion of another superadmin
 * (same on Prisma).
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

export interface UpdatePlatformUserInput {
  id: string;
  actorId: string;
  name?: string;
  role?: string;
  status?: string;
}

export interface UpdatePlatformUserResult {
  user: PlatformUserRow;
  before: { name: string; role: string; status: string };
  /** Role value changed (UsersService central role-sync trigger). */
  roleChanged: boolean;
  /** Status value changed (central session-revoke trigger). */
  statusChanged: boolean;
}

export async function updatePlatformUser(
  tx: PlatformTx,
  input: UpdatePlatformUserInput,
): Promise<UpdatePlatformUserResult> {
  const rows = await tx.query(
    'SELECT name, role::text AS role, status::text AS status ' +
      'FROM "PlatformUser" WHERE id = $1 FOR UPDATE',
    [input.id],
  );
  if (rows.length === 0) {
    throw new NotFoundException('Platform user not found');
  }
  const current = {
    name: rows[0].name as string,
    role: rows[0].role as string,
    status: rows[0].status as string,
  };
  const roleChanged =
    input.role !== undefined && input.role !== current.role;
  const statusChanged =
    input.status !== undefined && input.status !== current.status;
  if (input.id === input.actorId && (roleChanged || statusChanged)) {
    throw new BadRequestException(
      'You cannot change your own role or status',
    );
  }
  if (
    current.role === 'SUPERADMIN' &&
    current.status === 'ACTIVE' &&
    ((roleChanged && input.role !== 'SUPERADMIN') ||
      (statusChanged && input.status !== 'ACTIVE'))
  ) {
    const countRows = await tx.query(
      'SELECT count(*)::text AS total FROM "PlatformUser" ' +
        "WHERE role = 'SUPERADMIN' AND status = 'ACTIVE' AND id <> $1",
      [input.id],
    );
    if (Number(countRows[0]?.total ?? 0) === 0) {
      throw new ConflictException(
        'Cannot remove the last active superadmin',
      );
    }
  }

  const params: unknown[] = [input.id];
  const sets: string[] = [];
  const bind = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };
  if (input.name !== undefined) sets.push(`name = ${bind(input.name)}`);
  if (input.role !== undefined) {
    sets.push(`role = ${bind(input.role)}::"PlatformUserRole"`);
  }
  if (input.status !== undefined) {
    sets.push(`status = ${bind(input.status)}::"PlatformUserStatus"`);
  }
  sets.push(`"updatedAt" = ${bind(wallTime(new Date()))}`);
  const updated = await tx.query(
    `UPDATE "PlatformUser" SET ${sets.join(', ')} WHERE id = $1 ` +
      `RETURNING ${USER_COLUMNS}`,
    params,
  );
  if (updated.length === 0) throw p2025();
  return {
    user: mapPlatformUserRow(updated[0]),
    before: current,
    roleChanged,
    statusChanged,
  };
}

export interface RevokeInviteResult {
  before: { email: string; role: string };
}

/** Delete one invite; tokenHash is never selected. */
export async function revokePlatformUserInvite(
  tx: PlatformTx,
  id: string,
): Promise<RevokeInviteResult> {
  const rows = await tx.query(
    'SELECT email, role::text AS role FROM "PlatformUserInvite" ' +
      'WHERE id = $1 FOR UPDATE',
    [id],
  );
  if (rows.length === 0) throw new NotFoundException('Invite not found');
  const deleted = await tx.query(
    'DELETE FROM "PlatformUserInvite" WHERE id = $1 RETURNING id',
    [id],
  );
  if (deleted.length === 0) throw p2025();
  return {
    before: {
      email: rows[0].email as string,
      role: rows[0].role as string,
    },
  };
}

export interface DeletePlatformUserResult {
  before: { email: string; name: string; role: string };
}

/**
 * Delete one DISABLED platform user (P6-D harder subset; was pinned
 * in P5-D for the central-delete-first ordering). The central delete
 * stays OUTSIDE/before this tx in UsersService, exactly as on the
 * Prisma path; the shared Prisma guard pre-read (404/self/DISABLED)
 * also stays before it. This closure re-checks atomically:
 * conditional DELETE on status='DISABLED' AND id <> actor, so a
 * concurrent reactivation wins and surfaces the same 409 (Prisma
 * would have deleted unconditionally — safer divergence, Boss call
 * at flip). Secrets never selected; FK cascades are the DB's, same
 * as Prisma. Audit descriptor is the caller's (D1 in-tx).
 */
export async function deletePlatformUser(
  tx: PlatformTx,
  input: { id: string; actorId: string },
): Promise<DeletePlatformUserResult> {
  const rows = await tx.query(
    'DELETE FROM "PlatformUser" WHERE id = $1 ' +
      "AND status = 'DISABLED' AND id <> $2 " +
      'RETURNING email, name, role::text AS role',
    [input.id, input.actorId],
  );
  if (rows.length === 0) {
    const existing = await tx.query(
      'SELECT status::text AS status FROM "PlatformUser" WHERE id = $1',
      [input.id],
    );
    if (existing.length === 0) {
      throw new NotFoundException('Platform user not found');
    }
    if (input.id === input.actorId) {
      throw new BadRequestException('You cannot delete your own account');
    }
    throw new ConflictException('Disable the account first, then delete it');
  }
  return {
    before: {
      email: rows[0].email as string,
      name: rows[0].name as string,
      role: rows[0].role as string,
    },
  };
}

export interface RevokeSessionFamilyResult {
  revokedCount: number;
}

/**
 * Revoke one legacy session family (P10-C): user existence (id
 * only), family existence, then one conditional UPDATE stamping
 * revokedAt on still-live rows — all in the caller's tx with the
 * D1 audit descriptor, so existence check and revoke cannot split
 * (Prisma: findMany + updateMany on separate statements).
 * Idempotent like Prisma: an already-revoked family succeeds with
 * revokedCount 0; unknown user/family keep their 404 messages.
 * tokenHash is never selected or bound.
 */
export async function revokePlatformSessionFamily(
  tx: PlatformTx,
  input: { userId: string; familyId: string },
): Promise<RevokeSessionFamilyResult> {
  const users = await tx.query(
    'SELECT id FROM "PlatformUser" WHERE id = $1',
    [input.userId],
  );
  if (users.length === 0) {
    throw new NotFoundException('Platform user not found');
  }
  const family = await tx.query(
    'SELECT id FROM "PlatformRefreshToken" ' +
      'WHERE "userId" = $1 AND "familyId" = $2 LIMIT 1',
    [input.userId, input.familyId],
  );
  if (family.length === 0) {
    throw new NotFoundException('Session not found');
  }
  const revoked = await tx.query(
    'UPDATE "PlatformRefreshToken" SET "revokedAt" = $3 ' +
      'WHERE "userId" = $1 AND "familyId" = $2 AND "revokedAt" IS NULL ' +
      'RETURNING id',
    [input.userId, input.familyId, wallTime(new Date())],
  );
  return { revokedCount: revoked.length };
}
