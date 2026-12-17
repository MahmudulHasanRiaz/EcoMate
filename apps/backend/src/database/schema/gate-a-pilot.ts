import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgPolicy,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * Gate A pilot schema (Packet 38 batch H) — 12 additional backend
 * tables described faithfully so drift Gate A coverage can be measured
 * beyond the original 13/242 tables. This is a typed description of
 * existing tables, NOT a new DDL owner: Prisma still owns DDL until
 * each DB's cutover (single-DDL-owner rule), nothing here generates or
 * applies a migration, and no repository imports these tables yet —
 * adoption (drizzle.config + journal + drizzle-kit + baseline proof)
 * remains its own Boss-approved per-DB packet. Coverage is measured by
 * `node scripts/drizzle-drift-gate-ab.mjs adoption-report` (table name
 * + column name/builder/nullability/array); defaults, FKs, indexes,
 * FORCE RLS and triggers are NOT proven by that report — they are the
 * Gate B catalog-diff adoption step. FORCE and tenant_id_guard stay
 * SQL-owned (drizzle-kit cannot generate FORCE); pgPolicy/enableRLS
 * below mirror the live tenant_isolation policy only.
 *
 * Pilot selection: small tables spanning the shapes adoption must
 * handle — composite PKs (BlockSettings, SystemSetting), tenant PK
 * with no default (TenantEntitlementCache), text[] list columns
 * (nullable in PostgreSQL despite Prisma String[]), Json/Json?,
 * Decimal(10,2), BigInt, @db.Date, a GIN index, a global non-tenant
 * table (SourcePlatform, no RLS), duplicate indexes already dropped
 * in history (UsageCounter, StorageDailyGauge — only the unique key
 * is declared), and MediaFolder.updatedAt carrying a DB
 * CURRENT_TIMESTAMP default (@default(now()), not @updatedAt).
 *
 * Source of truth checked 2026-12-18 against prisma/schema.prisma and
 * migration history: 0001_saas_baseline (Tag, AccessPreset,
 * BlockSettings, SystemSetting, ShippingOption, NotificationSetting,
 * SourcePlatform, UsageCounter, TenantEntitlementCache),
 * 0002_rls_and_tenant_guards (ENABLE+FORCE+policy for the tenant
 * tables above), 20261201054015_storage_daily_gauge +
 * 20261207140000_gauge_counter_created_at (createdAt appended last —
 * declared last below to match physical column order),
 * 20261206173000_unified_inbox_foundation (InboxTag + RLS loop),
 * 20261207150000_media_folders (MediaFolder),
 * 20261209110000_drop_exact_duplicate_indexes (UsageCounter /
 * StorageDailyGauge duplicate _idx dropped),
 * 20261210010000_tenant_scoped_identity_uniques (BlockSettings PK
 * became (tenant_id, id), its tenant index dropped).
 * Inbound FKs (ProductTag->Tag, Employee->AccessPreset,
 * InboxConversationTag->InboxTag, Order->SourcePlatform) are
 * documented here, not declared: their tables are not converted yet.
 * id columns have no DB default: Prisma @default(uuid()) is
 * client-side. TIMESTAMP(3) columns are without time zone, wall time
 * read as UTC (timestamp mode 'date' default).
 */

const tenantIdColumn = () =>
  uuid('tenant_id')
    .notNull()
    .default(
      sql`(NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`,
    );

const tenantIsolationPolicy = () =>
  pgPolicy('tenant_isolation', {
    using: sql`tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid`,
    withCheck: sql`tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid`,
  });

export const tag = pgTable(
  'Tag',
  {
    tenantId: tenantIdColumn(),
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    productCount: integer('productCount').notNull().default(0),
    createdAt: timestamp('createdAt', { precision: 3 })
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: timestamp('updatedAt', { precision: 3 }).notNull(),
  },
  (table) => [
    index('Tag_tenant_id_idx').on(table.tenantId),
    uniqueIndex('Tag_tenant_id_name_key').on(table.tenantId, table.name),
    uniqueIndex('Tag_tenant_id_slug_key').on(table.tenantId, table.slug),
    tenantIsolationPolicy(),
  ],
).enableRLS();

