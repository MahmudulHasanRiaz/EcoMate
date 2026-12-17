import { sql } from 'drizzle-orm';
import {
  boolean,
  foreignKey,
  index,
  pgEnum,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { rack, shelf } from './gate-a-tables-p-s';
import { zone } from './gate-a-tables-t-z';

/**
 * Drizzle schema for the existing "Warehouse" and "BinLocation"
 * tables — a faithful description of the live tables, NOT a new DDL
 * owner. Prisma still owns DDL for these tables until their per-DB
 * cutover (PLAN-v3 single-DDL-owner rule); nothing here generates or
 * applies a migration. BinLocation lives in this file because the
 * warehouses read closure nests it (findOne binLocations, findAll
 * _count.binLocations); it is stock-adjacent and this closure is
 * READS ONLY — no stock/bin write path is described or enabled here.
 *
 * Source of truth checked 2026-12-17:
 * - prisma/schema.prisma models Warehouse / BinLocation (no @@map;
 *   only tenantId has @map("tenant_id"), every other column keeps
 *   its camelCase name) and enum WarehouseType
 *   (main | showroom | storage). Column order below follows the
 *   Prisma scalar order, so a mapped row's key order matches a
 *   Prisma row exactly. Note logoUrl/hours sit before isActive in
 *   the Prisma model but were appended at the physical end of the
 *   table by a later migration — physical order is irrelevant to
 *   the row shape.
 * - prisma/migrations/0001_saas_baseline/migration.sql CREATE TYPE
 *   "WarehouseType" AS ENUM ('main', 'showroom', 'storage');
 *   CREATE TABLE "Warehouse": tenant_id UUID NOT NULL DEFAULT
 *   (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
 *   id/name/slug TEXT NOT NULL, "type" "WarehouseType" NOT NULL
 *   DEFAULT 'main', address/city/phone/email TEXT, country TEXT NOT
 *   NULL DEFAULT 'Bangladesh', "isActive" BOOLEAN NOT NULL DEFAULT
 *   true, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT
 *   CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL (no DB
 *   default — Prisma @updatedAt is client-side), PK on id, indexes
 *   Warehouse_tenant_id_isActive_idx, Warehouse_tenant_id_slug_key.
 *   CREATE TABLE "BinLocation": tenant_id as above, id/"warehouseId"/
 *   code TEXT NOT NULL, "zoneId"/"rackId"/"shelfId" TEXT, "isActive"
 *   BOOLEAN NOT NULL DEFAULT true, "createdAt" TIMESTAMP(3) NOT NULL
 *   DEFAULT CURRENT_TIMESTAMP, NO "updatedAt" column, PK on id,
 *   indexes BinLocation_tenant_id_warehouseId_idx,
 *   BinLocation_tenant_id_zoneId_idx, BinLocation_tenant_id_rackId_idx,
 *   BinLocation_tenant_id_shelfId_idx and unique
 *   BinLocation_warehouseId_code_key; FKs BinLocation_warehouseId_fkey
 *   (-> "Warehouse", ON DELETE RESTRICT), BinLocation_zoneId_fkey
 *   (-> "Zone", SET NULL), BinLocation_rackId_fkey (-> "Rack",
 *   SET NULL), BinLocation_shelfId_fkey (-> "Shelf", SET NULL).
 * - prisma/migrations/20261203230000_sales_channel_entities_pos/
 *   migration.sql: ALTER TABLE "Warehouse" ADD COLUMN "logoUrl" TEXT,
 *   ADD COLUMN "hours" TEXT (both nullable, no default). Later
 *   migrations otherwise only re-assert the tenant_id default.
 * - prisma/migrations/0002_rls_and_tenant_guards/migration.sql:
 *   ENABLE + FORCE ROW LEVEL SECURITY on both tables, policy
 *   tenant_isolation USING/WITH CHECK tenant_id = (NULLIF(
 *   current_setting('app.tenant_id', true), ''))::uuid, plus the
 *   tenant_id_guard trigger. drizzle-kit can generate ENABLE +
 *   policy from .enableRLS()/pgPolicy() but never FORCE (skill,
 *   measured 0.45.3/kit 0.31.11) — FORCE and the trigger stay
 *   SQL-owned there.
 *
 * The Zone/Rack/Shelf FK targets have no Drizzle schema yet, so
 * those FKs are documented here but not declared below; they join
 * when their schemas land. The BinLocation -> Warehouse FK is
 * declared because both tables live in this file.
 *
 * id has no DB default: Prisma @default(uuid()) generates
 * client-side. createdAt/updatedAt are TIMESTAMP(3) without time
 * zone; Prisma reads the wall time as UTC, so timestamp mode
 * 'date' (the default) matches the Prisma row shape (JS Date). The
 * read repository additionally casts AT TIME ZONE 'UTC' in pure SQL
 * so the instant never depends on the process time zone.
 */
export const warehouseType = pgEnum('WarehouseType', [
  'main',
  'showroom',
  'storage',
]);

export const warehouse = pgTable(
  'Warehouse',
  {
    tenantId: uuid('tenant_id')
      .notNull()
      .default(
        sql`(NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`,
      ),
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    type: warehouseType('type').notNull().default('main'),
    address: text('address'),
    city: text('city'),
    country: text('country').notNull().default('Bangladesh'),
    phone: text('phone'),
    email: text('email'),
    isActive: boolean('isActive').notNull().default(true),
    createdAt: timestamp('createdAt', { precision: 3 })
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: timestamp('updatedAt', { precision: 3 }).notNull(),
    // Appended by later migration: physically last (Packet 39D catalog
    // verifier; Prisma lists them before isActive).
    logoUrl: text('logoUrl'),
    hours: text('hours'),
  },
  (table) => [
    index('Warehouse_tenant_id_isActive_idx').on(
      table.tenantId,
      table.isActive,
    ),
    uniqueIndex('Warehouse_tenant_id_slug_key').on(
      table.tenantId,
      table.slug,
    ),
    pgPolicy('tenant_isolation', {
      using: sql`tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid`,
      withCheck: sql`tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid`,
    }),
  ],
).enableRLS();

export const binLocation = pgTable(
  'BinLocation',
  {
    tenantId: uuid('tenant_id')
      .notNull()
      .default(
        sql`(NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`,
      ),
    id: text('id').primaryKey(),
    warehouseId: text('warehouseId').notNull(),
    code: text('code').notNull(),
    zoneId: text('zoneId'),
    rackId: text('rackId'),
    shelfId: text('shelfId'),
    isActive: boolean('isActive').notNull().default(true),
    createdAt: timestamp('createdAt', { precision: 3 })
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [
    index('BinLocation_tenant_id_warehouseId_idx').on(
      table.tenantId,
      table.warehouseId,
    ),
    index('BinLocation_tenant_id_zoneId_idx').on(table.tenantId, table.zoneId),
    index('BinLocation_tenant_id_rackId_idx').on(table.tenantId, table.rackId),
    index('BinLocation_tenant_id_shelfId_idx').on(
      table.tenantId,
      table.shelfId,
    ),
    uniqueIndex('BinLocation_warehouseId_code_key').on(
      table.warehouseId,
      table.code,
    ),
    foreignKey({
      name: 'BinLocation_zoneId_fkey',
      columns: [table.zoneId],
      foreignColumns: [zone.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    foreignKey({
      name: 'BinLocation_rackId_fkey',
      columns: [table.rackId],
      foreignColumns: [rack.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    foreignKey({
      name: 'BinLocation_shelfId_fkey',
      columns: [table.shelfId],
      foreignColumns: [shelf.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    foreignKey({
      name: 'BinLocation_warehouseId_fkey',
      columns: [table.warehouseId],
      foreignColumns: [warehouse.id],
    })
      .onDelete('restrict')
      .onUpdate('cascade'),
    pgPolicy('tenant_isolation', {
      using: sql`tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid`,
      withCheck: sql`tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid`,
    }),
  ],
).enableRLS();

/**
 * Row shape returned to callers. Identical to the Prisma Warehouse
 * row: { tenantId, id, name, slug, type, address, city, country,
 * phone, email, logoUrl, hours, isActive, createdAt: Date,
 * updatedAt: Date }.
 */
export type WarehouseRow = typeof warehouse.$inferSelect;

/**
 * Identical to the Prisma BinLocation row: { tenantId, id,
 * warehouseId, code, zoneId, rackId, shelfId, isActive,
 * createdAt: Date } — no updatedAt.
 */
export type BinLocationRow = typeof binLocation.$inferSelect;
