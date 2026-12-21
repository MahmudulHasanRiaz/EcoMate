// Internal-route ops on the scoped Drizzle pool. Prisma removal:
// dual-path dispatch + Prisma delegate legs deleted; the proven
// SQL legs are the only path (live staging+prod before removal).
// Secret columns are never selected beyond the established shapes:
// session.token, account.password/tokens and twoFactor.secret /
// backupCodes never leave the DB here. Writes are whole-op txs
// (existence check and mutation atomic); user.updatedAt is bound
// explicitly (no DB trigger). The *Sql legs stay exported for
// golden proof against real PG.
import { randomUUID } from 'node:crypto';
import { and, asc, count, desc, eq, ilike, or } from 'drizzle-orm';
import {
  account,
  loginLockout,
  member,
  organization,
  session,
  twoFactor,
  user,
} from './schema.js';
import type { AuthDrizzleDb } from './auth-db.js';
import { escapeIlikeEquals } from './direct-reads.js';
import type { ServiceTableDeps } from './service-tables.js';

export interface InternalSessionRow {
  id: string;
  userAgent: string | null;
  ipAddress: string | null;
  createdAt: Date;
  updatedAt: Date;
  expiresAt: Date;
}


/** Public-shape user fields the internal create/update ops return. */
export interface InternalUserRow {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  role: string | null;
  platformRole: string | null;
  createdAt: Date;
}

export interface InternalOpsDeps {
  authDb: AuthDrizzleDb;
}

export function internalOpsDeps(
  serviceTables: ServiceTableDeps,
): InternalOpsDeps {
  return { authDb: serviceTables.authDb };
}



// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export async function findUserIdById(
  deps: InternalOpsDeps,
  id: string,
): Promise<{ id: string } | null> {
  const authDb = deps.authDb;
  return authDb.withDrizzle(async (db) => {
    const [row] = await db
      .select({ id: user.id })
      .from(user)
      .where(eq(user.id, id))
      .limit(1);
    return row ?? null;
  });
}

export async function searchInternalUsers(
  deps: InternalOpsDeps,
  q: string,
  limit: number,
): Promise<Array<{ id: string; name: string; email: string }>> {
  const authDb = deps.authDb;
  // Contains-insensitive = ILIKE %q% with % _ \ escaped;
  // email unique, so email-ASC order is total.
  const pattern = `%${escapeIlikeEquals(q)}%`;
  return authDb.withDrizzle(async (db) =>
    db
      .select({ id: user.id, name: user.name, email: user.email })
      .from(user)
      .where(or(ilike(user.email, pattern), ilike(user.name, pattern)))
      .orderBy(asc(user.email))
      .limit(limit),
  );
}

export async function listUserSessions(
  deps: InternalOpsDeps,
  userId: string,
): Promise<InternalSessionRow[]> {
  const authDb = deps.authDb;
  // token column never selected (secret-strict).
  // createdAt DESC only: tie order unspecified.
  return authDb.withDrizzle(async (db) =>
    db
      .select({
        id: session.id,
        userAgent: session.userAgent,
        ipAddress: session.ipAddress,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        expiresAt: session.expiresAt,
      })
      .from(session)
      .where(eq(session.userId, userId))
      .orderBy(desc(session.createdAt)),
  );
}

export async function findMembershipRole(
  deps: InternalOpsDeps,
  organizationId: string,
  userId: string,
): Promise<{ role: string } | null> {
  const authDb = deps.authDb;
  return authDb.withDrizzle(async (db) => {
    const [row] = await db
      .select({ role: member.role })
      .from(member)
      .where(
        and(eq(member.organizationId, organizationId), eq(member.userId, userId)),
      )
      .limit(1);
    return row ?? null;
  });
}

export async function listMemberships(
  deps: InternalOpsDeps,
  organizationId: string,
): Promise<Array<{ userId: string; role: string }>> {
  const authDb = deps.authDb;
  // createdAt ASC only: tie order unspecified.
  return authDb.withDrizzle(async (db) =>
    db
      .select({ userId: member.userId, role: member.role })
      .from(member)
      .where(eq(member.organizationId, organizationId))
      .orderBy(asc(member.createdAt)),
  );
}

