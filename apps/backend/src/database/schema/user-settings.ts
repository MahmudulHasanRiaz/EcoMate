import { sql } from 'drizzle-orm';
import {
  boolean,
  foreignKey,
  index,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { userProfile } from './gate-a-tables-t-z';

/**
 * Drizzle schema for the existing "UserSettings" table — a faithful
 * description of the live table, NOT a new DDL owner. Prisma still owns
 * DDL for this table until its per-DB cutover (PLAN-v3 single-DDL-owner
 * rule); nothing here generates or applies a migration.
 *
 * Source of truth checked 2026-12-17:
 * - prisma/schema.prisma model UserSettings (no @@map; only tenantId has
 *   @map("tenant_id") @db.Uuid, every other column keeps its camelCase
 *   name). Relation: user UserProfile (@@map("User")) on userId,
 *   onDelete Cascade.
 * - prisma/migrations/0001_saas_baseline/migration.sql CREATE TABLE
 *   "UserSettings": tenant_id UUID NOT NULL DEFAULT
 *   (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
 *   id/userId TEXT NOT NULL, theme TEXT NOT NULL DEFAULT 'light',
 *   font TEXT NOT NULL DEFAULT 'inter', username/email/bio/urls/
 *   accountName/accountDob/accountLanguage TEXT (nullable),
 *   notificationType TEXT NOT NULL DEFAULT 'all',
 *   notificationMobile/notificationCommunicationEmail/
 *   notificationSocialEmail/notificationMarketingEmail BOOLEAN NOT NULL
 *   DEFAULT false, notificationSecurityEmail BOOLEAN NOT NULL DEFAULT
 *   true, displayItems TEXT (nullable), autoVariantSelect BOOLEAN NOT
 *   NULL DEFAULT true, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT
 *   CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL (no DB
 *   default — Prisma @updatedAt is client-side), PK on id, unique index
 *   UserSettings_userId_key on ("userId") alone — NOT tenant-scoped —
 *   index UserSettings_tenant_id_idx, FK UserSettings_userId_fkey
 *   ("userId") REFERENCES "User"("id") ON DELETE/UPDATE CASCADE.
 *   Declared below since Packet 39D generated the target table schema.
 * - prisma/migrations/0002_rls_and_tenant_guards/migration.sql:
 *   ENABLE + FORCE ROW LEVEL SECURITY, policy tenant_isolation
 *   USING/WITH CHECK tenant_id = (NULLIF(current_setting(
 *   'app.tenant_id', true), ''))::uuid, plus the tenant_id_guard
 *   trigger. drizzle-kit can generate ENABLE + policy from
 *   .enableRLS()/pgPolicy() but never FORCE (skill, measured
 *   0.45.3/kit 0.31.11) — FORCE and the trigger stay SQL-owned there.
 * - Later migrations touching this table
 *   (20261201052931_swu_daily_counter, 20261201054015_storage_daily_gauge,
 *   20261207160000_identity_table_collapse) only re-assert the tenant_id
 *   default; no column/index/FK change.
 *
 * id has no DB default: Prisma @default(uuid()) generates client-side,
 * so the write repository generates the UUID in app code too.
 * createdAt/updatedAt are TIMESTAMP(3) without time zone; Prisma reads
 * the wall time as UTC, so timestamp mode 'date' (the default) matches
 * the Prisma row shape (JS Date). The write repository additionally
 * casts AT TIME ZONE 'UTC' in pure SQL so the instant never depends on
 * the process time zone.
 */
export const userSettings = pgTable(
  'UserSettings',
  {
    tenantId: uuid('tenant_id')
      .notNull()
      .default(
        sql`(NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`,
      ),
    id: text('id').primaryKey(),
    userId: text('userId').notNull(),
    theme: text('theme').notNull().default('light'),
    font: text('font').notNull().default('inter'),
    username: text('username'),
    email: text('email'),
    bio: text('bio'),
    urls: text('urls'),
    accountName: text('accountName'),
    accountDob: text('accountDob'),
    accountLanguage: text('accountLanguage'),
    notificationType: text('notificationType').notNull().default('all'),
    notificationMobile: boolean('notificationMobile').notNull().default(false),
    notificationCommunicationEmail: boolean('notificationCommunicationEmail')
      .notNull()
      .default(false),
    notificationSocialEmail: boolean('notificationSocialEmail')
      .notNull()
      .default(false),
    notificationMarketingEmail: boolean('notificationMarketingEmail')
      .notNull()
      .default(false),
    notificationSecurityEmail: boolean('notificationSecurityEmail')
      .notNull()
      .default(true),
    displayItems: text('displayItems'),
    autoVariantSelect: boolean('autoVariantSelect').notNull().default(true),
    createdAt: timestamp('createdAt', { precision: 3 })
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: timestamp('updatedAt', { precision: 3 }).notNull(),
  },
  (table) => [
    uniqueIndex('UserSettings_userId_key').on(table.userId),
    index('UserSettings_tenant_id_idx').on(table.tenantId),
    foreignKey({
      name: 'UserSettings_userId_fkey',
      columns: [table.userId],
      foreignColumns: [userProfile.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    pgPolicy('tenant_isolation', {
      using: sql`tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid`,
      withCheck: sql`tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid`,
    }),
  ],
).enableRLS();

/**
 * Row shape returned to callers. Identical to the Prisma UserSettings
 * row, in Prisma model field order.
 */
export type UserSettingsRow = typeof userSettings.$inferSelect;
