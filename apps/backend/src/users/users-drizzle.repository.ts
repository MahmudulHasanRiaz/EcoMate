import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle SAFE read path for users (packet15-H, dual-path
 * flag-off, tags pattern). AUTH-CAREFUL boundary: the tenant
 * "User" table (UserProfile @@map) holds NO password/MFA/role
 * columns after identity collapse — credentials live on the
 * central auth service, roles in org membership (resolved by
 * UsersService identically on both paths). This repository
 * selects ONLY the exact column set the Prisma reads select
 * (id, names, username, email, phoneNumber, status,
 * betterAuthUserId, moduleAccess, timestamps) — never
 * emailVerified, never any credential-shaped column, and no
 * central-auth table is touched. betterAuthUserId is the
 * opaque central id the Prisma path already returns to the
 * service (stripped before the API response there).
 *
 * Converted reads: findAll (list + count, one read-only tx),
 * findOne / findByEmail profile legs, getSettings read leg.
 * Converted writes (packet20a, 'users.writes'): ONLY the two
 * UserSettings writes — getSettings create-if-missing (folded
 * with its read leg into one write tx) and updateSettings
 * upsert (UpdateSettingsDto carries only autoVariantSelect;
 * own-scoped principal userId). PINNED Prisma even flag-on:
 * create (central-user saga w/ password), update (identity
 * PII + central password/role/email sync), deactivate /
 * reactivate / bulkUpdateStatus (access revocation, owner
 * protection, handover, membership), remove / bulkDelete
 * (central delete + profile delete) — credentials/PII/
 * exactly-once closures, never split across pools.
 *
 * SQL-first parameterized pure SQL on tx.query; withTenant
 * tx-local GUC + explicit tenant_id = $1. Traps: status enum
 * pinned ::text; moduleAccess text[] passes through; search
 * ILIKE with % _ \ escaped; sort column/direction via fixed
 * whitelist map (never interpolated input), id tiebreaker in
 * the same direction; role membership filter binds id arrays
 * (= ANY) — `in: []` matches nothing naturally; customer
 * notIn mirrors Prisma semantics (NULL betterAuthUserId rows
 * excluded when ids non-empty; notIn:[] = no filter — both
 * proven vs real Prisma in packet16c golden); TIMESTAMP(3)
 * AT TIME ZONE 'UTC'.
 *
 * Failure contract: errors surface; no silent Prisma
 * fallback. Selection lives in UsersService; flag-agnostic.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

/** Prisma-shaped coded error (P2002/P2003/P2025 parity). */
function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

/** pg 23505->P2002, 23503->P2003; anything else rethrows raw. */
function rethrowMapped(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505') {
    throw codedError('P2002', 'Unique constraint failed (UserSettings)', err);
  }
  if (code === '23503') {
    throw codedError(
      'P2003',
      'Foreign key constraint failed (UserSettings)',
      err,
    );
  }
  throw err;
}

/** Prisma @default values, explicit (addresses pattern). */
const SETTINGS_INSERT =
  `INSERT INTO "UserSettings" ` +
  `(tenant_id, id, "userId", theme, font, username, email, bio, urls, ` +
  `"accountName", "accountDob", "accountLanguage", "notificationType", ` +
  `"notificationMobile", "notificationCommunicationEmail", ` +
  `"notificationSocialEmail", "notificationMarketingEmail", ` +
  `"notificationSecurityEmail", "displayItems", "autoVariantSelect", ` +
  `"createdAt", "updatedAt") VALUES ` +
  `($1, $2, $3, 'light', 'inter', NULL, NULL, NULL, NULL, NULL, NULL, ` +
  `NULL, 'all', false, false, false, false, true, NULL, $4, ` +
  `${NOW_UTC}, ${NOW_UTC})`;

export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}

/** Exact Prisma select shape of findAll/findOne/findByEmail. */
export interface UserProfileReadRow {
  id: string;
  firstName: string;
  lastName: string;
  username: string;
  email: string;
  phoneNumber: string;
  status: string;
  betterAuthUserId: string | null;
  moduleAccess: string[];
  createdAt: Date;
  updatedAt: Date;
}

