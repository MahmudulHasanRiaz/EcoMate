import { sql } from 'drizzle-orm';
import {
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

/**
 * Drizzle schema for the existing "Attribute" + "AttributeValue"
 * tables — a faithful description of the live tables, NOT a new DDL
 * owner. Prisma still owns DDL for these tables until their per-DB
 * cutover (PLAN-v3 single-DDL-owner rule); nothing here generates or
 * applies a migration.
 *
 * Source of truth checked 2026-12-17:
 * - prisma/schema.prisma models Attribute / AttributeValue (no
 *   @@map; only tenantId has @map("tenant_id"), every other column
 *   keeps its camelCase name). Scalar order — Attribute: tenantId,
 *   id, name, swatchFit, createdAt (the `values` relation is declared
 *   between swatchFit and createdAt but is not a column; Prisma
 *   include results append it after the scalars); AttributeValue:
 *   tenantId, id, value, hexCode, image, attributeId, sortOrder.
 *   Column order below matches, so a mapped row's key order matches
 *   a Prisma row exactly.
 * - prisma/migrations/0001_saas_baseline/migration.sql CREATE TABLE
 *   "Attribute": tenant_id UUID NOT NULL DEFAULT
 *   (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
 *   id/name TEXT NOT NULL, "swatchFit" TEXT, "createdAt"
 *   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, PK on id,
 *   indexes Attribute_tenant_id_idx,
 *   Attribute_tenant_id_name_key. CREATE TABLE "AttributeValue":
 *   tenant_id as above, id/value/"attributeId" TEXT NOT NULL,
 *   "hexCode"/image TEXT, "sortOrder" INTEGER NOT NULL DEFAULT 0,
 *   PK on id, index AttributeValue_tenant_id_idx, FK
 *   AttributeValue_attributeId_fkey -> "Attribute"(id) ON DELETE
 *   CASCADE ON UPDATE CASCADE. The (tenant_id, "attributeId", value)
 *   unique index AttributeValue_tenant_id_attributeId_value_key
 *   landed later in migration 20261207010000_attribute_value_unique.
 *   No updatedAt on either table.
 * - prisma/migrations/0002_rls_and_tenant_guards/migration.sql:
 *   ENABLE + FORCE ROW LEVEL SECURITY on both tables, policy
 *   tenant_isolation USING/WITH CHECK tenant_id =
 *   (NULLIF(current_setting('app.tenant_id', true), ''))::uuid, plus
 *   the tenant_id_guard trigger. drizzle-kit can generate ENABLE +
 *   policy from .enableRLS()/pgPolicy() but never FORCE (skill,
 *   measured 0.45.3/kit 0.31.11) — FORCE and the trigger stay
 *   SQL-owned there.
 *
 * id has no DB default: Prisma @default(uuid()) generates
 * client-side. createdAt is TIMESTAMP(3) without time zone; Prisma
 * reads the wall time as UTC, so timestamp mode 'date' (the default)
 * matches the Prisma row shape (JS Date). The read repository
 * additionally casts AT TIME ZONE 'UTC' in pure SQL so the instant
 * never depends on the process time zone.
 */
export const attribute = pgTable(
  'Attribute',
  {
    tenantId: uuid('tenant_id')
      .notNull()
      .default(
        sql`(NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`,
      ),
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    swatchFit: text('swatchFit'),
    createdAt: timestamp('createdAt', { precision: 3 })
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [
    index('Attribute_tenant_id_idx').on(table.tenantId),
    uniqueIndex('Attribute_tenant_id_name_key').on(
      table.tenantId,
      table.name,
    ),
    pgPolicy('tenant_isolation', {
      using: sql`tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid`,
      withCheck: sql`tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid`,
    }),
  ],
).enableRLS();

export const attributeValue = pgTable(
  'AttributeValue',
  {
    tenantId: uuid('tenant_id')
      .notNull()
      .default(
        sql`(NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`,
      ),
    id: text('id').primaryKey(),
    value: text('value').notNull(),
    hexCode: text('hexCode'),
    image: text('image'),
    attributeId: text('attributeId').notNull(),
    sortOrder: integer('sortOrder').notNull().default(0),
  },
  (table) => [
    index('AttributeValue_tenant_id_idx').on(table.tenantId),
    uniqueIndex('AttributeValue_tenant_id_attributeId_value_key').on(
      table.tenantId,
      table.attributeId,
      table.value,
    ),
    foreignKey({
      columns: [table.attributeId],
      foreignColumns: [attribute.id],
      name: 'AttributeValue_attributeId_fkey',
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
 * Row shapes returned to callers. Identical to the Prisma rows:
 * Attribute { tenantId, id, name, swatchFit, createdAt: Date },
 * AttributeValue { tenantId, id, value, hexCode, image,
 * attributeId, sortOrder }.
 */
export type AttributeRow = typeof attribute.$inferSelect;
export type AttributeValueRow = typeof attributeValue.$inferSelect;
