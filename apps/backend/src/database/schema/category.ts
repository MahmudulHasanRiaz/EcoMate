import { sql } from 'drizzle-orm';
import {
  boolean,
  foreignKey,
  index,
  integer,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { sizeChart } from './gate-a-tables-p-s';

/**
 * Drizzle schema for the existing "Category" table — a faithful
 * description of the live table, NOT a new DDL owner. Prisma still owns
 * DDL for this table until its per-DB cutover (PLAN-v3 single-DDL-owner
 * rule); nothing here generates or applies a migration.
 *
 * Source of truth checked 2026-12-17:
 * - prisma/schema.prisma model Category (no @@map; only tenantId has
 *   @map("tenant_id"), every other column keeps its camelCase name).
 *   Scalar order there is tenantId, id, name, slug, parentId, image,
 *   sortOrder, showInMenu, menuSortOrder, isActive, createdAt,
 *   updatedAt, sizeChartId (sizeChartId is declared after the relation
 *   fields) — the column order below matches it, so a mapped row's key
 *   order matches a Prisma row exactly.
 * - prisma/migrations/0001_saas_baseline/migration.sql CREATE TABLE
 *   "Category": tenant_id UUID NOT NULL DEFAULT
 *   (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
 *   id/name/slug TEXT NOT NULL, parentId/image/sizeChartId TEXT,
 *   "sortOrder"/"menuSortOrder" INTEGER NOT NULL DEFAULT 0,
 *   "showInMenu"/"isActive" BOOLEAN NOT NULL DEFAULT true,
 *   "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 *   "updatedAt" TIMESTAMP(3) NOT NULL (no DB default — Prisma
 *   @updatedAt is client-side), PK on id, indexes
 *   Category_tenant_id_idx, Category_tenant_id_slug_key, FKs
 *   Category_parentId_fkey (self, ON DELETE SET NULL) and
 *   Category_sizeChartId_fkey (-> "SizeChart", ON DELETE SET NULL).
 * - prisma/migrations/0002_rls_and_tenant_guards/migration.sql:
 *   ENABLE + FORCE ROW LEVEL SECURITY, policy tenant_isolation
 *   USING/WITH CHECK tenant_id = (NULLIF(current_setting(
 *   'app.tenant_id', true), ''))::uuid, plus the tenant_id_guard
 *   trigger. drizzle-kit can generate ENABLE + policy from
 *   .enableRLS()/pgPolicy() but never FORCE (skill, measured
 *   0.45.3/kit 0.31.11) — FORCE and the trigger stay SQL-owned there.
 *
 * The sizeChartId FK target ("SizeChart") has no Drizzle schema yet, so
 * that FK is documented here but not declared below; it joins this file
 * when the SizeChart schema lands. The _count.productCategories read
 * counts "ProductCategory" rows in pure SQL (see
 * categories/categories-drizzle.repository.ts); that table's schema
 * lands with its own closure, not here.
 *
 * id has no DB default: Prisma @default(uuid()) generates client-side.
 * createdAt/updatedAt are TIMESTAMP(3) without time zone; Prisma reads
 * the wall time as UTC, so timestamp mode 'date' (the default) matches
 * the Prisma row shape (JS Date). The read repository additionally
 * casts AT TIME ZONE 'UTC' in pure SQL so the instant never depends on
 * the process time zone.
 */
export const category = pgTable(
  'Category',
  {
    tenantId: uuid('tenant_id')
      .notNull()
      .default(
        sql`(NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`,
      ),
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    parentId: text('parentId'),
    image: text('image'),
    sortOrder: integer('sortOrder').notNull().default(0),
    showInMenu: boolean('showInMenu').notNull().default(true),
    menuSortOrder: integer('menuSortOrder').notNull().default(0),
    isActive: boolean('isActive').notNull().default(true),
    createdAt: timestamp('createdAt', { precision: 3 })
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: timestamp('updatedAt', { precision: 3 }).notNull(),
    sizeChartId: text('sizeChartId'),
  },
  (table) => [
    index('Category_tenant_id_idx').on(table.tenantId),
    index('Category_tenant_id_parentId_sortOrder_idx').on(
      table.tenantId,
      table.parentId,
      table.sortOrder,
    ),
    uniqueIndex('Category_tenant_id_slug_key').on(
      table.tenantId,
      table.slug,
    ),
    foreignKey({
      columns: [table.parentId],
      foreignColumns: [table.id],
      name: 'Category_parentId_fkey',
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    foreignKey({
      columns: [table.sizeChartId],
      foreignColumns: [sizeChart.id],
      name: 'Category_sizeChartId_fkey',
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    pgPolicy('tenant_isolation', {
      using: sql`tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid`,
      withCheck: sql`tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid`,
    }),
  ],
).enableRLS();

/**
 * Row shape returned to callers. Identical to the Prisma Category row:
 * { tenantId, id, name, slug, parentId, image, sortOrder, showInMenu,
 * menuSortOrder, isActive, createdAt: Date, updatedAt: Date,
 * sizeChartId }.
 */
export type CategoryRow = typeof category.$inferSelect;
