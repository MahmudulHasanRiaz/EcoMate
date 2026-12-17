import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';
import type { UserSettingsRow } from '../database/schema/user-settings';

/**
 * Drizzle write path for settings (T2-prep write spike, dual-path).
 * One closure converted: the updateDisplay userSettings.upsert — the
 * smallest of the five settings upserts (single column). The other
 * four upserts and every read stay on Prisma until their own closures
 * convert; a logical operation never splits writes across the two
 * pools (PLAN-v3 §3.6).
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
}