const PROFILE_COLUMNS =
  `id, "firstName", "lastName", username, email, "phoneNumber", ` +
  `status::text AS status, "betterAuthUserId", "moduleAccess", ` +
  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
  `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

type Row = Record<string, unknown>;

export function mapUserProfileRow(row: Row): UserProfileReadRow {
  return {
    id: row.id as string,
    firstName: row.firstName as string,
    lastName: row.lastName as string,
    username: row.username as string,
    email: row.email as string,
    phoneNumber: row.phoneNumber as string,
    status: row.status as string,
    betterAuthUserId: (row.betterAuthUserId as string | null) ?? null,
    moduleAccess: (row.moduleAccess as string[] | null) ?? [],
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

/** Full UserSettings row, Prisma model order. */
export interface UserSettingsRow {
  tenantId: string;
  id: string;
  userId: string;
  theme: string;
  font: string;
  username: string | null;
  email: string | null;
  bio: string | null;
  urls: string | null;
  accountName: string | null;
  accountDob: string | null;
  accountLanguage: string | null;
  notificationType: string;
  notificationMobile: boolean;
  notificationCommunicationEmail: boolean;
  notificationSocialEmail: boolean;
  notificationMarketingEmail: boolean;
  notificationSecurityEmail: boolean;
  displayItems: string | null;
  autoVariantSelect: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const SETTINGS_COLUMNS =
  `tenant_id AS "tenantId", id, "userId", theme, font, username, ` +
  `email, bio, urls, "accountName", "accountDob", "accountLanguage", ` +
  `"notificationType", "notificationMobile", ` +
  `"notificationCommunicationEmail", "notificationSocialEmail", ` +
  `"notificationMarketingEmail", "notificationSecurityEmail", ` +
  `"displayItems", "autoVariantSelect", ` +
  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
  `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

