import type { PlatformTx } from '../database';

/**
 * Drizzle/SQL-first read path for platform users (users.reads
 * closure, P3-A; follows the blog.reads / leads.reads pattern).
 * Pure functions on a PlatformTx the caller minted via withPlatform
 * — this file opens no pool, holds no flag logic, and never falls
 * back to Prisma on error (flag-off is the rollback; UsersService
 * wires the dual-path selection). Parameterized pure SQL only
 * ($1 placeholders, Rust/SQLx-shareable); no raw-SQL escape hatch,
 * no bare pool.
 *
 * Secret rule (hard): passwordHash, mfaSecret, mfaPendingSecret,
 * mfaRecoveryCodes and invite/refresh tokenHash are NEVER selected
 * here. The Prisma reads converted below already used safe selects
 * (userSelect / invite select / session-token select), so the wire
 * shape is unchanged; the one full-row Prisma read converted —
 * listSessions' existence check — only ever fed a 404, so the SQL
 * path selects id alone. Every other full-row findUnique in
 * UsersService is a write-adjacent pre-read (create/update/remove/
 * resetPassword/resetMfa/revokeSession/invite/revokeInvite/
 * acceptInvite, last-superadmin count) — secret-op pre-reads
 * converted in users.secrets.drizzle.ts (P12-B); the
 * last-superadmin count stays pinned on Prisma.
 *
 * Shape contract: exact Prisma shapes of the reads replaced —
 * list/detail carry userSelect key order, invites carry their
 * select, session token rows carry the fields the family-grouping
 * code consumes. Dates are timestamp(3) wall-time = UTC (Prisma's
 * reading): `(col AT TIME ZONE 'UTC')` reproduces that instant as
 * timestamptz on any session TZ; the mapper normalises to Date
 * even if a driver/fake returns UTC text. The invite-expiry cutoff
 * is bound as ISO text with the Z stripped (wall-time to wall-time,
 * blog/leads convention).
 *
 * Filter semantics replicate UsersService.list exactly: role/status
 * equality (the service only routes enum-valid values here —
 * invalid values stay on Prisma so its validation error is
 * preserved byte-identical), search trimmed by the caller,
 * case-insensitive contains on email/name with LIKE wildcards
 * (% _ \) escaped and ESCAPE '\'.
 *
 * Deliberate divergences (ordering only where Prisma left it
 * unspecified): id tiebreakers appended to list (createdAt DESC,
 * id DESC), invites (createdAt DESC, id DESC) and session tokens
 * (createdAt DESC, id DESC — family grouping still sees
 * newest-first). List data + count run on the SAME tx handle (one
 * read-only snapshot — mirrors the Prisma $transaction array
 * form); the caller owns tx minting/commit.
 */

export interface PlatformUserRow {
  id: string;
  email: string;
  name: string;
  role: string;
  status: string;
  avatarKey: string | null;
  lastLoginAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface PendingInviteRow {
  id: string;
  email: string;
  name: string;
  role: string;
  expiresAt: Date;
  createdAt: Date;
}

export interface RefreshTokenRow {
  familyId: string;
  userAgent: string | null;
  ipAddress: string | null;
  lastUsedAt: Date | null;
  expiresAt: Date;
  revokedAt: Date | null;
  createdAt: Date;
}

export const USER_COLUMNS =
  'id, email, name, role::text AS role, status::text AS status, ' +
  '"avatarKey", ("lastLoginAt" AT TIME ZONE \'UTC\') AS "lastLoginAt", ' +
  '("createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
  '("updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt"';

export function toPlatformDate(value: unknown): Date {
  if (value instanceof Date) return value;
  const text = String(value);
  // Naive UTC text (no offset) must be read as UTC, not host-local;
  // offset-bearing timestamptz text parses correctly as-is.
  const naive = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(
    text,
  );
  return new Date(naive ? `${text.replace(' ', 'T')}Z` : text);
}

export function toPlatformDateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : toPlatformDate(value);
}

