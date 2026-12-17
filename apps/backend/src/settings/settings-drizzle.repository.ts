import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';
import type { UserSettingsRow } from '../database/schema/user-settings';

/**
 * Drizzle write path for settings (T2-prep write spike, dual-path).
 * Closures converted under 'settings.writes': the updateDisplay
 * userSettings.upsert (single column) and, packet21-D, the other
 * four preference upserts (updateProfile / updateAccount /
 * updateAppearance / updateNotifications — plain string/boolean
 * preference columns, no money/stock/secret/exactly-once surface;
 * upsertPreferences below). Packet27-A adds getSettings whole
 * under new closure 'settings.reads' (findFirst + create-if-
 * missing + UserProfile fallback read, ONE read-write tx — the
 * create leg never splits from its reads).
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle query
 * builder: Boss's SQL-first principle (DECISIONS.md, PLAN-v3 §1.5) —
 * $1-placeholder SQL is the shared truth a future Rust/SQLx service
 * reuses verbatim, and the upsert needs an explicit, reviewed conflict
 * target (skill: onConflictDoUpdate target discipline). The pgTable in
 * database/schema/user-settings.ts remains the typed schema
 * description; UserSettingsRow is its $inferSelect, so this file cannot
 * drift from it without a type error. Upsert shape follows the T1
 * synthetic proof (T1-SPIKES.md §3: ON CONFLICT ... DO UPDATE insert +
 * update paths proven on embedded PostgreSQL 17.4).
 *
 * Semantics matched to the Prisma upsert it replaces:
 * - Conflict target is ("userId") — the live unique index
 *   UserSettings_userId_key is on userId alone, NOT tenant-scoped.
 *   Defence in depth: the DO UPDATE carries an explicit
 *   WHERE tenant_id = $1 (plus FORCE RLS + tenant_isolation policy via
 *   withTenant's tx-local GUC), so a conflicting row owned by another
 *   tenant is never updated; RETURNING then yields 0 rows and this
 *   repository throws instead of silently succeeding.
 * - id is generated in app code (Prisma @default(uuid()) is
 *   client-side; the column has no DB default).
 * - createdAt/updatedAt: TIMESTAMP(3) without time zone, wall time as
 *   UTC. Both are set explicitly to (now() AT TIME ZONE 'UTC') —
 *   now() is the transaction timestamp, constant within the tx, so
 *   insert createdAt = updatedAt exactly. updatedAt must be explicit
 *   on BOTH paths: Prisma @updatedAt is client-side and the
 *   updatedAt trigger (DEC-5/6/7) is not installed yet; omitting it
 *   would leave updatedAt stale on conflict-update and violate NOT
 *   NULL on insert.
 * - displayItems undefined (DTO field omitted): Prisma strips
 *   undefined — insert leaves the column NULL, update leaves the
 *   stored value untouched (but still bumps @updatedAt). The CASE on
 *   $5 reproduces that; a bare EXCLUDED assignment would wipe the
 *   stored value to NULL.
 * - Every other column takes its DB default on insert, exactly as the
 *   Prisma create { userId, displayItems } did.
 *
 * Failure contract: errors surface to the caller. There is no silent
 * fallback to Prisma on a Drizzle error — flipping the
 * 'settings.writes' closure flag off is the rollback. Selection lives
 * in SettingsService via ClosureFlagsService; this repository is
 * flag-agnostic. The tenantId argument must come from
 * requireTenantId() (validated request context), never request input.
 */

/**
 * Column list in Prisma model order, aliased to Prisma field names so
 * the mapped object (and its JSON key order) matches a Prisma row
 * exactly. Only tenant_id needs an alias; the rest are already the
 * quoted camelCase column names from the baseline migration.
 * TIMESTAMP(3) columns are cast AT TIME ZONE 'UTC' so pg returns the
 * instant Prisma would (wall time as UTC) on any host TZ.
 */
