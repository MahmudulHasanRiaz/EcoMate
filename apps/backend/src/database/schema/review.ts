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
  uuid,
} from 'drizzle-orm/pg-core';
import { product } from './gate-a-tables-p-s';

/**
 * Drizzle schema for the existing "reviews" table — a faithful
 * description of the live table, NOT a new DDL owner. Prisma still owns
 * DDL for this table until its per-DB cutover (PLAN-v3 single-DDL-owner
 * rule); nothing here generates or applies a migration.
 *
 * Source of truth checked 2026-12-17:
 * - prisma/schema.prisma model Review (@@map("reviews"); tenantId has
 *   @map("tenant_id"), createdAt has @map("created_at"), every other
 *   column keeps its camelCase name). rating is Int? — an INTEGER, not
 *   a Decimal — so no decimal-string mapping applies on this table;
 *   pg returns it as a JS number (or null), exactly as Prisma does.
 * - prisma/migrations/0001_saas_baseline/migration.sql CREATE TABLE
 *   "reviews": tenant_id UUID NOT NULL DEFAULT
 *   (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
 *   id/"productId"/"customerName" TEXT NOT NULL, rating INTEGER,
 *   text/mobile TEXT, approved BOOLEAN NOT NULL DEFAULT false,
 *   created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, PK on
 *   id, index reviews_tenant_id_productId_idx, FK
 *   reviews_productId_fkey -> "Product"(id) ON DELETE CASCADE (the FK
 *   stays SQL/Prisma-owned; no Product Drizzle schema exists yet, so
 *   it is described here, not re-declared).
 * - prisma/migrations/0002_rls_and_tenant_guards/migration.sql:
 *   ENABLE + FORCE ROW LEVEL SECURITY, policy tenant_isolation
 *   USING/WITH CHECK tenant_id = (NULLIF(current_setting(
 *   'app.tenant_id', true), ''))::uuid, plus the tenant_id_guard
 *   trigger. drizzle-kit can generate ENABLE + policy from
 *   .enableRLS()/pgPolicy() but never FORCE (skill, measured
 *   0.45.3/kit 0.31.11) — FORCE and the trigger stay SQL-owned there.
 *
 * id has no DB default: Prisma @default(uuid()) generates client-side.
 * created_at is TIMESTAMP(3) without time zone; Prisma reads the wall
 * time as UTC, so timestamp mode 'date' (the default) matches the
 * Prisma row shape (JS Date). The read repository additionally casts
 * AT TIME ZONE 'UTC' in pure SQL so the instant never depends on the
 * process time zone.
 *
 * PII: mobile is a customer phone number. It exists on the full row
 * (admin findAll only, as today) and must never be selected by the
 * public read shapes below.
 */
export const review = pgTable(
  'reviews',
  {
    tenantId: uuid('tenant_id')
      .notNull()
      .default(
        sql`(NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`,
      ),
    id: text('id').primaryKey(),
    productId: text('productId').notNull(),
    customerName: text('customerName').notNull(),
    rating: integer('rating'),
    text: text('text'),
    mobile: text('mobile'),
    approved: boolean('approved').notNull().default(false),
    createdAt: timestamp('created_at', { precision: 3 })
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [
    index('reviews_tenant_id_productId_idx').on(
      table.tenantId,
      table.productId,
    ),
    foreignKey({
      name: 'reviews_productId_fkey',
      columns: [table.productId],
      foreignColumns: [product.id],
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
 * Full row shape, identical to a Prisma Review row (admin findAll):
 * { tenantId, id, productId, customerName, rating, text, mobile,
 * approved, createdAt: Date }.
 */
export type ReviewRow = typeof review.$inferSelect;

/**
 * Public row shape (findByProductSlug / findLatest): the service's
 * PUBLIC_REVIEW_SELECT — mobile and tenantId are never selected.
 * Key order in mapped objects follows that select, not this Pick.
 */
export type PublicReviewRow = Pick<
  ReviewRow,
  | 'id'
  | 'productId'
  | 'customerName'
  | 'rating'
  | 'text'
  | 'approved'
  | 'createdAt'
>;

/**
 * Nested product summary both include/select paths attach:
 * { id, name, slug, images }. images is Product.images Json? (JSONB,
 * default '[]'); pg returns the parsed JSON value, as Prisma does.
 */
export interface ReviewProductSummary {
  id: string;
  name: string;
  slug: string;
  images: unknown;
}

/** Admin findAll row: full review row + nested product summary. */
export type AdminReviewRow = ReviewRow & { product: ReviewProductSummary };

/** findLatest row: public review row + nested product summary. */
export type LatestReviewRow = PublicReviewRow & {
  product: ReviewProductSummary;
};