export const accessPreset = pgTable(
  'AccessPreset',
  {
    tenantId: tenantIdColumn(),
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    description: text('description'),
    // TEXT[] in DDL: nullable, no default (Prisma String[] list).
    permissions: text('permissions').array(),
    isSystem: boolean('isSystem').notNull().default(false),
    createdAt: timestamp('createdAt', { precision: 3 })
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: timestamp('updatedAt', { precision: 3 }).notNull(),
  },
  (table) => [
    index('AccessPreset_tenant_id_idx').on(table.tenantId),
    uniqueIndex('AccessPreset_tenant_id_name_key').on(
      table.tenantId,
      table.name,
    ),
    tenantIsolationPolicy(),
  ],
).enableRLS();

export const blockSettings = pgTable(
  'BlockSettings',
  {
    tenantId: tenantIdColumn(),
    id: text('id').notNull().default('singleton'),
    data: jsonb('data').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.id] }),
    tenantIsolationPolicy(),
  ],
).enableRLS();

export const systemSetting = pgTable(
  'SystemSetting',
  {
    tenantId: tenantIdColumn(),
    key: text('key').notNull(),
    value: text('value').notNull(),
    updatedAt: timestamp('updatedAt', { precision: 3 }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.key] }),
    tenantIsolationPolicy(),
  ],
).enableRLS();