export async function findAccountId(
  deps: InternalOpsDeps,
  userId: string,
  providerId: string,
): Promise<{ accountId: string } | null> {
  const authDb = deps.authDb;
  // accountId only: password/access/refresh/id tokens never selected.
  return authDb.withDrizzle(async (db) => {
    const [row] = await db
      .select({ accountId: account.accountId })
      .from(account)
      .where(and(eq(account.userId, userId), eq(account.providerId, providerId)))
      .limit(1);
    return row ?? null;
  });
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export async function syncUserRoleSql(
  authDb: AuthDrizzleDb,
  userId: string,
  platformRole: string,
  role: string,
  now: Date = new Date(),
): Promise<boolean> {
  return authDb.withDrizzle(async (db) => {
    const rows = await db
      .update(user)
      .set({ platformRole, role, updatedAt: now })
      .where(eq(user.id, userId))
      .returning({ id: user.id });
    return rows.length === 1;
  });
}

export async function syncUserRole(
  deps: InternalOpsDeps,
  userId: string,
  platformRole: string,
  role: string,
): Promise<boolean> {
  const authDb = deps.authDb;
  return syncUserRoleSql(authDb, userId, platformRole, role);
}

export async function deleteInternalUserSql(
  authDb: AuthDrizzleDb,
  userId: string,
): Promise<boolean> {
  return authDb.withDrizzle(async (db) => {
    const rows = await db
      .delete(user)
      .where(eq(user.id, userId))
      .returning({ id: user.id });
    return rows.length === 1;
  });
}

export async function deleteInternalUser(
  deps: InternalOpsDeps,
  userId: string,
): Promise<boolean> {
  const authDb = deps.authDb;
  return deleteInternalUserSql(authDb, userId);
}

export async function resetUserMfaSql(
  authDb: AuthDrizzleDb,
  userId: string,
  now: Date = new Date(),
): Promise<boolean> {
  return authDb.withDrizzle(async (db) =>
    db.transaction(async (tx) => {
      const [existing] = await tx
        .select({ id: user.id })
        .from(user)
        .where(eq(user.id, userId))
        .limit(1)
        .for('update');
      if (!existing) return false;
      // Secret rows deleted by userId only; secret/backupCodes
      // values are never selected or returned.
      await tx.delete(twoFactor).where(eq(twoFactor.userId, userId));
      await tx
        .update(user)
        .set({ twoFactorEnabled: false, updatedAt: now })
        .where(eq(user.id, userId));
      return true;
    }),
  );
}

export async function resetUserMfa(
  deps: InternalOpsDeps,
  userId: string,
): Promise<boolean> {
  const authDb = deps.authDb;
  return resetUserMfaSql(authDb, userId);
}

export async function revokeAllUserSessionsSql(
  authDb: AuthDrizzleDb,
  userId: string,
): Promise<number | null> {
  return authDb.withDrizzle(async (db) =>
    db.transaction(async (tx) => {
      const [existing] = await tx
        .select({ id: user.id })
        .from(user)
        .where(eq(user.id, userId))
        .limit(1)
        .for('update');
      if (!existing) return null;
      const rows = await tx
        .delete(session)
        .where(eq(session.userId, userId))
        .returning({ id: session.id });
      return rows.length;
    }),
  );
}

export async function revokeAllUserSessions(
  deps: InternalOpsDeps,
  userId: string,
): Promise<number | null> {
  const authDb = deps.authDb;
  return revokeAllUserSessionsSql(authDb, userId);
}

export type RevokeSessionResult = 'ok' | 'user_not_found' | 'session_not_found';

export async function revokeUserSessionSql(
  authDb: AuthDrizzleDb,
  userId: string,
  sessionId: string,
): Promise<RevokeSessionResult> {
  return authDb.withDrizzle(async (db) =>
    db.transaction(async (tx) => {
      const [existing] = await tx
        .select({ id: user.id })
        .from(user)
        .where(eq(user.id, userId))
        .limit(1)
        .for('update');
      if (!existing) return 'user_not_found' as const;
      const rows = await tx
        .delete(session)
        .where(and(eq(session.id, sessionId), eq(session.userId, userId)))
        .returning({ id: session.id });
      return rows.length === 1
        ? ('ok' as const)
        : ('session_not_found' as const);
    }),
  );
}

export async function revokeUserSession(
  deps: InternalOpsDeps,
  userId: string,
  sessionId: string,
): Promise<RevokeSessionResult> {
  const authDb = deps.authDb;
  return revokeUserSessionSql(authDb, userId, sessionId);
}

// ---------------------------------------------------------------------------
// Internal user create/update whole-ops: org/member pre-checks +
// user/account/member writes in ONE tx (member-limit count and
// email-clash check cannot race the write), password hashed BEFORE
// the tx (no CPU-heavy/external work inside), createdAt/updatedAt
// bound explicitly (one shared `now` per op). Unique violations
// normalise to the email_exists result (PG 23505 under
// DrizzleQueryError.cause; any unique). Password hashes are
// write-only here, never selected/returned.
// ---------------------------------------------------------------------------

export interface CreateInternalUserInput {
  name: string;
  email: string;
  emailVerified: boolean;
  /** Plaintext, hashed via the callback; never logged/returned. */
  password?: string;
  organizationId?: string;
  orgRole?: string;
  membershipLimit: number;
  hashPassword: (password: string) => Promise<string>;
}

export type CreateInternalUserResult =
  | { kind: 'created'; user: InternalUserRow }
  | { kind: 'organization_not_found' }
  | { kind: 'organization_member_limit' }
  | { kind: 'email_exists' };

export interface UpdateInternalUserInput {
  userId: string;
  name?: string;
  email?: string;
  password?: string;
  emailVerified?: boolean;
  organizationId?: string;
  /** null removes the membership; undefined leaves it untouched. */
  orgRole?: string | null;
  membershipLimit: number;
  hashPassword: (password: string) => Promise<string>;
}

export type UpdateInternalUserResult =
  | { kind: 'updated'; user: InternalUserRow }
  | { kind: 'user_not_found' }
  | { kind: 'organization_not_found' }
  | { kind: 'organization_member_limit' }
  | { kind: 'email_exists' };

function isUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (code === '23505') return true;
  const cause = (err as { cause?: unknown }).cause;
  return (
    !!cause &&
    typeof cause === 'object' &&
    (cause as { code?: unknown }).code === '23505'
  );
}