export function mapUserSettingsRow(row: Row): UserSettingsRow {
  const str = (v: unknown): string | null => (v as string | null) ?? null;
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    userId: row.userId as string,
    theme: row.theme as string,
    font: row.font as string,
    username: str(row.username),
    email: str(row.email),
    bio: str(row.bio),
    urls: str(row.urls),
    accountName: str(row.accountName),
    accountDob: str(row.accountDob),
    accountLanguage: str(row.accountLanguage),
    notificationType: row.notificationType as string,
    notificationMobile: row.notificationMobile as boolean,
    notificationCommunicationEmail:
      row.notificationCommunicationEmail as boolean,
    notificationSocialEmail: row.notificationSocialEmail as boolean,
    notificationMarketingEmail: row.notificationMarketingEmail as boolean,
    notificationSecurityEmail: row.notificationSecurityEmail as boolean,
    displayItems: str(row.displayItems),
    autoVariantSelect: row.autoVariantSelect as boolean,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

/** Whitelist: service-validated sort field -> fixed column SQL. */
const SORT_COLUMNS: Record<string, string> = {
  createdAt: '"createdAt"',
  updatedAt: '"updatedAt"',
  firstName: '"firstName"',
  lastName: '"lastName"',
  email: 'email',
  username: 'username',
  status: 'status',
};

export interface UserListFilters {
  search?: string;
  status?: string;
  /** Membership id set; mode in = staff/role, notIn = customer. */
  memberIds?: { mode: 'in' | 'notIn'; ids: string[] };
  sortField: string;
  sortOrder: 'asc' | 'desc';
}

export class UsersDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** findAll leg: page + total in one read-only tx. */
  async findAll(
    tenantId: string,
    filters: UserListFilters,
    page: number,
    perPage: number,
  ): Promise<{ users: UserProfileReadRow[]; total: number }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const bind = (value: unknown): string => {
          params.push(value);
          return `$${params.length}`;
        };
        const where = ['tenant_id = $1'];
        if (filters.search) {
          const needle = bind(`%${escapeLikePattern(filters.search)}%`);
          where.push(
            `("firstName" ILIKE ${needle} ESCAPE '\\' OR ` +
              `"lastName" ILIKE ${needle} ESCAPE '\\' OR ` +
              `username ILIKE ${needle} ESCAPE '\\' OR ` +
              `email ILIKE ${needle} ESCAPE '\\')`,
          );
        }
        if (filters.status) {
          where.push(`status::text = ${bind(filters.status)}`);
        }
        if (filters.memberIds) {
          // Prisma notIn:[] is NO filter (all rows incl. NULL
          // betterAuthUserId — packet16c golden vs real Prisma;
          // reachable: customer filter with zero members).
          // notIn non-empty excludes NULL rows (SQL NOT IN).
          if (
            filters.memberIds.mode === 'in' ||
            filters.memberIds.ids.length > 0
          ) {
            const ids = bind(filters.memberIds.ids);
            where.push(
              filters.memberIds.mode === 'in'
                ? `"betterAuthUserId" = ANY(${ids}::text[])`
                : `("betterAuthUserId" IS NOT NULL AND ` +
                    `NOT ("betterAuthUserId" = ANY(${ids}::text[])))`,
            );
          }
        }
        const whereSql = where.join(' AND ');
        const sortColumn = SORT_COLUMNS[filters.sortField] ?? '"createdAt"';
        const dir = filters.sortOrder === 'asc' ? 'ASC' : 'DESC';
        const countRows = await tx.query(
          `SELECT count(*)::text AS count FROM "User" WHERE ${whereSql}`,
          params,
        );
        const rows = await tx.query(
          `SELECT ${PROFILE_COLUMNS} FROM "User" WHERE ${whereSql} ` +
            `ORDER BY ${sortColumn} ${dir}, id ${dir} ` +
            `LIMIT ${bind(perPage)} OFFSET ${bind((page - 1) * perPage)}`,
          params,
        );
        return {
          users: rows.map(mapUserProfileRow),
          total: Number(countRows[0]?.count ?? 0),
        };
      },
      READ_OPTIONS,
    );
  }

  /** findOne profile leg; null = not found. */
  async findById(
    tenantId: string,
    id: string,
  ): Promise<UserProfileReadRow | null> {
    return this.profileBy(tenantId, 'id', id);
  }

  /** findByEmail profile leg; null = not found. */
  async findByEmail(
    tenantId: string,
    email: string,
  ): Promise<UserProfileReadRow | null> {
    return this.profileBy(tenantId, 'email', email);
  }

  private async profileBy(
    tenantId: string,
    column: 'id' | 'email',
    value: string,
  ): Promise<UserProfileReadRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${PROFILE_COLUMNS} FROM "User" ` +
            `WHERE tenant_id = $1 AND ${column} = $2 LIMIT 1`,
          [tenantId, value],
        );
        return rows.length > 0 ? mapUserProfileRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  /** getSettings read leg; null = no row yet. */
  async settingsByUserId(
    tenantId: string,
    userId: string,
  ): Promise<UserSettingsRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${SETTINGS_COLUMNS} FROM "UserSettings" ` +
            `WHERE tenant_id = $1 AND "userId" = $2 LIMIT 1`,
          [tenantId, userId],
        );
        return rows.length > 0 ? mapUserSettingsRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  // ── Writes (packet20a, 'users.writes') ─────────────────────
  // UserSettings only (see header pin list). tenant_id = $1 +
  // RLS; id app-generated; createdAt=updatedAt=NOW_UTC on
  // insert, updatedAt bumped on upsert-update (@updatedAt).
  // Unknown userId FK -> P2003; create race on the global
  // "userId" unique -> P2002, exactly as Prisma.

  /** getSettings: read + create-if-missing in ONE write tx. */
  async getOrCreateSettings(
    tenantId: string,
    userId: string,
  ): Promise<UserSettingsRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${SETTINGS_COLUMNS} FROM "UserSettings" ` +
            `WHERE tenant_id = $1 AND "userId" = $2 LIMIT 1`,
          [tenantId, userId],
        );
        if (rows.length > 0) return mapUserSettingsRow(rows[0]);
        try {
          const inserted = await tx.query(
            `${SETTINGS_INSERT} RETURNING ${SETTINGS_COLUMNS}`,
            [tenantId, randomUUID(), userId, true],
          );
          return mapUserSettingsRow(inserted[0]);
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * updateSettings upsert. Undefined autoVariantSelect: create
   * leg uses the @default(true), update leg touches only
   * updatedAt (Prisma ignores undefined; never resets to true).
   * Conflict target is the global "userId" unique; the DO
   * UPDATE tenant predicate means a cross-tenant conflict row
   * is never mutated — 0 rows -> synthesised P2025 (Prisma
   * under RLS would surface a raw RLS/unique error here; this
   * path is unreachable for the own-scoped principal userId).
   */
  async upsertSettings(
    tenantId: string,
    userId: string,
    dto: { autoVariantSelect?: boolean },
  ): Promise<UserSettingsRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const setClause =
          dto.autoVariantSelect !== undefined
            ? `"autoVariantSelect" = EXCLUDED."autoVariantSelect", ` +
              `"updatedAt" = ${NOW_UTC}`
            : `"updatedAt" = ${NOW_UTC}`;
        try {
          const rows = await tx.query(
            `${SETTINGS_INSERT} ` +
              `ON CONFLICT ("userId") DO UPDATE SET ${setClause} ` +
              `WHERE "UserSettings".tenant_id = $1 ` +
              `RETURNING ${SETTINGS_COLUMNS}`,
            [tenantId, randomUUID(), userId, dto.autoVariantSelect ?? true],
          );
          if (rows.length === 0) {
            throw codedError(
              'P2025',
              'Record to upsert not found (UserSettings)',
            );
          }
          return mapUserSettingsRow(rows[0]);
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }
}