export const mediaFolder = pgTable(
  'MediaFolder',
  {
    tenantId: tenantIdColumn(),
    id: text('id').primaryKey(),
    path: text('path').notNull(),
    createdAt: timestamp('createdAt', { precision: 3 })
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    // @default(now()) in Prisma: DB CURRENT_TIMESTAMP default, unlike
    // @updatedAt columns which have no DB default.
    updatedAt: timestamp('updatedAt', { precision: 3 })
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [
    uniqueIndex('MediaFolder_tenant_id_path_key').on(
      table.tenantId,
      table.path,
    ),
    index('MediaFolder_tenant_id_idx').on(table.tenantId),
    tenantIsolationPolicy(),
  ],
).enableRLS();

export const shippingOption = pgTable(
  'ShippingOption',
  {
    tenantId: tenantIdColumn(),
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    // DECIMAL(10,2); numeric() default string mode — money never floats.
    amount: numeric('amount', { precision: 10, scale: 2 }).notNull(),
    isActive: boolean('isActive').notNull().default(true),
    sortOrder: integer('sortOrder').notNull().default(0),
    createdAt: timestamp('createdAt', { precision: 3 })
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: timestamp('updatedAt', { precision: 3 }).notNull(),
  },
  (table) => [
    index('ShippingOption_tenant_id_idx').on(table.tenantId),
    tenantIsolationPolicy(),
  ],
).enableRLS();

export const notificationSetting = pgTable(
  'NotificationSetting',
  {
    tenantId: tenantIdColumn(),
    id: text('id').primaryKey(),
    channel: text('channel').notNull(),
    type: text('type').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    config: jsonb('config').default(sql`'{}'::jsonb`),
    createdAt: timestamp('createdAt', { precision: 3 })
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: timestamp('updatedAt', { precision: 3 }).notNull(),
  },
  (table) => [
    index('NotificationSetting_tenant_id_idx').on(table.tenantId),
    uniqueIndex('NotificationSetting_tenant_id_channel_type_key').on(
      table.tenantId,
      table.channel,
      table.type,
    ),
    tenantIsolationPolicy(),
  ],
).enableRLS();

export const inboxTag = pgTable(
  'InboxTag',
  {
    tenantId: tenantIdColumn(),
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    color: text('color').notNull().default('#6B7280'),
    createdAt: timestamp('createdAt', { precision: 3 })
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: timestamp('updatedAt', { precision: 3 }).notNull(),
  },
  (table) => [
    uniqueIndex('InboxTag_tenant_id_name_key').on(table.tenantId, table.name),
    index('InboxTag_tenant_id_idx').on(table.tenantId),
    tenantIsolationPolicy(),
  ],
).enableRLS();

/** Global reference table: no tenant_id, no RLS in migration history. */
export const sourcePlatform = pgTable(
  'SourcePlatform',
  {
    slug: text('slug').primaryKey(),
    displayName: text('displayName').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    capabilities: text('capabilities').array(),
    sortOrder: integer('sortOrder').notNull().default(0),
    createdAt: timestamp('createdAt', { precision: 3 })
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: timestamp('updatedAt', { precision: 3 }).notNull(),
  },
  (table) => [
    index('SourcePlatform_capabilities_idx').using('gin', table.capabilities),
    index('SourcePlatform_enabled_sortOrder_idx').on(
      table.enabled,
      table.sortOrder,
    ),
  ],
);

export const usageCounter = pgTable(
  'UsageCounter',
  {
    id: text('id').primaryKey(),
    tenantId: tenantIdColumn(),
    metric: text('metric').notNull(),
    periodStart: timestamp('periodStart', { precision: 3 }).notNull(),
    value: bigint('value', { mode: 'bigint' }).notNull().default(sql`0`),
    updatedAt: timestamp('updatedAt', { precision: 3 }).notNull(),
  },
  (table) => [
    // The duplicate non-unique _idx was dropped in
    // 20261209110000_drop_exact_duplicate_indexes; only the key remains.
    uniqueIndex('UsageCounter_tenant_id_metric_periodStart_key').on(
      table.tenantId,
      table.metric,
      table.periodStart,
    ),
    tenantIsolationPolicy(),
  ],
).enableRLS();

export const storageDailyGauge = pgTable(
  'StorageDailyGauge',
  {
    tenantId: tenantIdColumn(),
    id: text('id').primaryKey(),
    date: date('date', { mode: 'date' }).notNull(),
    bytes: bigint('bytes', { mode: 'bigint' }).notNull().default(sql`0`),
    updatedAt: timestamp('updatedAt', { precision: 3 }).notNull(),
    // Appended by 20261207140000_gauge_counter_created_at, so it is
    // physically last although Prisma lists it before updatedAt.
    createdAt: timestamp('createdAt', { precision: 3 })
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [
    uniqueIndex('StorageDailyGauge_tenant_id_date_key').on(
      table.tenantId,
      table.date,
    ),
    tenantIsolationPolicy(),
  ],
).enableRLS();

export const tenantEntitlementCache = pgTable(
  'TenantEntitlementCache',
  {
    // PK and tenant key in one; NO tenant_id default in DDL — the
    // writer must supply it explicitly.
    tenantId: uuid('tenant_id').primaryKey(),
    snapshot: jsonb('snapshot').notNull(),
    validUntil: timestamp('validUntil', { precision: 3 }),
    updatedAt: timestamp('updatedAt', { precision: 3 }).notNull(),
  },
  () => [tenantIsolationPolicy()],
).enableRLS();

export type TagRow = typeof tag.$inferSelect;
export type AccessPresetRow = typeof accessPreset.$inferSelect;
export type BlockSettingsRow = typeof blockSettings.$inferSelect;
export type SystemSettingRow = typeof systemSetting.$inferSelect;
export type MediaFolderRow = typeof mediaFolder.$inferSelect;
export type ShippingOptionRow = typeof shippingOption.$inferSelect;
export type NotificationSettingRow = typeof notificationSetting.$inferSelect;
export type InboxTagRow = typeof inboxTag.$inferSelect;
export type SourcePlatformRow = typeof sourcePlatform.$inferSelect;
export type UsageCounterRow = typeof usageCounter.$inferSelect;
export type StorageDailyGaugeRow = typeof storageDailyGauge.$inferSelect;
export type TenantEntitlementCacheRow =
  typeof tenantEntitlementCache.$inferSelect;