const MEMBER_LIMIT = 'ORG_MEMBER_LIMIT';

export async function createInternalUser(
  deps: InternalOpsDeps,
  input: CreateInternalUserInput,
): Promise<CreateInternalUserResult> {
  const authDb = deps.authDb;
  try {
    const passwordHash =
      input.password !== undefined
        ? await input.hashPassword(input.password)
        : undefined;
    return await createInternalUserSql(authDb, input, passwordHash);
  } catch (err) {
    if (isUniqueViolation(err)) return { kind: 'email_exists' };
    throw err;
  }
}


/** SQL leg, exported for golden proof against real PG. */
export async function createInternalUserSql(
  authDb: AuthDrizzleDb,
  input: CreateInternalUserInput,
  passwordHash: string | undefined,
  now: Date = new Date(),
): Promise<CreateInternalUserResult> {
  return authDb.withDrizzle(async (db) =>
    db.transaction(async (tx) => {
      if (input.organizationId !== undefined) {
        const [org] = await tx
          .select({ id: organization.id })
          .from(organization)
          .where(eq(organization.id, input.organizationId))
          .limit(1)
          .for('update');
        if (!org) return { kind: 'organization_not_found' } as const;
        const [row] = await tx
          .select({ n: count() })
          .from(member)
          .where(eq(member.organizationId, input.organizationId));
        if ((row?.n ?? 0) >= input.membershipLimit) {
          return { kind: 'organization_member_limit' } as const;
        }
      }
      const [createdUser] = await tx
        .insert(user)
        .values({
          id: randomUUID(),
          name: input.name,
          email: input.email,
          emailVerified: input.emailVerified,
          role: 'user',
          createdAt: now,
          updatedAt: now,
        })
        .returning({
          id: user.id,
          name: user.name,
          email: user.email,
          emailVerified: user.emailVerified,
          role: user.role,
          platformRole: user.platformRole,
          createdAt: user.createdAt,
        });
      const created = createdUser as InternalUserRow;
      if (passwordHash !== undefined) {
        await tx.insert(account).values({
          id: `acc_${randomUUID()}`,
          accountId: created.id,
          providerId: 'credential',
          userId: created.id,
          password: passwordHash,
          createdAt: now,
          updatedAt: now,
        });
        // A newly created account must not inherit a stale lockout row
        // for its email (keyed by lower-cased email).
        await tx
          .delete(loginLockout)
          .where(eq(loginLockout.email, created.email.trim().toLowerCase()));
      }
      if (input.organizationId !== undefined) {
        await tx.insert(member).values({
          id: `mem_${randomUUID()}`,
          organizationId: input.organizationId,
          userId: created.id,
          role: input.orgRole as string,
          createdAt: now,
        });
      }
      return { kind: 'created', user: created } as const;
    }),
  );
}

export async function updateInternalUser(
  deps: InternalOpsDeps,
  input: UpdateInternalUserInput,
): Promise<UpdateInternalUserResult> {
  const authDb = deps.authDb;
  try {
    const passwordHash =
      input.password !== undefined
        ? await input.hashPassword(input.password)
        : undefined;
    return await updateInternalUserSql(authDb, input, passwordHash);
  } catch (err) {
    if (
      err &&
      typeof err === 'object' &&
      (err as { code?: unknown }).code === MEMBER_LIMIT
    ) {
      return { kind: 'organization_member_limit' };
    }
    if (isUniqueViolation(err)) return { kind: 'email_exists' };
    throw err;
  }
}


