import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import {
  ActivityLogsDrizzleRepository,
} from '../../src/activity-logs/activity-logs-drizzle.repository';
import type { ActivityQuery } from '../../src/activity-logs/activity-logs.service';
import { BlockSettingsDrizzleRepository } from '../../src/block-settings/block-settings-drizzle.repository';
import { LandingPagesDrizzleRepository } from '../../src/landing-pages/landing-pages-drizzle.repository';
import { SalesChannelDrizzleRepository } from '../../src/sales-channel/sales-channel-drizzle.repository';
import type { SourceCapability } from '../../src/sales-channel/sales-channel.constants';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation proof, packet-6 batches (PLAN-v3
 * §5/§3, DEC-22): activity-logs (list/actors/categories),
 * block-settings (findSingleton), landing-pages
 * (list/findById/findBySlug/findPublishedBySlug), sales-channel
 * (listAll/listByCapability/slugSet/capabilitiesFor/findStorefrontUrl).
 *
 * New path = the real Drizzle repositories on DatabaseService
 * .withTenant (explicit tenant_id predicate + RLS where the table is
 * tenant-scoped). Old-shape = parameterized SQL on a raw pg client
 * with the tenant GUC set tx-locally by hand and NO explicit tenant
 * predicate anywhere — what Prisma effectively executes under RLS
 * alone — mapped in JS to the Prisma result shape. Canonical-JSON
 * zero-diff required every case.
 *
 * Two scopes in one packet, asserted as such:
 *  - "AdminActivityLog" / "BlockSettings" / "LandingPage" /
 *    "SystemSetting" are tenant tables: FORCE RLS + tenant_isolation
 *    policy + guard trigger; no-GUC raw reads see 0 rows.
 *  - "SourcePlatform" is a GLOBAL registry: no tenant_id column, no
 *    RLS. Both paths return identical rows for tenant A, tenant B and
 *    a third tenant, and a no-GUC raw read sees the whole registry —
 *    exactly the Prisma behaviour the repository must not narrow.
 *
 * Deliberate deviations, both sides equally: list orderings add the
 * repositories' unique tiebreakers (activity/landing id DESC, actor
 * group keys, category, platform slug). Production Prisma orders by
 * the sort key only, so tie order there is unspecified; seeds
 * include such pairs.
 *
 * Seeds: two tenants with overlapping slugs/actor ids/categories/
 * singleton + storefront_url keys, a third tenant with no
 * BlockSettings/SystemSetting rows (null legs), inactive/draft/
 * unpublished/active-draft landing pages, nulls, createdAt/updatedAt/
 * sortOrder ties, JSONB (array/object/empty/SQL NULL/JSON null/
 * primitive), ILIKE metacharacters (%, _, \) in summaries/titles,
 * Bangla text, inclusive from/to date boundaries, a NULL
 * capabilities array, a disabled platform, duplicate capabilities,
 * and corrupt cross-tenant references where FK-less tables allow
 * them (activity actorUserId/entityId pointing at tenant B,
 * landing templateId pointing at the other tenant's template) that
 * neither path may resolve or leak.
 *
 * Schema DDL is inline (this packet creates only this file); column
 * types/defaults/uniques/PKs mirror prisma/schema.prisma models
 * AdminActivityLog, BlockSettings, LandingPage, SourcePlatform,
 * SystemSetting; RLS/guard posture mirrors packet5 / the
 * 0002_rls_and_tenant_guards migration. SourcePlatform deliberately
 * gets NO RLS, NO guard trigger and NO tenant_id.
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';

const TENANT_TABLES = [
  'AdminActivityLog', 'BlockSettings', 'LandingPage', 'SystemSetting',
];

const TENANT_COL =
  `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;

const SCHEMA_SQL = `
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN
    RAISE EXCEPTION 'tenant context missing';
  END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TABLE "AdminActivityLog" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "actorUserId" TEXT, "actorName" TEXT NOT NULL,
    "actorEmail" TEXT, "actorRole" TEXT, "action" TEXT NOT NULL,
    "category" TEXT NOT NULL, "entityType" TEXT, "entityId" TEXT,
    "entityLabel" TEXT, "summary" TEXT NOT NULL, "method" TEXT,
    "path" TEXT, "statusCode" INTEGER, "ipAddress" TEXT,
    "userAgent" TEXT, "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AdminActivityLog_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "AdminActivityLog_tenant_id_createdAt_idx"
  ON "AdminActivityLog"("tenant_id", "createdAt");
CREATE INDEX "AdminActivityLog_tenant_id_actorUserId_createdAt_idx"
  ON "AdminActivityLog"("tenant_id", "actorUserId", "createdAt");
CREATE INDEX "AdminActivityLog_tenant_id_category_createdAt_idx"
  ON "AdminActivityLog"("tenant_id", "category", "createdAt");
CREATE INDEX "AdminActivityLog_tenant_id_entityType_entityId_idx"
  ON "AdminActivityLog"("tenant_id", "entityType", "entityId");

CREATE TABLE "BlockSettings" (
    ${TENANT_COL},
    "id" TEXT NOT NULL DEFAULT 'singleton', "data" JSONB NOT NULL,
    CONSTRAINT "BlockSettings_pkey" PRIMARY KEY ("tenant_id", "id")
);

CREATE TABLE "LandingPage" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "title" TEXT NOT NULL, "slug" TEXT NOT NULL,
    "pageType" TEXT NOT NULL DEFAULT 'template', "templateId" TEXT,
    "sections" JSONB DEFAULT '[]'::jsonb, "customHtml" TEXT,
    "customCss" TEXT, "customJs" TEXT,
    "productIds" JSONB DEFAULT '[]'::jsonb,
    "comboIds" JSONB DEFAULT '[]'::jsonb,
    "trackingJson" JSONB DEFAULT '{}'::jsonb,
    "isActive" BOOLEAN NOT NULL DEFAULT false,
    "isDraft" BOOLEAN NOT NULL DEFAULT true,
    "publishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "LandingPage_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "LandingPage_tenant_id_slug_key"
  ON "LandingPage"("tenant_id", "slug");
CREATE INDEX "LandingPage_tenant_id_idx" ON "LandingPage"("tenant_id");

CREATE TABLE "SystemSetting" (
    ${TENANT_COL},
    "key" TEXT NOT NULL, "value" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SystemSetting_pkey" PRIMARY KEY ("tenant_id", "key")
);

-- GLOBAL registry: no tenant_id, no RLS, no guard (see header).
CREATE TABLE "SourcePlatform" (
    "slug" TEXT NOT NULL, "displayName" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "capabilities" TEXT[],
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SourcePlatform_pkey" PRIMARY KEY ("slug")
);
CREATE INDEX "SourcePlatform_capabilities_idx"
  ON "SourcePlatform" USING GIN ("capabilities");
CREATE INDEX "SourcePlatform_enabled_sortOrder_idx"
  ON "SourcePlatform"("enabled", "sortOrder");
GRANT SELECT, INSERT, UPDATE, DELETE ON "SourcePlatform" TO ecomate_app;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'AdminActivityLog','BlockSettings','LandingPage','SystemSetting'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I '
      'USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) '
      'WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('DROP TRIGGER IF EXISTS tenant_id_guard ON %I', t);
    EXECUTE format(
      'CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I '
      'FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;

GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

let golden: GoldenDb;
let db: DatabaseService;
let oldPool: Pool;
let activity: ActivityLogsDrizzleRepository;
let blockSettings: BlockSettingsDrizzleRepository;
let landing: LandingPagesDrizzleRepository;
let salesChannel: SalesChannelDrizzleRepository;

function serviceConfig(connectionString: string, poolMax = 4): DatabaseConfig {
  return {
    enabled: true,
    connectionString,
    poolMax,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000,
    lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-golden-packet6',
  };
}

type SeedRow = Record<string, unknown>;

/** Insert seed rows through withTenant, omitting tenant_id (GUC default + guard stamp it). */
async function seed(tenantId: string, table: string, rows: SeedRow[]): Promise<void> {
  await db.withTenant(tenantId, async (tx) => {
    for (const row of rows) {
      const cols = Object.keys(row);
      const inserted = await tx.query<{ tenant_id: string }>(
        `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) ` +
          `VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING tenant_id`,
        cols.map((c) => row[c]),
      );
      expect(inserted[0].tenant_id).toBe(tenantId);
    }
  });
}

const T = (d: string) => `${d}T10:00:00.000Z`;
// JSONB seed values are pre-stringified: node-pg would otherwise send a
// JS array as a Postgres array literal. The string 'null' stores a JSON
// null (distinct from SQL NULL, which the JS null below stores).
const J = (v: unknown) => JSON.stringify(v);

async function seedAll(): Promise<void> {
  // --- activity logs (createdAt tie a-001/a-002; same actor id +
  // category in B; null actor/fields; metadata object/{}/SQL NULL/
  // JSON null/array/primitive; ILIKE metachars in a-003 summary;
  // corrupt a-006 actor/entity pointing at tenant B) ---
  const alNulls = {
    actorUserId: null, actorEmail: null, actorRole: null,
    entityType: null, entityId: null, entityLabel: null,
    method: null, path: null, statusCode: null, ipAddress: null,
    userAgent: null, metadata: null,
  };
  await seed(TENANT_A, 'AdminActivityLog', [
    { ...alNulls, id: 'al-a-001', actorUserId: 'user-1', actorName: 'রহিম', actorEmail: 'rahim@example.test', actorRole: 'admin', action: 'order.update', category: 'orders', entityType: 'Order', entityId: 'ord-a-1', entityLabel: 'অর্ডার #১০০১', summary: 'অর্ডার আপডেট করেছেন', method: 'PUT', path: '/orders/ord-a-1', statusCode: 200, ipAddress: '203.0.113.10', userAgent: 'Mozilla/5.0', metadata: J({ field: 'status', from: 'pending', to: 'confirmed' }), createdAt: T('2026-02-03') },
    { ...alNulls, id: 'al-a-002', actorUserId: 'user-1', actorName: 'রহিম', actorEmail: 'rahim@example.test', actorRole: 'admin', action: 'order.create', category: 'orders', entityType: 'Order', entityId: 'ord-a-2', entityLabel: 'অর্ডার #১০০২', summary: 'নতুন অর্ডার তৈরি', method: 'POST', path: '/orders', statusCode: 201, metadata: null, createdAt: T('2026-02-03') },
    { ...alNulls, id: 'al-a-003', actorUserId: 'user-2', actorName: 'Karim', actorEmail: 'karim@example.test', actorRole: 'manager', action: 'product.update', category: 'products', entityType: 'Product', entityId: 'prod-a-1', entityLabel: 'পাঞ্জাবি', summary: 'Updated 100%_x \\ price ঢাকা', method: 'PUT', path: '/products/prod-a-1', statusCode: 200, metadata: J({}), createdAt: T('2026-02-02') },
    { ...alNulls, id: 'al-a-004', actorName: 'System', action: 'system.prune', category: 'system', summary: 'পুরনো লগ মুছে ফেলা হয়েছে', metadata: 'null', createdAt: T('2026-02-04') },
    // Same actorUserId as a-003, different name + null email: the
    // groupBy [actorUserId, actorName, actorEmail] keeps them apart.
    { ...alNulls, id: 'al-a-005', actorUserId: 'user-2', actorName: 'Karim Uddin', action: 'order.delete', category: 'orders', entityType: 'Order', entityId: 'ord-a-9', summary: 'অর্ডার মুছে ফেলেছেন', method: 'DELETE', path: '/orders/ord-a-9', statusCode: 204, metadata: J(['retry', 2]), createdAt: T('2026-02-01') },
    // Corrupt: tenant A row referencing tenant B's actor + landing page.
    { ...alNulls, id: 'al-a-006', actorUserId: 'user-b-001', actorName: 'B Actor', actorEmail: 'b@example.test', actorRole: 'admin', action: 'landing.update', category: 'settings', entityType: 'LandingPage', entityId: 'lp-b-001', entityLabel: 'ঈদ অফার', summary: 'Corrupt cross-tenant reference', method: 'PUT', path: '/landing-pages/lp-b-001', statusCode: 200, metadata: J('legacy-meta'), createdAt: T('2026-02-05') },
  ]);
  await seed(TENANT_B, 'AdminActivityLog', [
    { ...alNulls, id: 'al-b-001', actorUserId: 'user-b-001', actorName: 'B Actor', actorEmail: 'b@example.test', actorRole: 'admin', action: 'order.update', category: 'orders', entityType: 'Order', entityId: 'ord-b-1', entityLabel: 'অর্ডার #১০০১', summary: 'অর্ডার আপডেট করেছেন', method: 'PUT', path: '/orders/ord-b-1', statusCode: 200, metadata: J({ field: 'status' }), createdAt: T('2026-02-03') },
    // Same actorUserId as tenant A's user-1: facets must not merge.
    { ...alNulls, id: 'al-b-002', actorUserId: 'user-1', actorName: 'B Rahim', actorEmail: 'b-rahim@example.test', action: 'order.create', category: 'orders', entityType: 'Order', entityId: 'ord-b-2', summary: 'B order', metadata: J({}), createdAt: T('2026-02-06') },
  ]);

  // --- block settings (singleton in A + B with different payloads,
  // a non-singleton row in A, tenant C has ONLY a non-singleton row
  // so findSingleton(C) is null; data object vs legacy array) ---
  await seed(TENANT_A, 'BlockSettings', [
    { id: 'singleton', data: J({ blockedPhones: ['+8801000000000'], message: 'দুঃখিত, অর্ডার করা যাবে না', nested: { enabled: true, limit: 3 } }) },
    { id: 'other', data: J({ legacy: true }) },
  ]);
  await seed(TENANT_B, 'BlockSettings', [
    { id: 'singleton', data: J(['legacy-block-list', null]) },
  ]);
  await seed(TENANT_C, 'BlockSettings', [
    { id: 'other', data: J({ not: 'singleton' }) },
  ]);

  // --- landing pages (updatedAt tie a-001/a-003; same slug+title in
  // B; published/draft/unpublished/active-draft; JSONB variants
  // across sections/productIds/comboIds/trackingJson; corrupt
  // templateId both ways; ILIKE metachars in a-003 title) ---
  const lpNulls = {
    templateId: null, sections: null, customHtml: null,
    customCss: null, customJs: null, productIds: null,
    comboIds: null, trackingJson: null, publishedAt: null,
  };
  await seed(TENANT_A, 'LandingPage', [
    { ...lpNulls, id: 'lp-a-001', title: 'ঈদ অফার', slug: 'eid-offer', pageType: 'template', templateId: 'tpl-a-001', sections: J([{ type: 'hero', heading: 'ঈদ মোবারক' }, { type: 'products' }]), customHtml: '<div>অফার</div>', customCss: '.hero{color:red}', customJs: 'console.log("eid")', productIds: J(['prod-a-1', 'prod-a-2']), comboIds: J([]), trackingJson: J({ pixel: '123', events: ['ViewContent'] }), isActive: true, isDraft: false, publishedAt: T('2026-02-01'), createdAt: T('2026-01-20'), updatedAt: T('2026-02-03') },
    { ...lpNulls, id: 'lp-a-002', title: 'Draft Page', slug: 'draft-page', pageType: 'custom', sections: null, productIds: 'null', comboIds: J('legacy-combos'), trackingJson: null, isActive: false, isDraft: true, createdAt: T('2026-01-21'), updatedAt: T('2026-02-04') },
    // Corrupt templateId pointing at tenant B's template id space.
    { ...lpNulls, id: 'lp-a-003', title: 'Sale 100%_x \\ ঢাকা', slug: 'sale-100', pageType: 'template', templateId: 'tpl-b-only', sections: J({}), productIds: J({}), comboIds: J(['combo-a-1']), trackingJson: J([]), isActive: false, isDraft: false, publishedAt: T('2026-01-25'), createdAt: T('2026-01-22'), updatedAt: T('2026-02-03') },
    { ...lpNulls, id: 'lp-a-004', title: 'Active Draft', slug: 'active-draft', pageType: 'template', sections: J('legacy-sections'), productIds: J([]), comboIds: J([]), trackingJson: J({}), isActive: true, isDraft: true, createdAt: T('2026-01-23'), updatedAt: T('2026-02-02') },
  ]);
  await seed(TENANT_B, 'LandingPage', [
    { ...lpNulls, id: 'lp-b-001', title: 'ঈদ অফার', slug: 'eid-offer', pageType: 'template', templateId: 'tpl-a-only', sections: J([{ type: 'hero', heading: 'B ঈদ' }]), productIds: J(['prod-b-1']), comboIds: J([]), trackingJson: J({}), isActive: true, isDraft: false, publishedAt: T('2026-02-01'), createdAt: T('2026-01-20'), updatedAt: T('2026-02-03') },
    { ...lpNulls, id: 'lp-b-002', title: 'B Only Draft', slug: 'b-only-draft', pageType: 'custom', sections: J([]), productIds: J([]), comboIds: J([]), trackingJson: J({}), isActive: false, isDraft: true, createdAt: T('2026-01-24'), updatedAt: T('2026-02-05') },
  ]);

  // --- system settings (same key, different value per tenant;
  // tenant C has no storefront_url row at all) ---
  await seed(TENANT_A, 'SystemSetting', [
    { key: 'storefront_url', value: 'https://a.example.test', updatedAt: T('2026-02-01') },
    { key: 'other_key', value: 'a-other', updatedAt: T('2026-02-01') },
  ]);
  await seed(TENANT_B, 'SystemSetting', [
    { key: 'storefront_url', value: 'https://b.example.test', updatedAt: T('2026-02-01') },
  ]);
  await seed(TENANT_C, 'SystemSetting', [
    { key: 'other_key', value: 'c-other', updatedAt: T('2026-02-01') },
  ]);

  // --- source platforms: GLOBAL rows, seeded as owner with no
  // tenant context (there is no tenant_id to stamp). sortOrder ties
  // (facebook/google, legacy/tiktok), disabled row, NULL
  // capabilities, empty capabilities, duplicate capabilities,
  // Bangla displayName on a unique sortOrder. ---
  const owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  try {
    const platforms: Array<[string, string, boolean, string[] | null, number]> = [
      ['chatgpt', 'ChatGPT', true, ['AI_ASSISTANT', 'MARKETING_SOURCE'], 0],
      ['facebook', 'Facebook', true, ['MARKETING_SOURCE', 'MESSAGING', 'SOCIAL'], 1],
      ['google', 'Google', true, ['MARKETING_SOURCE', 'AD_PLATFORM'], 1],
      ['legacy', 'Legacy', true, null, 2],
      ['tiktok', 'TikTok', true, [], 2],
      ['whatsapp', 'WhatsApp', true, ['MESSAGING', 'MESSAGING'], 3],
      ['bangla', 'বাংলা চ্যানেল', true, ['SOCIAL'], 9],
      ['disabled-one', 'Disabled', false, ['MESSAGING'], 0],
    ];
    for (const [slug, displayName, enabled, capabilities, sortOrder] of platforms) {
      await owner.query(
        `INSERT INTO "SourcePlatform"
           (slug, "displayName", enabled, capabilities, "sortOrder", "updatedAt")
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [slug, displayName, enabled, capabilities, sortOrder, T('2026-02-01')],
      );
    }
  } finally {
    await owner.end();
  }
}

/* ---------------- old-shape (Prisma semantics, RLS only) ----------------
 * Raw pg client, tx-local GUC set by hand, NO tenant_id predicate in
 * any query below. For SourcePlatform the GUC is inert (global table,
 * no policy reads it) — that is the point. Timestamps read AT TIME
 * ZONE 'UTC' (Prisma reads TIMESTAMP(3) wall time as UTC), JSONB /
 * text[] passed through as pg parses them. */

type Q = (text: string, params?: unknown[]) => Promise<Array<Record<string, unknown>>>;

async function oldTx<T>(tenantId: string, fn: (q: Q) => Promise<T>): Promise<T> {
  const client = await oldPool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
    const q: Q = async (text, params) =>
      (await client.query(text, params as never[])).rows as Array<Record<string, unknown>>;
    const result = await fn(q);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

const escapeLike = (v: string) => v.replace(/[\\%_]/g, '\\$&');

/** Paginated old-shape page: data SQL + count SQL share where/params. */
async function oldPage<T>(
  q: Q,
  selectFrom: string,
  where: string,
  params: unknown[],
  orderBy: string,
  page: number,
  perPage: number,
  map: (row: Record<string, unknown>) => T,
  countFrom = selectFrom,
) {
  const rows = await q(
    `SELECT ${selectFrom} ${where} ORDER BY ${orderBy} ` +
      `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, perPage, (page - 1) * perPage],
  );
  const countRows = await q(
    `SELECT count(*)::int AS total FROM ${countFrom} ${where}`,
    params,
  );
  const total = countRows[0].total as number;
  return {
    data: rows.map(map),
    meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
  };
}

/* activity logs */
const AL_COLS =
  `a.tenant_id AS "tenantId", a.id, a."actorUserId", a."actorName",
   a."actorEmail", a."actorRole", a.action, a.category,
   a."entityType", a."entityId", a."entityLabel", a.summary, a.method,
   a.path, a."statusCode", a."ipAddress", a."userAgent", a.metadata,
   (a."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`;
const AL_SEARCH_COLUMNS = [
  'summary', 'actorName', 'actorEmail', 'entityLabel', 'entityId', 'action',
];

async function oldActivityList(
  tenantId: string, query: ActivityQuery, page: number, perPage: number,
) {
  return oldTx(tenantId, async (q) => {
    const params: unknown[] = [];
    const where: string[] = [];
    if (query.actorUserId) {
      params.push(query.actorUserId);
      where.push(`a."actorUserId" = $${params.length}`);
    }
    if (query.category) {
      params.push(query.category);
      where.push(`a.category = $${params.length}`);
    }
    if (query.entityType) {
      params.push(query.entityType);
      where.push(`a."entityType" = $${params.length}`);
    }
    if (query.from) {
      params.push(new Date(query.from).toISOString().replace('Z', ''));
      where.push(`a."createdAt" >= $${params.length}::timestamp`);
    }
    if (query.to) {
      params.push(new Date(query.to).toISOString().replace('Z', ''));
      where.push(`a."createdAt" <= $${params.length}::timestamp`);
    }
    if (query.search?.trim()) {
      params.push(`%${escapeLike(query.search.trim())}%`);
      const p = `$${params.length}`;
      where.push(
        `(${AL_SEARCH_COLUMNS.map((c) => `a."${c}" ILIKE ${p} ESCAPE '\\'`).join(' OR ')})`,
      );
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const pageResult = await oldPage(
      q, `${AL_COLS} FROM "AdminActivityLog" a`, whereSql, params,
      'a."createdAt" DESC, a.id DESC', page, perPage, (r) => r,
      '"AdminActivityLog" a',
    );
    return {
      items: pageResult.data,
      total: pageResult.meta.total,
      page,
      perPage,
      totalPages: pageResult.meta.totalPages,
    };
  });
}

async function oldActivityActors(tenantId: string) {
  return oldTx(tenantId, async (q) => {
    const rows = await q(
      `SELECT a."actorUserId" AS "userId", a."actorName" AS "name",
              a."actorEmail" AS "email", count(*)::int AS "count"
       FROM "AdminActivityLog" a
       WHERE a."actorUserId" IS NOT NULL
       GROUP BY a."actorUserId", a."actorName", a."actorEmail"
       ORDER BY count(*) DESC, a."actorUserId" ASC,
                a."actorName" ASC, a."actorEmail" ASC NULLS LAST
       LIMIT 200`,
    );
    return rows;
  });
}

async function oldActivityCategories(tenantId: string) {
  return oldTx(tenantId, (q) =>
    q(
      `SELECT a.category, count(*)::int AS "count"
       FROM "AdminActivityLog" a
       GROUP BY a.category
       ORDER BY count(*) DESC, a.category ASC`,
    ),
  );
}

/* block settings */
async function oldBlockFindSingleton(tenantId: string) {
  const rows = await oldTx(tenantId, (q) =>
    q(
      `SELECT bs.tenant_id AS "tenantId", bs.id, bs.data
       FROM "BlockSettings" bs WHERE bs.id = $1 LIMIT 1`,
      ['singleton'],
    ),
  );
  return rows.length > 0 ? rows[0] : null;
}

/* landing pages */
const LP_COLS =
  `lp.tenant_id AS "tenantId", lp.id, lp.title, lp.slug,
   lp."pageType", lp."templateId", lp.sections, lp."customHtml",
   lp."customCss", lp."customJs", lp."productIds", lp."comboIds",
   lp."trackingJson", lp."isActive", lp."isDraft",
   (lp."publishedAt" AT TIME ZONE 'UTC') AS "publishedAt",
   (lp."createdAt" AT TIME ZONE 'UTC') AS "createdAt",
   (lp."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;
const LP_PUBLIC_COLS =
  `lp.id, lp.title, lp.slug, lp."pageType", lp."templateId",
   lp.sections, lp."customHtml", lp."customCss", lp."customJs",
   lp."productIds", lp."comboIds", lp."trackingJson", lp."isActive",
   lp."isDraft",
   (lp."publishedAt" AT TIME ZONE 'UTC') AS "publishedAt",
   (lp."createdAt" AT TIME ZONE 'UTC') AS "createdAt",
   (lp."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

async function oldLandingList(
  tenantId: string, page: number, perPage: number,
  search?: string, status?: string,
) {
  return oldTx(tenantId, (q) => {
    const params: unknown[] = [];
    const where: string[] = [];
    if (search) {
      params.push(`%${escapeLike(search)}%`);
      where.push(
        `(lp.title ILIKE $${params.length} ESCAPE '\\' ` +
          `OR lp.slug ILIKE $${params.length} ESCAPE '\\')`,
      );
    }
    if (status === 'published') {
      where.push(`lp."isActive" = true AND lp."isDraft" = false`);
    } else if (status === 'draft') {
      where.push(`lp."isDraft" = true`);
    } else if (status === 'unpublished') {
      where.push(`lp."isActive" = false AND lp."isDraft" = false`);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    return oldPage(
      q, `${LP_COLS} FROM "LandingPage" lp`, whereSql, params,
      'lp."updatedAt" DESC, lp.id DESC', page, perPage, (r) => r,
      '"LandingPage" lp',
    );
  });
}

async function oldLandingFindById(tenantId: string, id: string) {
  const rows = await oldTx(tenantId, (q) =>
    q(`SELECT ${LP_COLS} FROM "LandingPage" lp WHERE lp.id = $1 LIMIT 1`, [id]),
  );
  return rows.length > 0 ? rows[0] : null;
}

async function oldLandingFindBySlug(tenantId: string, slug: string) {
  const rows = await oldTx(tenantId, (q) =>
    q(
      `SELECT ${LP_PUBLIC_COLS} FROM "LandingPage" lp WHERE lp.slug = $1 LIMIT 1`,
      [slug],
    ),
  );
  return rows.length > 0 ? rows[0] : null;
}

async function oldLandingFindPublishedBySlug(tenantId: string, slug: string) {
  const rows = await oldTx(tenantId, (q) =>
    q(
      `SELECT ${LP_PUBLIC_COLS} FROM "LandingPage" lp
       WHERE lp.slug = $1 AND lp."isActive" = true AND lp."isDraft" = false
       LIMIT 1`,
      [slug],
    ),
  );
  return rows.length > 0 ? rows[0] : null;
}

/* sales channel: SourcePlatform global (no tenant predicate exists to
 * omit), SystemSetting tenant RLS-only. NULL capabilities -> [] is
 * the repository's documented mapping; old-shape applies the same
 * Prisma scalar-list reading. */
const SP_COLS = 'slug, "displayName", enabled, capabilities';
const SP_ORDER = 'ORDER BY "sortOrder" ASC, "displayName" ASC, slug ASC';

function mapOldPlatform(row: Record<string, unknown>) {
  return {
    slug: row.slug,
    displayName: row.displayName,
    enabled: row.enabled,
    capabilities: (row.capabilities as string[] | null) ?? [],
  };
}

async function oldPlatformsListAll(tenantId: string) {
  const rows = await oldTx(tenantId, (q) =>
    q(`SELECT ${SP_COLS} FROM "SourcePlatform" WHERE enabled = true ${SP_ORDER}`),
  );
  return rows.map(mapOldPlatform);
}

async function oldPlatformsListByCapability(
  tenantId: string, capability: SourceCapability,
) {
  const rows = await oldTx(tenantId, (q) =>
    q(
      `SELECT ${SP_COLS} FROM "SourcePlatform"
       WHERE enabled = true AND capabilities @> ARRAY[$1]::text[] ${SP_ORDER}`,
      [capability],
    ),
  );
  return rows.map(mapOldPlatform);
}

/** slugSet has no order; compare as sorted arrays on both sides. */
async function oldPlatformsSlugSet(tenantId: string): Promise<string[]> {
  const rows = await oldTx(tenantId, (q) =>
    q('SELECT slug, enabled FROM "SourcePlatform"'),
  );
  return rows
    .filter((r) => r.enabled)
    .map((r) => r.slug as string)
    .sort();
}

async function oldPlatformsCapabilitiesFor(tenantId: string, slug: string) {
  const rows = await oldTx(tenantId, (q) =>
    q(
      'SELECT capabilities, enabled FROM "SourcePlatform" WHERE slug = $1 LIMIT 1',
      [slug],
    ),
  );
  if (rows.length === 0 || !rows[0].enabled) return null;
  return (rows[0].capabilities as string[] | null) ?? [];
}

async function oldFindStorefrontUrl(tenantId: string) {
  const rows = await oldTx(tenantId, (q) =>
    q('SELECT value FROM "SystemSetting" WHERE key = $1 LIMIT 1', [
      'storefront_url',
    ]),
  );
  return rows.length > 0 ? (rows[0].value as string) : null;
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(`[golden-packet6] mode=${golden.mode} server=${golden.serverVersion}`);

  const owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  try {
    await owner.query(SCHEMA_SQL);
  } finally {
    await owner.end();
  }

  db = new DatabaseService({ config: serviceConfig(golden.appUrl) });
  oldPool = new Pool({ connectionString: golden.appUrl, max: 2 });
  oldPool.on('error', () => undefined);
  activity = new ActivityLogsDrizzleRepository(db);
  blockSettings = new BlockSettingsDrizzleRepository(db);
  landing = new LandingPagesDrizzleRepository(db);
  salesChannel = new SalesChannelDrizzleRepository(db);
  await seedAll();
}, 120_000);

afterAll(async () => {
  await db?.onModuleDestroy();
  await oldPool?.end();
  await golden?.stop();
}, 60_000);

describe('activity-logs golden equivalence', () => {
  it('list A page1 (createdAt tie id DESC) + page2 + beyond', async () => {
    const page1 = await activity.list(TENANT_A, {}, 1, 4);
    expect(page1.items.map((r) => r.id)).toEqual([
      'al-a-006', 'al-a-004', 'al-a-002', 'al-a-001',
    ]);
    expect(page1).toMatchObject({ total: 6, page: 1, perPage: 4, totalPages: 2 });
    assertZeroDiff('activity list A p1', await oldActivityList(TENANT_A, {}, 1, 4), page1);
    const page2 = await activity.list(TENANT_A, {}, 2, 4);
    expect(page2.items.map((r) => r.id)).toEqual(['al-a-003', 'al-a-005']);
    assertZeroDiff('activity list A p2', await oldActivityList(TENANT_A, {}, 2, 4), page2);
    assertZeroDiff(
      'activity list A beyond',
      await oldActivityList(TENANT_A, {}, 99, 4),
      await activity.list(TENANT_A, {}, 99, 4),
    );
  });

  it('list B (same actor id/category/summary as A, own rows only)', async () => {
    const rows = await activity.list(TENANT_B, {}, 1, 20);
    expect(rows.items.map((r) => r.id)).toEqual(['al-b-002', 'al-b-001']);
    assertZeroDiff('activity list B', await oldActivityList(TENANT_B, {}, 1, 20), rows);
  });

  const filterCases: Array<[string, ActivityQuery, string[]]> = [
    ['filter actorUserId user-1', { actorUserId: 'user-1' }, ['al-a-002', 'al-a-001']],
    ['filter actorUserId corrupt B actor in A', { actorUserId: 'user-b-001' }, ['al-a-006']],
    ['filter actorUserId unknown', { actorUserId: 'nope' }, []],
    ['filter category orders', { category: 'orders' }, ['al-a-002', 'al-a-001', 'al-a-005']],
    ['filter category system (null actor)', { category: 'system' }, ['al-a-004']],
    ['filter entityType Order', { entityType: 'Order' }, ['al-a-002', 'al-a-001', 'al-a-005']],
    ['filter entityType LandingPage corrupt ref', { entityType: 'LandingPage' }, ['al-a-006']],
    ['filter combined actor+category', { actorUserId: 'user-2', category: 'orders' }, ['al-a-005']],
    ['filter combined no match', { actorUserId: 'user-1', category: 'products' }, []],
    ['filter empty strings = no filter', { actorUserId: '', category: '', entityType: '' },
      ['al-a-006', 'al-a-004', 'al-a-002', 'al-a-001', 'al-a-003', 'al-a-005']],
    ['from inclusive boundary = tie day', { from: T('2026-02-03') },
      ['al-a-006', 'al-a-004', 'al-a-002', 'al-a-001']],
    ['to inclusive boundary = tie day', { to: T('2026-02-03') },
      ['al-a-002', 'al-a-001', 'al-a-003', 'al-a-005']],
    ['from+to same instant (tie pair)', { from: T('2026-02-03'), to: T('2026-02-03') },
      ['al-a-002', 'al-a-001']],
    ['from after to = empty', { from: T('2026-02-04'), to: T('2026-02-02') }, []],
    ['from with +06:00 offset = same instant', { from: '2026-02-03T16:00:00.000+06:00' },
      ['al-a-006', 'al-a-004', 'al-a-002', 'al-a-001']],
  ];
  it.each(filterCases)('%s', async (label, query, ids) => {
    const rows = await activity.list(TENANT_A, query, 1, 20);
    expect(rows.items.map((r) => r.id)).toEqual(ids);
    expect(rows.total).toBe(ids.length);
    assertZeroDiff(label, await oldActivityList(TENANT_A, query, 1, 20), rows);
  });

  const searchCases: Array<[string, string, string, string[]]> = [
    ['search Bangla summary', TENANT_A, 'অর্ডার আপডেট', ['al-a-001']],
    ['search Bangla actor name', TENANT_A, 'রহিম', ['al-a-002', 'al-a-001']],
    ['search actor email case-insensitive', TENANT_A, 'RAHIM@EXAMPLE', ['al-a-002', 'al-a-001']],
    ['search entity label Bangla', TENANT_A, '#১০০১', ['al-a-001']],
    ['search entity id', TENANT_A, 'ord-a-9', ['al-a-005']],
    ['search action case-insensitive', TENANT_A, 'ORDER.UPDATE', ['al-a-001']],
    ['search literal 100%', TENANT_A, '100%', ['al-a-003']],
    ['search literal 100%_x underscore', TENANT_A, '100%_x', ['al-a-003']],
    ['search literal backslash', TENANT_A, '\\', ['al-a-003']],
    ['search trimmed', TENANT_A, '  রহিম  ', ['al-a-002', 'al-a-001']],
    ['search empty = no filter', TENANT_A, '',
      ['al-a-006', 'al-a-004', 'al-a-002', 'al-a-001', 'al-a-003', 'al-a-005']],
    ['search whitespace-only = no filter', TENANT_A, '   ',
      ['al-a-006', 'al-a-004', 'al-a-002', 'al-a-001', 'al-a-003', 'al-a-005']],
    ['search no match', TENANT_A, 'nope-xyz', []],
    // B's summary/label are identical strings; A search must not see B.
    ['search B own Bangla summary', TENANT_B, 'অর্ডার আপডেট', ['al-b-001']],
  ];
  it.each(searchCases)('%s', async (label, tenantId, search, ids) => {
    const rows = await activity.list(tenantId, { search }, 1, 20);
    expect(rows.items.map((r) => r.id)).toEqual(ids);
    expect(rows.total).toBe(ids.length);
    assertZeroDiff(label, await oldActivityList(tenantId, { search }, 1, 20), rows);
  });

  it('invalid from/to date errors on both paths (never match-all)', async () => {
    await expect(activity.list(TENANT_A, { from: 'not-a-date' }, 1, 20))
      .rejects.toThrow(RangeError);
    await expect(oldActivityList(TENANT_A, { from: 'not-a-date' }, 1, 20))
      .rejects.toThrow(RangeError);
    await expect(activity.list(TENANT_A, { to: 'not-a-date' }, 1, 20))
      .rejects.toThrow(RangeError);
  });

  it('metadata JSONB + null fields identical', async () => {
    const byId = new Map(
      (await activity.list(TENANT_A, {}, 1, 20)).items.map((r) => [r.id, r]),
    );
    expect(byId.get('al-a-001')?.metadata)
      .toEqual({ field: 'status', from: 'pending', to: 'confirmed' });
    expect(byId.get('al-a-001')?.statusCode).toBe(200);
    expect(byId.get('al-a-001')?.createdAt).toBeInstanceOf(Date);
    expect(byId.get('al-a-002')?.metadata).toBeNull(); // SQL NULL
    expect(byId.get('al-a-003')?.metadata).toEqual({});
    expect(byId.get('al-a-004')?.metadata).toBeNull(); // JSON null
    expect(byId.get('al-a-004')?.actorUserId).toBeNull();
    expect(byId.get('al-a-004')?.actorEmail).toBeNull();
    expect(byId.get('al-a-004')?.statusCode).toBeNull();
    expect(byId.get('al-a-004')?.ipAddress).toBeNull();
    expect(byId.get('al-a-005')?.metadata).toEqual(['retry', 2]);
    expect(byId.get('al-a-006')?.metadata).toBe('legacy-meta');
    // Corrupt references pass through as stored ids, never resolved.
    expect(byId.get('al-a-006')?.actorUserId).toBe('user-b-001');
    expect(byId.get('al-a-006')?.entityId).toBe('lp-b-001');
    expect(byId.get('al-a-006')?.tenantId).toBe(TENANT_A);
  });

  it('actors A (count desc, group-key tiebreak, null actor excluded, same-id variants split)', async () => {
    const rows = await activity.actors(TENANT_A);
    expect(rows).toEqual([
      { userId: 'user-1', name: 'রহিম', email: 'rahim@example.test', count: 2 },
      { userId: 'user-2', name: 'Karim', email: 'karim@example.test', count: 1 },
      { userId: 'user-2', name: 'Karim Uddin', email: null, count: 1 },
      { userId: 'user-b-001', name: 'B Actor', email: 'b@example.test', count: 1 },
    ]);
    assertZeroDiff('activity actors A', await oldActivityActors(TENANT_A), rows);
  });

  it('actors B (user-1 is a different person there; no A merge)', async () => {
    const rows = await activity.actors(TENANT_B);
    expect(rows).toEqual([
      { userId: 'user-1', name: 'B Rahim', email: 'b-rahim@example.test', count: 1 },
      { userId: 'user-b-001', name: 'B Actor', email: 'b@example.test', count: 1 },
    ]);
    assertZeroDiff('activity actors B', await oldActivityActors(TENANT_B), rows);
    assertZeroDiff(
      'activity actors C empty',
      await oldActivityActors(TENANT_C),
      await activity.actors(TENANT_C),
    );
    expect(await activity.actors(TENANT_C)).toEqual([]);
  });

  it('categories A (count desc, category tiebreak) + B + C empty', async () => {
    const rows = await activity.categories(TENANT_A);
    expect(rows).toEqual([
      { category: 'orders', count: 3 },
      { category: 'products', count: 1 },
      { category: 'settings', count: 1 },
      { category: 'system', count: 1 },
    ]);
    assertZeroDiff('activity categories A', await oldActivityCategories(TENANT_A), rows);
    const b = await activity.categories(TENANT_B);
    expect(b).toEqual([{ category: 'orders', count: 2 }]);
    assertZeroDiff('activity categories B', await oldActivityCategories(TENANT_B), b);
    expect(await activity.categories(TENANT_C)).toEqual([]);
    assertZeroDiff(
      'activity categories C empty',
      await oldActivityCategories(TENANT_C),
      await activity.categories(TENANT_C),
    );
  });
});

describe('block-settings golden equivalence', () => {
  it('findSingleton A (object payload, non-singleton row ignored)', async () => {
    const row = await blockSettings.findSingleton(TENANT_A);
    expect(row?.tenantId).toBe(TENANT_A);
    expect(row?.id).toBe('singleton');
    expect(row?.data).toEqual({
      blockedPhones: ['+8801000000000'],
      message: 'দুঃখিত, অর্ডার করা যাবে না',
      nested: { enabled: true, limit: 3 },
    });
    assertZeroDiff('block singleton A', await oldBlockFindSingleton(TENANT_A), row);
  });

  it('findSingleton B (legacy array payload, own row not A)', async () => {
    const row = await blockSettings.findSingleton(TENANT_B);
    expect(row?.tenantId).toBe(TENANT_B);
    expect(row?.data).toEqual(['legacy-block-list', null]);
    assertZeroDiff('block singleton B', await oldBlockFindSingleton(TENANT_B), row);
  });

  it('findSingleton C (only a non-singleton row) = null, never A/B row', async () => {
    expect(await blockSettings.findSingleton(TENANT_C)).toBeNull();
    assertZeroDiff('block singleton C null', await oldBlockFindSingleton(TENANT_C), null);
  });
});

describe('landing-pages golden equivalence', () => {
  it('list A page1 (updatedAt tie id DESC) + page2 + beyond', async () => {
    const page1 = await landing.list(TENANT_A, 1, 3);
    expect(page1.data.map((r) => r.id)).toEqual(['lp-a-002', 'lp-a-003', 'lp-a-001']);
    expect(page1.meta).toEqual({ total: 4, page: 1, perPage: 3, totalPages: 2 });
    assertZeroDiff('landing list A p1', await oldLandingList(TENANT_A, 1, 3), page1);
    const page2 = await landing.list(TENANT_A, 2, 3);
    expect(page2.data.map((r) => r.id)).toEqual(['lp-a-004']);
    assertZeroDiff('landing list A p2', await oldLandingList(TENANT_A, 2, 3), page2);
    assertZeroDiff(
      'landing list A beyond',
      await oldLandingList(TENANT_A, 99, 3),
      await landing.list(TENANT_A, 99, 3),
    );
  });

  it('list B (same slug/title as A, own rows only)', async () => {
    const rows = await landing.list(TENANT_B, 1, 20);
    expect(rows.data.map((r) => r.id)).toEqual(['lp-b-002', 'lp-b-001']);
    assertZeroDiff('landing list B', await oldLandingList(TENANT_B, 1, 20), rows);
  });

  const statusCases: Array<[string, string | undefined, string[]]> = [
    ['status published = active && !draft', 'published', ['lp-a-001']],
    ['status draft = isDraft (incl. active-draft)', 'draft', ['lp-a-002', 'lp-a-004']],
    ['status unpublished = !active && !draft', 'unpublished', ['lp-a-003']],
    ['status unknown = no filter', 'bogus', ['lp-a-002', 'lp-a-003', 'lp-a-001', 'lp-a-004']],
    ['status empty = no filter', '', ['lp-a-002', 'lp-a-003', 'lp-a-001', 'lp-a-004']],
    ['status undefined = no filter', undefined, ['lp-a-002', 'lp-a-003', 'lp-a-001', 'lp-a-004']],
  ];
  it.each(statusCases)('%s', async (label, status, ids) => {
    const rows = await landing.list(TENANT_A, 1, 20, undefined, status);
    expect(rows.data.map((r) => r.id)).toEqual(ids);
    expect(rows.meta.total).toBe(ids.length);
    assertZeroDiff(label, await oldLandingList(TENANT_A, 1, 20, undefined, status), rows);
  });

  const searchCases: Array<[string, string, string[]]> = [
    ['search Bangla title', 'ঈদ', ['lp-a-001']],
    ['search slug case-insensitive', 'EID-OFFER', ['lp-a-001']],
    ['search title word', 'draft', ['lp-a-002', 'lp-a-004']],
    ['search literal 100%', '100%', ['lp-a-003']],
    ['search literal 100%_x underscore', '100%_x', ['lp-a-003']],
    ['search literal backslash', '\\', ['lp-a-003']],
    ['search empty = no filter', '', ['lp-a-002', 'lp-a-003', 'lp-a-001', 'lp-a-004']],
    ['search no match', 'nope-xyz', []],
  ];
  it.each(searchCases)('%s', async (label, search, ids) => {
    const rows = await landing.list(TENANT_A, 1, 20, search);
    expect(rows.data.map((r) => r.id)).toEqual(ids);
    expect(rows.meta.total).toBe(ids.length);
    assertZeroDiff(label, await oldLandingList(TENANT_A, 1, 20, search), rows);
  });

  it('search + status combined', async () => {
    const rows = await landing.list(TENANT_A, 1, 20, 'draft', 'draft');
    expect(rows.data.map((r) => r.id)).toEqual(['lp-a-002', 'lp-a-004']);
    assertZeroDiff(
      'landing search+status',
      await oldLandingList(TENANT_A, 1, 20, 'draft', 'draft'),
      rows,
    );
    const none = await landing.list(TENANT_A, 1, 20, 'ঈদ', 'draft');
    expect(none.data).toEqual([]);
    assertZeroDiff(
      'landing search+status empty',
      await oldLandingList(TENANT_A, 1, 20, 'ঈদ', 'draft'),
      none,
    );
  });

  it('JSONB + null shapes identical (sections/productIds/comboIds/trackingJson)', async () => {
    const byId = new Map(
      (await landing.list(TENANT_A, 1, 20)).data.map((r) => [r.id, r]),
    );
    expect(byId.get('lp-a-001')?.sections)
      .toEqual([{ type: 'hero', heading: 'ঈদ মোবারক' }, { type: 'products' }]);
    expect(byId.get('lp-a-001')?.productIds).toEqual(['prod-a-1', 'prod-a-2']);
    expect(byId.get('lp-a-001')?.comboIds).toEqual([]);
    expect(byId.get('lp-a-001')?.trackingJson)
      .toEqual({ pixel: '123', events: ['ViewContent'] });
    expect(byId.get('lp-a-001')?.publishedAt).toBeInstanceOf(Date);
    expect(byId.get('lp-a-001')?.createdAt).toBeInstanceOf(Date);
    expect(byId.get('lp-a-002')?.sections).toBeNull(); // SQL NULL
    expect(byId.get('lp-a-002')?.productIds).toBeNull(); // JSON null
    expect(byId.get('lp-a-002')?.comboIds).toBe('legacy-combos');
    expect(byId.get('lp-a-002')?.trackingJson).toBeNull();
    expect(byId.get('lp-a-002')?.templateId).toBeNull();
    expect(byId.get('lp-a-002')?.customHtml).toBeNull();
    expect(byId.get('lp-a-002')?.publishedAt).toBeNull();
    expect(byId.get('lp-a-003')?.sections).toEqual({});
    expect(byId.get('lp-a-003')?.trackingJson).toEqual([]);
    // Corrupt templateId passes through as a stored string.
    expect(byId.get('lp-a-003')?.templateId).toBe('tpl-b-only');
    expect(byId.get('lp-a-004')?.sections).toBe('legacy-sections');
  });

  it('findById hit / miss / cross-tenant', async () => {
    assertZeroDiff(
      'landing findById A',
      await oldLandingFindById(TENANT_A, 'lp-a-001'),
      await landing.findById(TENANT_A, 'lp-a-001'),
    );
    expect(await landing.findById(TENANT_A, 'lp-nope')).toBeNull();
    assertZeroDiff('landing findById miss', await oldLandingFindById(TENANT_A, 'lp-nope'), null);
    expect(await landing.findById(TENANT_A, 'lp-b-001')).toBeNull();
    assertZeroDiff('landing findById cross', await oldLandingFindById(TENANT_A, 'lp-b-001'), null);
    expect(await landing.findById(TENANT_B, 'lp-a-001')).toBeNull();
    assertZeroDiff('landing findById cross B->A', await oldLandingFindById(TENANT_B, 'lp-a-001'), null);
  });

  it('findBySlug any status, public shape has no tenantId, miss/cross', async () => {
    for (const slug of ['eid-offer', 'draft-page', 'sale-100', 'active-draft']) {
      assertZeroDiff(
        `landing slug ${slug}`,
        await oldLandingFindBySlug(TENANT_A, slug),
        await landing.findBySlug(TENANT_A, slug),
      );
    }
    const published = await landing.findBySlug(TENANT_A, 'eid-offer');
    expect(published?.id).toBe('lp-a-001');
    expect(published).not.toHaveProperty('tenantId');
    expect((await landing.findBySlug(TENANT_A, 'draft-page'))?.isDraft).toBe(true);
    expect(await landing.findBySlug(TENANT_A, 'nope')).toBeNull();
    assertZeroDiff('landing slug miss', await oldLandingFindBySlug(TENANT_A, 'nope'), null);
    expect(await landing.findBySlug(TENANT_A, 'b-only-draft')).toBeNull();
    assertZeroDiff('landing slug cross', await oldLandingFindBySlug(TENANT_A, 'b-only-draft'), null);
    // Same slug in B resolves to B's own page, never A's.
    const bOwn = await landing.findBySlug(TENANT_B, 'eid-offer');
    expect(bOwn?.id).toBe('lp-b-001');
    assertZeroDiff('landing slug B own', await oldLandingFindBySlug(TENANT_B, 'eid-offer'), bOwn);
  });

  it('findPublishedBySlug only active && !draft; draft/unpublished/active-draft/cross = null', async () => {
    const hit = await landing.findPublishedBySlug(TENANT_A, 'eid-offer');
    expect(hit?.id).toBe('lp-a-001');
    expect(hit).not.toHaveProperty('tenantId');
    assertZeroDiff(
      'landing published slug A',
      await oldLandingFindPublishedBySlug(TENANT_A, 'eid-offer'),
      hit,
    );
    for (const slug of ['draft-page', 'sale-100', 'active-draft', 'nope', 'b-only-draft']) {
      expect(await landing.findPublishedBySlug(TENANT_A, slug)).toBeNull();
      assertZeroDiff(
        `landing published slug null ${slug}`,
        await oldLandingFindPublishedBySlug(TENANT_A, slug),
        null,
      );
    }
    const bOwn = await landing.findPublishedBySlug(TENANT_B, 'eid-offer');
    expect(bOwn?.id).toBe('lp-b-001');
    assertZeroDiff(
      'landing published slug B own',
      await oldLandingFindPublishedBySlug(TENANT_B, 'eid-offer'),
      bOwn,
    );
  });
});

describe('sales-channel golden equivalence (SourcePlatform global, SystemSetting tenant)', () => {
  it('listAll identical for A, B and C (global registry, disabled excluded, sort ties)', async () => {
    const a = await salesChannel.listAll(TENANT_A);
    expect(a.map((r) => r.slug)).toEqual([
      'chatgpt', 'facebook', 'google', 'legacy', 'tiktok', 'whatsapp', 'bangla',
    ]);
    assertZeroDiff('platforms listAll A', await oldPlatformsListAll(TENANT_A), a);
    const b = await salesChannel.listAll(TENANT_B);
    assertZeroDiff('platforms listAll B vs old', await oldPlatformsListAll(TENANT_B), b);
    assertZeroDiff('platforms listAll A vs B identical', a, b);
    const c = await salesChannel.listAll(TENANT_C);
    assertZeroDiff('platforms listAll A vs C identical', a, c);
    expect(a.some((r) => r.slug === 'disabled-one')).toBe(false);
    expect(a.every((r) => r.enabled)).toBe(true);
  });

  it('capabilities text[]: order, empty, NULL -> [], duplicates, Bangla displayName', async () => {
    const bySlug = new Map(
      (await salesChannel.listAll(TENANT_A)).map((r) => [r.slug, r]),
    );
    expect(bySlug.get('facebook')?.capabilities)
      .toEqual(['MARKETING_SOURCE', 'MESSAGING', 'SOCIAL']);
    expect(bySlug.get('tiktok')?.capabilities).toEqual([]);
    expect(bySlug.get('legacy')?.capabilities).toEqual([]); // NULL column
    expect(bySlug.get('whatsapp')?.capabilities).toEqual(['MESSAGING', 'MESSAGING']);
    expect(bySlug.get('bangla')?.displayName).toBe('বাংলা চ্যানেল');
  });

  const capabilityCases: Array<[SourceCapability, string[]]> = [
    ['MARKETING_SOURCE', ['chatgpt', 'facebook', 'google']],
    ['MESSAGING', ['facebook', 'whatsapp']],
    ['SOCIAL', ['facebook', 'bangla']],
    ['AD_PLATFORM', ['google']],
    ['AI_ASSISTANT', ['chatgpt']],
  ];
  it.each(capabilityCases)(
    'listByCapability %s identical both tenants',
    async (capability, slugs) => {
      const a = await salesChannel.listByCapability(TENANT_A, capability);
      expect(a.map((r) => r.slug)).toEqual(slugs);
      assertZeroDiff(
        `platforms capability ${capability} A`,
        await oldPlatformsListByCapability(TENANT_A, capability),
        a,
      );
      const b = await salesChannel.listByCapability(TENANT_B, capability);
      assertZeroDiff(`platforms capability ${capability} A vs B`, a, b);
      assertZeroDiff(
        `platforms capability ${capability} B vs old`,
        await oldPlatformsListByCapability(TENANT_B, capability),
        b,
      );
    },
  );

  it('slugSet enabled-only, identical both tenants (sorted compare)', async () => {
    const a = [...(await salesChannel.slugSet(TENANT_A))].sort();
    expect(a).toEqual([
      'bangla', 'chatgpt', 'facebook', 'google', 'legacy', 'tiktok', 'whatsapp',
    ]);
    assertZeroDiff('platforms slugSet A', await oldPlatformsSlugSet(TENANT_A), a);
    const b = [...(await salesChannel.slugSet(TENANT_B))].sort();
    assertZeroDiff('platforms slugSet A vs B identical', a, b);
    assertZeroDiff('platforms slugSet B vs old', await oldPlatformsSlugSet(TENANT_B), b);
    expect((await salesChannel.slugSet(TENANT_A)).has('disabled-one')).toBe(false);
  });

  it('capabilitiesFor hit / empty / NULL->[] / duplicates / disabled+unknown = null, both tenants', async () => {
    const cases: Array<[string, string[] | null]> = [
      ['facebook', ['MARKETING_SOURCE', 'MESSAGING', 'SOCIAL']],
      ['tiktok', []],
      ['legacy', []],
      ['whatsapp', ['MESSAGING', 'MESSAGING']],
      ['disabled-one', null],
      ['nope', null],
    ];
    for (const [slug, expected] of cases) {
      const a = await salesChannel.capabilitiesFor(TENANT_A, slug);
      expect(a).toEqual(expected);
      assertZeroDiff(
        `platforms capabilitiesFor ${slug} A`,
        await oldPlatformsCapabilitiesFor(TENANT_A, slug),
        a,
      );
      const b = await salesChannel.capabilitiesFor(TENANT_B, slug);
      assertZeroDiff(`platforms capabilitiesFor ${slug} A vs B`, a, b);
    }
  });

  it('findStorefrontUrl A/B own value, C (no such key) = null', async () => {
    expect(await salesChannel.findStorefrontUrl(TENANT_A)).toBe('https://a.example.test');
    assertZeroDiff(
      'storefront url A',
      await oldFindStorefrontUrl(TENANT_A),
      await salesChannel.findStorefrontUrl(TENANT_A),
    );
    expect(await salesChannel.findStorefrontUrl(TENANT_B)).toBe('https://b.example.test');
    assertZeroDiff(
      'storefront url B',
      await oldFindStorefrontUrl(TENANT_B),
      await salesChannel.findStorefrontUrl(TENANT_B),
    );
    expect(await salesChannel.findStorefrontUrl(TENANT_C)).toBeNull();
    assertZeroDiff('storefront url C null', await oldFindStorefrontUrl(TENANT_C), null);
  });
});

describe('packet-6 tenant isolation (real RLS, ecomate_app NOBYPASSRLS)', () => {
  it('tenant lists contain no tenant B rows (activity + landing, as A)', async () => {
    const lists = [
      (await activity.list(TENANT_A, {}, 1, 20)).items,
      (await landing.list(TENANT_A, 1, 20)).data,
    ];
    for (const rows of lists) {
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.tenantId === TENANT_A)).toBe(true);
      expect(rows.some((r) => r.id.includes('-b-'))).toBe(false);
    }
    expect((await blockSettings.findSingleton(TENANT_A))?.tenantId).toBe(TENANT_A);
    expect(await salesChannel.findStorefrontUrl(TENANT_A))
      .not.toBe(await salesChannel.findStorefrontUrl(TENANT_B));
  });

  it('no GUC: raw ecomate_app sees 0 rows in tenant tables, full SourcePlatform registry', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      for (const t of TENANT_TABLES) {
        const r = await client.query(`SELECT count(*)::int AS c FROM "${t}"`);
        expect({ table: t, count: r.rows[0].c }).toEqual({ table: t, count: 0 });
      }
      // Global table: no policy reads the GUC, so no-GUC sees all 8
      // rows (7 enabled + 1 disabled) — Prisma parity, not a leak.
      const sp = await client.query(
        'SELECT count(*)::int AS c FROM "SourcePlatform"',
      );
      expect(sp.rows[0].c).toBe(8);
    } finally {
      await client.end();
    }
  });

  it('catalog: RLS enabled+forced + policy on tenant tables; SourcePlatform global (no RLS, no policy, no tenant_id)', async () => {
    const client = new Client({ connectionString: golden.ownerUrl });
    await client.connect();
    try {
      const r = await client.query(
        `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
                pg_get_userbyid(c.relowner) AS owner
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])
         ORDER BY c.relname`,
        [[...TENANT_TABLES, 'SourcePlatform']],
      );
      expect(r.rows).toHaveLength(TENANT_TABLES.length + 1);
      for (const row of r.rows) {
        if (row.relname === 'SourcePlatform') {
          expect(row).toMatchObject({
            relrowsecurity: false, relforcerowsecurity: false,
            owner: 'ecomate_owner',
          });
        } else {
          expect(row).toMatchObject({
            relrowsecurity: true, relforcerowsecurity: true,
            owner: 'ecomate_owner',
          });
        }
      }
      const pol = await client.query(
        `SELECT tablename FROM pg_policies
         WHERE policyname = 'tenant_isolation' AND tablename = ANY($1::text[])`,
        [[...TENANT_TABLES, 'SourcePlatform']],
      );
      expect(pol.rowCount).toBe(TENANT_TABLES.length);
      expect(pol.rows.some((row) => row.tablename === 'SourcePlatform')).toBe(false);
      const cols = await client.query(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'SourcePlatform'`,
      );
      expect(cols.rows.map((row) => row.column_name)).not.toContain('tenant_id');
    } finally {
      await client.end();
    }
  });

  it('FORCE RLS: owner without GUC sees 0 tenant rows, with GUC A sees A only; registry always full', async () => {
    const client = new Client({ connectionString: golden.ownerUrl });
    await client.connect();
    try {
      expect((await client.query('SELECT id FROM "AdminActivityLog"')).rowCount).toBe(0);
      expect((await client.query('SELECT id FROM "LandingPage"')).rowCount).toBe(0);
      expect((await client.query('SELECT id FROM "BlockSettings"')).rowCount).toBe(0);
      expect((await client.query('SELECT key FROM "SystemSetting"')).rowCount).toBe(0);
      expect((await client.query('SELECT slug FROM "SourcePlatform"')).rowCount).toBe(8);
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [TENANT_A]);
      expect((await client.query('SELECT id FROM "AdminActivityLog"')).rowCount).toBe(6);
      expect((await client.query('SELECT id FROM "LandingPage"')).rowCount).toBe(4);
      expect((await client.query('SELECT id FROM "BlockSettings"')).rowCount).toBe(2);
      expect((await client.query('SELECT key FROM "SystemSetting"')).rowCount).toBe(2);
      expect((await client.query('SELECT slug FROM "SourcePlatform"')).rowCount).toBe(8);
      await client.query('COMMIT');
    } finally {
      await client.end();
    }
  });

  it('cross-tenant insert: explicit tenant_id=B under GUC A overwritten to A by guard', async () => {
    const inserted = await db.withTenant(TENANT_A, (tx) =>
      tx.query<{ tenant_id: string }>(
        `INSERT INTO "LandingPage" (tenant_id, id, title, slug, "updatedAt")
         VALUES ($1, 'lp-cross-001', 'Cross', 'cross-page', now())
         RETURNING tenant_id`,
        [TENANT_B],
      ),
    );
    expect(inserted[0].tenant_id).toBe(TENANT_A);
    expect(await landing.findById(TENANT_B, 'lp-cross-001')).toBeNull();
    expect(await landing.findBySlug(TENANT_B, 'cross-page')).toBeNull();
    await db.withTenant(TENANT_A, (tx) =>
      tx.query(`DELETE FROM "LandingPage" WHERE id = 'lp-cross-001'`),
    );
  });

  it('insert with no GUC rejected by guard trigger (tenant tables)', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      await expect(
        client.query(
          `INSERT INTO "AdminActivityLog" (id, "actorName", action, category, summary)
           VALUES ('al-noguc-001', 'No GUC', 'x.y', 'system', 'nope')`,
        ),
      ).rejects.toThrow(/tenant context missing/);
      await expect(
        client.query(
          `INSERT INTO "SystemSetting" (key, value, "updatedAt")
           VALUES ('storefront_url', 'https://evil.example.test', now())`,
        ),
      ).rejects.toThrow(/tenant context missing/);
    } finally {
      await client.end();
    }
  });

  it('cross-tenant UPDATE/DELETE affect 0 rows (landing + block singleton + system setting + activity)', async () => {
    const updated = await db.withTenant(TENANT_A, (tx) =>
      tx.query<{ id: string }>(
        `UPDATE "LandingPage" SET title = 'Hijacked' WHERE id = 'lp-b-001' RETURNING id`,
      ),
    );
    expect(updated).toHaveLength(0);
    const deletedBlock = await db.withTenant(TENANT_A, (tx) =>
      tx.query<{ id: string }>(
        `DELETE FROM "BlockSettings" WHERE id = 'singleton' AND tenant_id = $1 RETURNING id`,
        [TENANT_B],
      ),
    );
    expect(deletedBlock).toHaveLength(0);
    const updatedSetting = await db.withTenant(TENANT_A, (tx) =>
      tx.query<{ key: string }>(
        `UPDATE "SystemSetting" SET value = 'https://evil.example.test'
         WHERE key = 'storefront_url' AND tenant_id = $1 RETURNING key`,
        [TENANT_B],
      ),
    );
    expect(updatedSetting).toHaveLength(0);
    const deletedLog = await db.withTenant(TENANT_A, (tx) =>
      tx.query<{ id: string }>(
        `DELETE FROM "AdminActivityLog" WHERE id = 'al-b-001' RETURNING id`,
      ),
    );
    expect(deletedLog).toHaveLength(0);
    expect((await landing.findById(TENANT_B, 'lp-b-001'))?.title).toBe('ঈদ অফার');
    expect((await blockSettings.findSingleton(TENANT_B))?.data)
      .toEqual(['legacy-block-list', null]);
    expect(await salesChannel.findStorefrontUrl(TENANT_B)).toBe('https://b.example.test');
    expect((await activity.list(TENANT_B, {}, 1, 20)).total).toBe(2);
  });
});