/** Escape LIKE/ILIKE wildcards so a search term matches literally. */
function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, '\\$&')}%`;
}

/** Wall-time bind for timestamp(3) comparisons (Z stripped). */
function wallTime(date: Date): string {
  return date.toISOString().replace(/Z$/, '');
}

export function mapPlatformUserRow(row: Record<string, unknown>): PlatformUserRow {
  return {
    id: row.id as string,
    email: row.email as string,
    name: row.name as string,
    role: row.role as string,
    status: row.status as string,
    avatarKey: row.avatarKey as string | null,
    lastLoginAt: toPlatformDateOrNull(row.lastLoginAt),
    createdAt: toPlatformDate(row.createdAt),
    updatedAt: toPlatformDate(row.updatedAt),
  };
}

export async function listPlatformUsers(
  tx: PlatformTx,
  query: {
    page: number;
    limit: number;
    role?: string;
    status?: string;
    search?: string;
  },
): Promise<{ data: PlatformUserRow[]; total: number }> {
  const params: unknown[] = [];
  const conditions: string[] = [];
  const bind = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };
  if (query.role) conditions.push(`role::text = ${bind(query.role)}`);
  if (query.status) conditions.push(`status::text = ${bind(query.status)}`);
  if (query.search) {
    const pattern = bind(likePattern(query.search));
    conditions.push(
      `(email ILIKE ${pattern} ESCAPE '\\' OR name ILIKE ${pattern} ESCAPE '\\')`,
    );
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const rows = await tx.query(
    `SELECT ${USER_COLUMNS} FROM "PlatformUser" ${where} ` +
      `ORDER BY "createdAt" DESC, id DESC ` +
      `LIMIT ${bind(query.limit)} OFFSET ${bind((query.page - 1) * query.limit)}`,
    params,
  );
  const countParams = params.slice(0, params.length - 2);
  const countRows = await tx.query(
    `SELECT count(*)::text AS total FROM "PlatformUser" ${where}`,
    countParams,
  );
  return {
    data: rows.map(mapPlatformUserRow),
    total: Number(countRows[0]?.total ?? 0),
  };
}

export async function platformUserById(
  tx: PlatformTx,
  id: string,
): Promise<PlatformUserRow | null> {
  const rows = await tx.query(
    `SELECT ${USER_COLUMNS} FROM "PlatformUser" WHERE id = $1`,
    [id],
  );
  return rows.length ? mapPlatformUserRow(rows[0]) : null;
}

/** Existence only (listSessions 404 gate) — id alone, never secrets. */
export async function platformUserExists(
  tx: PlatformTx,
  id: string,
): Promise<boolean> {
  const rows = await tx.query(
    'SELECT id FROM "PlatformUser" WHERE id = $1',
    [id],
  );
  return rows.length > 0;
}

export async function listPendingInvites(
  tx: PlatformTx,
  now: Date,
): Promise<PendingInviteRow[]> {
  const rows = await tx.query(
    'SELECT id, email, name, role::text AS role, ' +
      '("expiresAt" AT TIME ZONE \'UTC\') AS "expiresAt", ' +
      '("createdAt" AT TIME ZONE \'UTC\') AS "createdAt" ' +
      'FROM "PlatformUserInvite" ' +
      'WHERE "usedAt" IS NULL AND "expiresAt" > $1 ' +
      'ORDER BY "createdAt" DESC, id DESC',
    [wallTime(now)],
  );
  return rows.map((row) => ({
    id: row.id as string,
    email: row.email as string,
    name: row.name as string,
    role: row.role as string,
    expiresAt: toPlatformDate(row.expiresAt),
    createdAt: toPlatformDate(row.createdAt),
  }));
}

export async function listRefreshTokenRows(
  tx: PlatformTx,
  userId: string,
): Promise<RefreshTokenRow[]> {
  const rows = await tx.query(
    'SELECT "familyId", "userAgent", "ipAddress", ' +
      '("lastUsedAt" AT TIME ZONE \'UTC\') AS "lastUsedAt", ' +
      '("expiresAt" AT TIME ZONE \'UTC\') AS "expiresAt", ' +
      '("revokedAt" AT TIME ZONE \'UTC\') AS "revokedAt", ' +
      '("createdAt" AT TIME ZONE \'UTC\') AS "createdAt" ' +
      'FROM "PlatformRefreshToken" WHERE "userId" = $1 ' +
      'ORDER BY "createdAt" DESC, id DESC',
    [userId],
  );
  return rows.map((row) => ({
    familyId: row.familyId as string,
    userAgent: row.userAgent as string | null,
    ipAddress: row.ipAddress as string | null,
    lastUsedAt: toPlatformDateOrNull(row.lastUsedAt),
    expiresAt: toPlatformDate(row.expiresAt),
    revokedAt: toPlatformDateOrNull(row.revokedAt),
    createdAt: toPlatformDate(row.createdAt),
  }));
}