/** SQL leg, exported for golden proof against real PG. */
export async function updateInternalUserSql(
  authDb: AuthDrizzleDb,
  input: UpdateInternalUserInput,
  passwordHash: string | undefined,
  now: Date = new Date(),
): Promise<UpdateInternalUserResult> {
  const userCols = {
    id: user.id,
    name: user.name,
    email: user.email,
    emailVerified: user.emailVerified,
    role: user.role,
    platformRole: user.platformRole,
    createdAt: user.createdAt,
  };
  try {
    return await authDb.withDrizzle(async (db) =>
      db.transaction(async (tx) => {
        const [existing] = await tx
          .select(userCols)
        .from(user)
        .where(eq(user.id, input.userId))
        .limit(1)
        .for('update');
      if (!existing) return { kind: 'user_not_found' } as const;
      if (input.email && input.email !== existing.email) {
        const [clash] = await tx
          .select({ id: user.id })
          .from(user)
          .where(eq(user.email, input.email))
          .limit(1);
        if (clash) return { kind: 'email_exists' } as const;
      }
      if (input.organizationId !== undefined) {
        const [org] = await tx
          .select({ id: organization.id })
          .from(organization)
          .where(eq(organization.id, input.organizationId))
          .limit(1)
          .for('update');
        if (!org) return { kind: 'organization_not_found' } as const;
      }
      const userData: {
        name?: string;
        email?: string;
        emailVerified?: boolean;
      } = {};
      if (input.name !== undefined) userData.name = input.name;
      if (input.email !== undefined) userData.email = input.email;
      if (input.emailVerified !== undefined) {
        userData.emailVerified = input.emailVerified;
      }
      let updatedUser = existing as InternalUserRow;
      if (Object.keys(userData).length > 0) {
        const [row] = await tx
          .update(user)
          .set({ ...userData, updatedAt: now })
          .where(eq(user.id, input.userId))
          .returning(userCols);
        updatedUser = row as InternalUserRow;
      }
      if (passwordHash !== undefined) {
        const [existingAccount] = await tx
          .select({ id: account.id })
          .from(account)
          .where(
            and(
              eq(account.userId, input.userId),
              eq(account.providerId, 'credential'),
            ),
          )
          .limit(1);
        if (existingAccount) {
          await tx
            .update(account)
            .set({ password: passwordHash, updatedAt: now })
            .where(eq(account.id, existingAccount.id));
        } else {
          await tx.insert(account).values({
            id: `acc_${randomUUID()}`,
            accountId: input.userId,
            providerId: 'credential',
            userId: input.userId,
            password: passwordHash,
            createdAt: now,
            updatedAt: now,
          });
        }
        // Admin reset must also clear the sign-in lockout: otherwise the
        // fresh temporary password is still rejected ACCOUNT_LOCKED
        // until the 15-min lock expires (same class as EcoMate-Web
        // avelto login bug, 2026-12-21). Keyed by lower-cased email;
        // clear both old and new address when email changes too.
        await tx
          .delete(loginLockout)
          .where(
            or(
              eq(loginLockout.email, existing.email.trim().toLowerCase()),
              eq(loginLockout.email, updatedUser.email.trim().toLowerCase()),
            ),
          );
      }
      if (input.organizationId !== undefined) {
        const orgId = input.organizationId;
        if (input.orgRole === null) {
          await tx
            .delete(member)
            .where(
              and(
                eq(member.organizationId, orgId),
                eq(member.userId, input.userId),
              ),
            );
        } else {
          const [existingMember] = await tx
            .select({ id: member.id })
            .from(member)
            .where(
              and(
                eq(member.organizationId, orgId),
                eq(member.userId, input.userId),
              ),
            )
            .limit(1);
          if (existingMember) {
            await tx
              .update(member)
              .set({ role: input.orgRole as string })
              .where(eq(member.id, existingMember.id));
          } else {
            const [row] = await tx
              .select({ n: count() })
              .from(member)
              .where(eq(member.organizationId, orgId));
            if ((row?.n ?? 0) >= input.membershipLimit) {
              throw Object.assign(new Error('organization_member_limit'), {
                code: MEMBER_LIMIT,
              });
            }
            await tx.insert(member).values({
              id: `mem_${randomUUID()}`,
              organizationId: orgId,
              userId: input.userId,
              role: input.orgRole as string,
              createdAt: now,
            });
          }
        }
      }
        return { kind: 'updated', user: updatedUser } as const;
      }),
    );
  } catch (err) {
    // Member-limit throw inside the tx rolls back user/account
    // writes; surface as result kind.
    if (
      err &&
      typeof err === 'object' &&
      (err as { code?: unknown }).code === MEMBER_LIMIT
    ) {
      return { kind: 'organization_member_limit' };
    }
    throw err;
  }
}