const USER_SETTINGS_COLUMNS = [
  'tenant_id AS "tenantId"',
  'id',
  '"userId"',
  'theme',
  'font',
  'username',
  'email',
  'bio',
  'urls',
  '"accountName"',
  '"accountDob"',
  '"accountLanguage"',
  '"notificationType"',
  '"notificationMobile"',
  '"notificationCommunicationEmail"',
  '"notificationSocialEmail"',
  '"notificationMarketingEmail"',
  '"notificationSecurityEmail"',
  '"displayItems"',
  '"autoVariantSelect"',
  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

function toDate(value: unknown): Date {
  // pg returns a Date for timestamptz; a string can only arrive from a
  // fake or a future driver change — normalise so callers always get
  // the Date objects Prisma returns, never strings.
  return value instanceof Date ? value : new Date(value as string);
}

/** Map one raw tx.query row to the exact Prisma UserSettings row shape. */
export function mapUserSettingsRow(
  row: Record<string, unknown>,
): UserSettingsRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    userId: row.userId as string,
    theme: row.theme as string,
    font: row.font as string,
    username: row.username as string | null,
    email: row.email as string | null,
    bio: row.bio as string | null,
    urls: row.urls as string | null,
    accountName: row.accountName as string | null,
    accountDob: row.accountDob as string | null,
    accountLanguage: row.accountLanguage as string | null,
    notificationType: row.notificationType as string,
    notificationMobile: row.notificationMobile as boolean,
    notificationCommunicationEmail:
      row.notificationCommunicationEmail as boolean,
    notificationSocialEmail: row.notificationSocialEmail as boolean,
    notificationMarketingEmail: row.notificationMarketingEmail as boolean,
    notificationSecurityEmail: row.notificationSecurityEmail as boolean,
    displayItems: row.displayItems as string | null,
    autoVariantSelect: row.autoVariantSelect as boolean,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

/** Packet21-D preference columns (field name = column name). */
const PREFERENCE_COLUMNS: Record<string, string> = {
  username: 'username',
  email: 'email',
  bio: 'bio',
  urls: 'urls',
  accountName: 'accountName',
  accountDob: 'accountDob',
  accountLanguage: 'accountLanguage',
  theme: 'theme',
  font: 'font',
  notificationType: 'notificationType',
  notificationMobile: 'notificationMobile',
  notificationCommunicationEmail: 'notificationCommunicationEmail',
  notificationSocialEmail: 'notificationSocialEmail',
  notificationMarketingEmail: 'notificationMarketingEmail',
  notificationSecurityEmail: 'notificationSecurityEmail',
};

export class SettingsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Upsert displayItems for one user in one read-write tenant
   * transaction. Mirrors prisma.userSettings.upsert({ where: { userId },
   * create: { userId, displayItems }, update: { displayItems } }),
   * including undefined-stripping (see file doc). Returns the full
   * upserted row (RETURNING), the same shape Prisma's upsert returns;
   * the service discards it and re-reads via getSettings, exactly as
   * on the Prisma path.
   */
  async upsertDisplay(
    tenantId: string,
    userId: string,
    displayItems: string | undefined,
  ): Promise<UserSettingsRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `INSERT INTO "UserSettings" ` +
            `(tenant_id, id, "userId", "displayItems", "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, $4, ` +
            `(now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')) ` +
            `ON CONFLICT ("userId") DO UPDATE SET ` +
            `"displayItems" = CASE WHEN $5 ` +
            `THEN EXCLUDED."displayItems" ` +
            `ELSE "UserSettings"."displayItems" END, ` +
            `"updatedAt" = (now() AT TIME ZONE 'UTC') ` +
            `WHERE "UserSettings".tenant_id = $1 ` +
            `RETURNING ${USER_SETTINGS_COLUMNS}`,
          [
            tenantId,
            randomUUID(),
            userId,
            displayItems ?? null,
            displayItems !== undefined,
          ],
        );
        if (rows.length === 0) {
          // The ("userId") conflict row exists but belongs to another
          // tenant (the explicit tenant predicate skipped the update).
          // Never report success for a write that did not happen.
          throw new Error(
            'settings.writes upsertDisplay: conflicting UserSettings ' +
              'row is not in the current tenant; refusing to update ' +
              'across tenants',
          );
        }
        return mapUserSettingsRow(rows[0]);
      },
      { accessMode: 'read-write', operationClass: 'write' },
    );
  }

  /**
   * Packet21-D: upsert the preference columns of one user in one
   * read-write tenant transaction. Mirrors the four Prisma upserts
   * prisma.userSettings.upsert({ where: { userId },
   * create: { userId, ...data }, update: data }) where `data` holds
   * ONLY the DTO fields that were !== undefined (the service strips
   * undefined exactly as before, both paths). Column identifiers
   * come from the fixed whitelist below — never from input keys —
   * and every value binds as a parameter ($1 is the tenant id).
   * Provided columns are inserted / conflict-updated; omitted
   * columns take DB defaults on insert and stay untouched on
   * conflict, while "updatedAt" always bumps (@updatedAt parity,
   * incl. the empty-data upsert). Conflict target ("userId") is not
   * tenant-scoped, so DO UPDATE carries WHERE us.tenant_id = $1: a
   * cross-tenant conflicting row is never updated, RETURNING yields
   * 0 rows, and this throws instead of silently succeeding (same
   * contract as upsertDisplay). Unknown keys fail closed before
   * any query. Returns the full upserted row; the service discards
   * it and re-reads via getSettings, exactly as on Prisma.
   */
  async upsertPreferences(
    tenantId: string,
    userId: string,
    data: Record<string, string | boolean>,
  ): Promise<UserSettingsRow> {
    const columns = Object.keys(data).map((key) => {
      const column = PREFERENCE_COLUMNS[key];
      if (!column) {
        throw new Error(
          `settings.writes upsertPreferences: refusing unknown ` +
            `UserSettings column "${key}"`,
        );
      }
      return column;
    });
    const values = Object.values(data);
    const insertColumns = [
      'tenant_id',
      'id',
      '"userId"',
      ...columns.map((c) => `"${c}"`),
      '"createdAt"',
      '"updatedAt"',
    ].join(', ');
    const placeholders = [
      '$1',
      '$2',
      '$3',
      ...values.map((_, i) => `$${i + 4}`),
      `(now() AT TIME ZONE 'UTC')`,
      `(now() AT TIME ZONE 'UTC')`,
    ].join(', ');
    const updates = [
      ...columns.map((c) => `"${c}" = EXCLUDED."${c}"`),
      `"updatedAt" = (now() AT TIME ZONE 'UTC')`,
    ].join(', ');
    const returning = USER_SETTINGS_COLUMNS.split(', ')
      .map((c) => (c.startsWith('(') ? c.replace('("', '(us."') : `us.${c}`))
      .join(', ');
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        let rows: Record<string, unknown>[];
        try {
          rows = await tx.query(
            `INSERT INTO "UserSettings" AS us (${insertColumns}) ` +
              `VALUES (${placeholders}) ` +
              `ON CONFLICT ("userId") DO UPDATE SET ${updates} ` +
              `WHERE us.tenant_id = $1 ` +
              `RETURNING ${returning}`,
            [tenantId, randomUUID(), userId, ...values],
          );
        } catch (error) {
          // Cross-tenant ("userId") conflict: the DO UPDATE
          // tenant guard + FORCE RLS USING expression reject
          // the conflicting row with 42501 instead of yielding
          // 0 RETURNING rows (embedded-PG golden, packet21-D).
          // Surface the same coded refusal as the 0-row case;
          // the tx rolls back, nothing is written.
          if ((error as { code?: string })?.code === '42501') {
            throw new Error(
              'settings.writes upsertPreferences: conflicting ' +
                'UserSettings row is not in the current tenant; ' +
                'refusing to update across tenants',
            );
          }
          throw error;
        }
        if (rows.length === 0) {
          throw new Error(
            'settings.writes upsertPreferences: conflicting ' +
              'UserSettings row is not in the current tenant; ' +
              'refusing to update across tenants',
          );
        }
        return mapUserSettingsRow(rows[0]);
      },
      { accessMode: 'read-write', operationClass: 'write' },
    );
  }

  /**
   * Packet27-A ('settings.reads'): getSettings legs in ONE
   * read-write tx — UserSettings findFirst by userId, create-if-
   * missing (DB defaults, app-generated id), UserProfile
   * username/email fallback read. Create race: Prisma's
   * find-then-create races to P2002 on the ("userId") unique;
   * here INSERT ... ON CONFLICT ("userId") DO NOTHING then
   * re-select tenant-predicated, so a same-tenant race returns
   * the winner's row (hardening, pinned) and a cross-tenant
   * conflicting row yields no visible row -> coded P2002, the
   * Prisma error shape. FK to UserProfile: missing profile ->
   * 23503 mapped to coded P2003 (Prisma create parity).
   */
  async getSettingsLegs(
    tenantId: string,
    userId: string,
  ): Promise<{
    settings: UserSettingsRow;
    account: { username: string; email: string } | null;
  }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        let rows = await tx.query(
          `SELECT ${USER_SETTINGS_COLUMNS} FROM "UserSettings" ` +
            `WHERE tenant_id = $1 AND "userId" = $2 LIMIT 1`,
          [tenantId, userId],
        );
        if (rows.length === 0) {
          try {
            rows = await tx.query(
              `INSERT INTO "UserSettings" AS us ` +
                `(tenant_id, id, "userId", "createdAt", "updatedAt") ` +
                `VALUES ($1, $2, $3, (now() AT TIME ZONE 'UTC'), ` +
                `(now() AT TIME ZONE 'UTC')) ` +
                `ON CONFLICT ("userId") DO NOTHING ` +
                `RETURNING ${USER_SETTINGS_COLUMNS.split(', ')
                  .map((c) =>
                    c.startsWith('(') ? c.replace('("', '(us."') : `us.${c}`,
                  )
                  .join(', ')}`,
              [tenantId, randomUUID(), userId],
            );
          } catch (err) {
            const code = (err as { code?: string })?.code;
            if (code === '23503') {
              const e = new Error(
                'Foreign key constraint failed (UserSettings)',
              ) as Error & { code: string };
              e.code = 'P2003';
              throw e;
            }
            if (code === '42501') {
              const e = new Error(
                'Unique constraint failed (UserSettings.userId)',
              ) as Error & { code: string };
              e.code = 'P2002';
              throw e;
            }
            throw err;
          }
          if (rows.length === 0) {
            rows = await tx.query(
              `SELECT ${USER_SETTINGS_COLUMNS} FROM "UserSettings" ` +
                `WHERE tenant_id = $1 AND "userId" = $2 LIMIT 1`,
              [tenantId, userId],
            );
          }
          if (rows.length === 0) {
            const e = new Error(
              'Unique constraint failed (UserSettings.userId)',
            ) as Error & { code: string };
            e.code = 'P2002';
            throw e;
          }
        }
        const accountRows = await tx.query<{
          username: string;
          email: string;
        }>(
          `SELECT up.username AS username, up.email AS email ` +
            `FROM "User" AS up ` +
            `WHERE up.tenant_id = $1 AND up.id = $2 LIMIT 1`,
          [tenantId, userId],
        );
        return {
          settings: mapUserSettingsRow(rows[0]),
          account: accountRows[0] ?? null,
        };
      },
      { accessMode: 'read-write', operationClass: 'write' },
    );
  }
}
