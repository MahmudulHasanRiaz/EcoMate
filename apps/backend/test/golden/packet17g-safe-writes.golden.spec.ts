import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Decimal } from '../../src/database/shared-types';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { NotificationsDrizzleRepository } from '../../src/notifications/notifications-drizzle.repository';
import { BlockSettingsDrizzleRepository } from '../../src/block-settings/block-settings-drizzle.repository';
import { LandingPagesDrizzleRepository } from '../../src/landing-pages/landing-pages-drizzle.repository';
import { CampaignsDrizzleRepository } from '../../src/campaigns/campaigns-drizzle.repository';
import { CombosDrizzleRepository } from '../../src/combos/combos-drizzle.repository';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation + rollback, packet17-G (DEC-22):
 * write closures notifications.writes / block-settings.writes /
 * landing-pages.writes / campaigns.writes / combos.writes (flags
 * OFF; repositories exercised directly, selection is unit-spec
 * territory). Real PrismaClient per tenant (adapter-pg, tenant GUC
 * via pool options, RLS alone, exact service data/include shapes)
 * vs repository in the other tenant, normalized zero-diff.
 *
 * Exclusions pinned Prisma (not exercised here): notification
 * send/dispatch, campaign send/sendTest, combo stock validation +
 * media sync/detach. Combo prices: Decimal pass-through exactness
 * asserted ('1200.50' scale), no arithmetic in the closure.
 * Schema mirrors prisma/schema.prisma for touched tables (types/
 * defaults/uniques/FK actions/enum); Category/Product/Variant
 * carry the columns the combo create include selects. RLS FORCE +
 * tenant_isolation + guard trigger mirror migration 0002.
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TABLES = [
  'NotificationSetting',
  'BlockSettings',
  'LandingPage',
  'EmailTemplate',
  'EmailCampaign',
  'Combo',
  'ComboItem',
  'Category',
  'Product',
  'ProductVariant',
];
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const STAMPS =
  `"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, ` +
  `"updatedAt" TIMESTAMP(3) NOT NULL`;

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

CREATE TABLE "NotificationSetting" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "channel" TEXT NOT NULL,
  "type" TEXT NOT NULL, "enabled" BOOLEAN NOT NULL DEFAULT true,
  "config" JSONB DEFAULT '{}', ${STAMPS},
  CONSTRAINT "NotificationSetting_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "NotificationSetting_tenant_id_channel_type_key"
  ON "NotificationSetting"("tenant_id", "channel", "type");

CREATE TABLE "BlockSettings" (
  ${TENANT_COL}, "id" TEXT NOT NULL DEFAULT 'singleton',
  "data" JSONB NOT NULL,
  CONSTRAINT "BlockSettings_pkey" PRIMARY KEY ("tenant_id", "id")
);

CREATE TABLE "LandingPage" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "title" TEXT NOT NULL,
  "slug" TEXT NOT NULL, "pageType" TEXT NOT NULL DEFAULT 'template',
  "templateId" TEXT, "sections" JSONB DEFAULT '[]',
  "customHtml" TEXT, "customCss" TEXT, "customJs" TEXT,
  "productIds" JSONB DEFAULT '[]', "comboIds" JSONB DEFAULT '[]',
  "trackingJson" JSONB DEFAULT '{}',
  "isActive" BOOLEAN NOT NULL DEFAULT false,
  "isDraft" BOOLEAN NOT NULL DEFAULT true,
  "publishedAt" TIMESTAMP(3), ${STAMPS},
  CONSTRAINT "LandingPage_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "LandingPage_tenant_id_slug_key"
  ON "LandingPage"("tenant_id", "slug");

CREATE TABLE "EmailTemplate" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "name" TEXT NOT NULL,
  "subject" TEXT NOT NULL, "body" TEXT NOT NULL,
  "variables" JSONB DEFAULT '[]',
  "isActive" BOOLEAN NOT NULL DEFAULT true, ${STAMPS},
  CONSTRAINT "EmailTemplate_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "EmailTemplate_tenant_id_name_key"
  ON "EmailTemplate"("tenant_id", "name");

CREATE TYPE "CampaignStatus" AS ENUM
  ('draft','scheduled','sending','sent','cancelled');
CREATE TABLE "EmailCampaign" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "name" TEXT NOT NULL,
  "subject" TEXT NOT NULL, "templateId" TEXT, "content" TEXT,
  "recipients" JSONB DEFAULT '[]', "segmentFilter" JSONB DEFAULT '{}',
  "scheduledAt" TIMESTAMP(3), "sentAt" TIMESTAMP(3),
  "status" "CampaignStatus" NOT NULL DEFAULT 'draft',
  "totalSent" INTEGER NOT NULL DEFAULT 0,
  "totalFailed" INTEGER NOT NULL DEFAULT 0,
  "createdBy" TEXT, ${STAMPS},
  CONSTRAINT "EmailCampaign_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "EmailCampaign_templateId_fkey" FOREIGN KEY ("templateId")
    REFERENCES "EmailTemplate"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE TABLE "Category" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL, "parentId" TEXT, "image" TEXT,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "showInMenu" BOOLEAN NOT NULL DEFAULT true,
  "menuSortOrder" INTEGER NOT NULL DEFAULT 0,
  "isActive" BOOLEAN NOT NULL DEFAULT true, ${STAMPS},
  "sizeChartId" TEXT,
  CONSTRAINT "Category_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Category_tenant_id_slug_key"
  ON "Category"("tenant_id", "slug");

CREATE TABLE "Product" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL, "images" JSONB DEFAULT '[]',
  "basePrice" DECIMAL(10,2) NOT NULL,
  CONSTRAINT "Product_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "ProductVariant" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "sku" TEXT NOT NULL,
  "price" DECIMAL(10,2), "productId" TEXT,
  CONSTRAINT "ProductVariant_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Combo" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL, "description" TEXT, "shortDesc" TEXT,
  "basePrice" DECIMAL(10,2) NOT NULL, "salePrice" DECIMAL(10,2),
  "image" TEXT, "images" JSONB DEFAULT '[]', "categoryId" TEXT,
  "tags" JSONB DEFAULT '[]', "seoMeta" JSONB DEFAULT '{}',
  "isFeatured" BOOLEAN NOT NULL DEFAULT false,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "manageStock" BOOLEAN NOT NULL DEFAULT false,
  "stock" INTEGER NOT NULL DEFAULT 0,
  "startDate" TIMESTAMP(3), "endDate" TIMESTAMP(3), ${STAMPS},
  "reservedStock" INTEGER NOT NULL DEFAULT 0, "warehouseId" TEXT,
  CONSTRAINT "Combo_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Combo_categoryId_fkey" FOREIGN KEY ("categoryId")
    REFERENCES "Category"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "Combo_tenant_id_slug_key"
  ON "Combo"("tenant_id", "slug");

CREATE TABLE "ComboItem" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "comboId" TEXT NOT NULL,
  "productId" TEXT NOT NULL, "variantId" TEXT,
  "quantity" INTEGER NOT NULL DEFAULT 1, "price" DECIMAL(10,2),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ComboItem_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ComboItem_comboId_fkey" FOREIGN KEY ("comboId")
    REFERENCES "Combo"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ComboItem_productId_fkey" FOREIGN KEY ("productId")
    REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ComboItem_variantId_fkey" FOREIGN KEY ("variantId")
    REFERENCES "ProductVariant"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "ComboItem_comboId_productId_variantId_key"
  ON "ComboItem"("comboId", "productId", "variantId");

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[${TABLES.map((t) => `'${t}'`).join(',')}] LOOP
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
let notifications: NotificationsDrizzleRepository;
let blockSettings: BlockSettingsDrizzleRepository;
let landing: LandingPagesDrizzleRepository;
let campaigns: CampaignsDrizzleRepository;
let combos: CombosDrizzleRepository;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaB: any;
const pools: Pool[] = [];
const W = '2026-02-01 10:00:00';

async function seed(
  tenantId: string,
  table: string,
  rows: Record<string, unknown>[],
): Promise<void> {
  await db.withTenant(tenantId, async (tx) => {
    for (const row of rows) {
      const cols = Object.keys(row);
      await tx.query(
        `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) ` +
          `VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
        cols.map((c) => {
          const v = row[c];
          return v !== null && typeof v === 'object' && !(v instanceof Date)
            ? JSON.stringify(v)
            : v;
        }),
      );
    }
  });
}

/** Strip identity/timestamps; Decimal -> exact text; id remap. */
function normalized(value: unknown, remap: Record<string, string> = {}): unknown {
  if (Decimal.isDecimal(value)) return `dec:${value.toString()}`;
  if (value instanceof Date) return 'DATE';
  if (Array.isArray(value)) return value.map((v) => normalized(v, remap));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (['tenantId', 'id', 'comboId', 'createdAt', 'updatedAt'].includes(k)) continue;
      out[k] =
        typeof v === 'string' && remap[v] ? remap[v] : normalized(v, remap);
    }
    return out;
  }
  return value;
}
const codeOf = (err: unknown) => (err as { code?: string })?.code;

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(`[golden-packet17g] mode=${golden.mode} server=${golden.serverVersion}`);
  const owner = new Client({ connectionString: golden.ownerUrl });
  try {
    await owner.connect();
    await owner.query(SCHEMA_SQL);
  } finally {
    await owner.end().catch(() => undefined);
  }
  const config: DatabaseConfig = {
    enabled: true,
    connectionString: golden.appUrl,
    poolMax: 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000,
    lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-golden-packet17g',
  };
  db = new DatabaseService({ config });
  notifications = new NotificationsDrizzleRepository(db);
  blockSettings = new BlockSettingsDrizzleRepository(db);
  landing = new LandingPagesDrizzleRepository(db);
  campaigns = new CampaignsDrizzleRepository(db);
  combos = new CombosDrizzleRepository(db);

  // Same slug/name traps in both tenants; combo catalogue per tenant.
  for (const [tenant, sfx] of [
    [TENANT_A, 'a'],
    [TENANT_B, 'b'],
  ] as const) {
    await seed(tenant, 'Category', [
      {
        id: `cat-${sfx}-1`, name: 'Panjabi', slug: 'panjabi', parentId: null,
        image: null, sortOrder: 1, showInMenu: true, menuSortOrder: 0,
        isActive: true, createdAt: W, updatedAt: W, sizeChartId: null,
      },
    ]);
    await seed(tenant, 'Product', [
      {
        id: `prod-${sfx}-1`, name: 'সুতি পাঞ্জাবি', slug: 'suti-panjabi',
        images: ['/img/p.jpg'], basePrice: '900.00',
      },
    ]);
    await seed(tenant, 'ProductVariant', [
      { id: `var-${sfx}-1`, sku: 'PNJ-M', price: '950.00', productId: `prod-${sfx}-1` },
    ]);
  }
  const mkPrisma = (tenantId: string) => {
    const pool = new Pool({
      connectionString: golden.appUrl,
      options: `-c app.tenant_id=${tenantId}`,
      max: 2,
    });
    pool.on('error', () => undefined);
    pools.push(pool);
    return new PrismaClient({ adapter: new PrismaPg(pool) });
  };
  prismaA = mkPrisma(TENANT_A);
  prismaB = mkPrisma(TENANT_B);
}, 120_000);

afterAll(async () => {
  await prismaA?.$disconnect().catch(() => undefined);
  await prismaB?.$disconnect().catch(() => undefined);
  for (const pool of pools) await pool.end().catch(() => undefined);
  await db?.onModuleDestroy();
  await golden?.stop();
});

describe('packet17g golden posture', () => {
  it('RLS forced + policy on all tables; no-GUC raw read sees 0', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      const policies = await client.query(
        `SELECT tablename FROM pg_policies
         WHERE policyname = 'tenant_isolation' AND tablename = ANY($1::text[])`,
        [TABLES],
      );
      expect(policies.rows).toHaveLength(TABLES.length);
      const forced = await client.query(
        `SELECT relname FROM pg_class
         WHERE relforcerowsecurity AND relname = ANY($1::text[])`,
        [TABLES],
      );
      expect(forced.rows).toHaveLength(TABLES.length);
      const none = await client.query(
        `SELECT count(*)::text AS n FROM "Combo"`,
      );
      expect(none.rows[0].n).toBe('0');
    } finally {
      await client.end().catch(() => undefined);
    }
  });
});

describe('notifications.writes golden', () => {
  it('upsert create equivalence Prisma A vs repo B; update leg provided-only', async () => {
    const dto = { channel: 'email', type: 'order_placed', enabled: false, config: { from: 's@x.y' } };
    const viaPrisma = await prismaA.notificationSetting.upsert({
      where: {
        tenantId_channel_type: { tenantId: TENANT_A, channel: dto.channel, type: dto.type },
      },
      create: dto,
      update: dto,
    });
    const viaRepo = await notifications.upsertSetting(TENANT_B, dto);
    expect(viaRepo.createdAt.getTime()).toBe(viaRepo.updatedAt.getTime());
    assertZeroDiff('notification upsert create', normalized(viaPrisma), normalized(viaRepo));

    // Update leg: config only -> enabled stays false, id/createdAt stable.
    const updated = await notifications.upsertSetting(TENANT_B, {
      channel: 'email', type: 'order_placed', config: { from: 'new@x.y' },
    });
    expect(updated.id).toBe(viaRepo.id);
    expect(updated.enabled).toBe(false);
    expect(updated.config).toEqual({ from: 'new@x.y' });
    expect(updated.createdAt.getTime()).toBe(viaRepo.createdAt.getTime());
    // Read back through Prisma zero-diff.
    const back = await prismaB.notificationSetting.findFirst({ where: { id: updated.id } });
    assertZeroDiff('notification readback', normalized(updated), normalized(back));
  });

  it('cross-tenant update/remove P2025; unique collision P2002; rollback', async () => {
    const bRow = await notifications.upsertSetting(TENANT_B, {
      channel: 'sms', type: 'otp',
    });
    await expect(
      notifications.updateSetting(TENANT_A, bRow.id, { enabled: true }),
    ).rejects.toMatchObject({ code: 'P2025' });
    await expect(notifications.removeSetting(TENANT_A, bRow.id)).rejects.toMatchObject({
      code: 'P2025',
    });
    const aRow = await notifications.upsertSetting(TENANT_A, {
      channel: 'sms', type: 'otp',
    });
    const aOther = await notifications.upsertSetting(TENANT_A, {
      channel: 'sms', type: 'promo',
    });
    await expect(
      notifications.updateSetting(TENANT_A, aOther.id, { type: 'otp' }),
    ).rejects.toMatchObject({ code: 'P2002' });
    expect(aRow.enabled).toBe(true);
    // Throw inside withTenant rolls the insert back.
    await expect(
      db.withTenant(TENANT_A, async (tx) => {
        await tx.query(
          `INSERT INTO "NotificationSetting" (tenant_id, id, channel, type, "createdAt", "updatedAt")
           VALUES ($1, 'ns-rollback', 'email', 'rollback', now(), now())`,
          [TENANT_A],
        );
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    const gone = await prismaA.notificationSetting.findFirst({
      where: { id: 'ns-rollback' },
    });
    expect(gone).toBeNull();
  });
});

describe('block-settings.writes golden', () => {
  it('updateSettings merge-upsert equivalence + tenant isolation', async () => {
    const merged = { phoneOrderRestriction: { maxOrders: 9 }, autoBlock: { failedLoginThreshold: 7 } };
    const viaPrisma = await prismaA.blockSettings.upsert({
      where: { tenantId_id: { tenantId: TENANT_A, id: 'singleton' } },
      create: { id: 'singleton', data: merged },
      update: { data: merged },
    });
    const viaRepo = await blockSettings.updateSettings(TENANT_B, (stored) => {
      expect(stored).toBeNull();
      return merged;
    });
    assertZeroDiff('block-settings upsert', normalized(viaPrisma), normalized(viaRepo));

    // Existing row: merge callback sees stored; create-if-missing is a no-op read.
    const again = await blockSettings.createSingletonIfMissing(TENANT_B, { other: true });
    expect(again.data).toEqual(merged);
    const updated = await blockSettings.updateSettings(TENANT_B, (stored) => ({
      ...(stored as object),
      extra: 1,
    }));
    expect(updated.data).toEqual({ ...merged, extra: 1 });
    // Tenant A row untouched by B writes.
    const aBack = await prismaA.blockSettings.findFirst({ where: { id: 'singleton' } });
    expect(aBack.data).toEqual(merged);
  });
});

describe('landing-pages.writes golden', () => {
  it('create equivalence; publish/unpublish; guard rollback; slug race P2002', async () => {
    const data = {
      title: 'ঈদ অফার', slug: 'eid-offer', pageType: 'template',
      templateId: null, sections: [{ type: 'hero' }], customHtml: null,
      customCss: null, customJs: null, productIds: ['p1'], comboIds: [],
      trackingJson: { pixel: '123' },
    };
    const viaPrisma = await prismaA.landingPage.create({ data });
    const viaRepo = await landing.create(TENANT_B, data);
    assertZeroDiff('landing create', normalized(viaPrisma), normalized(viaRepo));

    // Guard throw (entitlement) rolls back: still draft/inactive.
    await expect(
      landing.publish(TENANT_B, viaRepo.id, () => {
        throw new Error('forbidden');
      }),
    ).rejects.toThrow('forbidden');
    const afterGuard = await prismaB.landingPage.findFirst({ where: { id: viaRepo.id } });
    expect(afterGuard.isActive).toBe(false);
    expect(afterGuard.publishedAt).toBeNull();

    const published = await landing.publish(TENANT_B, viaRepo.id, () => undefined);
    expect(published.isActive).toBe(true);
    expect(published.isDraft).toBe(false);
    expect(published.publishedAt).not.toBeNull();
    const unpublished = await landing.unpublish(TENANT_B, viaRepo.id);
    expect(unpublished.isActive).toBe(false);
    expect(unpublished.isDraft).toBe(false);

    // Same slug other tenant fine (above); same tenant collision P2002.
    await expect(landing.create(TENANT_B, data)).rejects.toMatchObject({ code: 'P2002' });
    // Cross-tenant remove/update P2025.
    await expect(landing.remove(TENANT_A, viaRepo.id)).rejects.toMatchObject({ code: 'P2025' });
    await expect(
      landing.update(TENANT_A, viaRepo.id, { title: 'x' }, () => undefined),
    ).rejects.toMatchObject({ code: 'P2025' });
    // Concurrent duplicate creates: one wins, one P2002.
    const race = { ...data, slug: 'race-page' };
    const results = await Promise.allSettled([
      landing.create(TENANT_B, race),
      landing.create(TENANT_B, race),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(codeOf(rejected.reason)).toBe('P2002');
  });
});

describe('campaigns.writes golden', () => {
  it('template + campaign CRUD equivalence, guards, SET NULL on template delete', async () => {
    const tpl = { name: 'Welcome', subject: 'Hi {{name}}', body: '<p>hi</p>', variables: ['name'], isActive: true };
    const tplPrisma = await prismaA.emailTemplate.create({ data: tpl });
    const tplRepo = await campaigns.createTemplate(TENANT_B, tpl);
    assertZeroDiff('template create', normalized(tplPrisma), normalized(tplRepo));
    await expect(campaigns.createTemplate(TENANT_B, tpl)).rejects.toMatchObject({ code: 'P2002' });

    const cmp = {
      name: 'Eid', subject: 'Sale', content: null,
      recipients: [{ email: 'a@b.c', name: 'A' }], segmentFilter: { tag: 'vip' },
      scheduledAt: new Date('2026-12-20T10:00:00.000Z'),
    };
    const cmpPrisma = await prismaA.emailCampaign.create({
      data: { ...cmp, templateId: tplPrisma.id },
    });
    const cmpRepo = await campaigns.createCampaign(TENANT_B, {
      ...cmp, templateId: tplRepo.id,
    });
    assertZeroDiff(
      'campaign create',
      normalized(cmpPrisma, { [tplPrisma.id]: 'TPL' }),
      normalized(cmpRepo, { [tplRepo.id]: 'TPL' }),
    );
    expect(cmpRepo.status).toBe('draft');
    expect(cmpRepo.scheduledAt?.toISOString()).toBe('2026-12-20T10:00:00.000Z');

    // Missing/cross-tenant template -> NotFound, no insert.
    await expect(
      campaigns.createCampaign(TENANT_B, { name: 'X', subject: 'Y', templateId: tplPrisma.id }),
    ).rejects.toThrow('Template not found');

    const updated = await campaigns.updateCampaign(TENANT_B, cmpRepo.id, {
      recipients: [{ email: 'x@y.z' }],
    });
    expect(updated.recipients).toEqual([{ email: 'x@y.z' }]);
    expect(updated.status).toBe('draft');

    // Non-draft remove blocked; draft remove works.
    await seed(TENANT_B, 'EmailCampaign', [
      {
        id: 'cmp-b-sent', name: 'Sent', subject: 'S', templateId: null,
        content: null, recipients: [], segmentFilter: {}, scheduledAt: null,
        sentAt: W, status: 'sent', totalSent: 5, totalFailed: 0,
        createdBy: null, createdAt: W, updatedAt: W,
      },
    ]);
    await expect(campaigns.removeCampaign(TENANT_B, 'cmp-b-sent')).rejects.toThrow(
      'Only draft campaigns can be deleted',
    );
    await campaigns.removeCampaign(TENANT_B, cmpRepo.id);
    await expect(campaigns.removeCampaign(TENANT_B, cmpRepo.id)).rejects.toMatchObject({
      code: 'P2025',
    });

    // Template delete SET NULLs campaign templateId.
    const cmp2 = await campaigns.createCampaign(TENANT_B, {
      name: 'Eid2', subject: 'Sale', templateId: tplRepo.id,
    });
    await campaigns.removeTemplate(TENANT_B, tplRepo.id);
    const back = await prismaB.emailCampaign.findFirst({ where: { id: cmp2.id } });
    expect(back.templateId).toBeNull();
    // Cross-tenant template update P2025.
    await expect(
      campaigns.updateTemplate(TENANT_B, tplPrisma.id, { subject: 'x' }),
    ).rejects.toMatchObject({ code: 'P2025' });
  });
});

describe('combos.writes golden', () => {
  it('create equivalence incl. Decimal exactness + nested items', async () => {
    const mk = (sfx: string) => ({
      name: 'ঈদ কম্বো', slug: 'eid-combo', description: 'desc', shortDesc: null,
      basePrice: 1500, salePrice: 1200.5, image: null, images: [],
      categoryId: `cat-${sfx}-1`, tags: ['eid'], seoMeta: { title: 'Eid' },
      isFeatured: true, isActive: true,
      items: [{ productId: `prod-${sfx}-1`, variantId: `var-${sfx}-1`, quantity: 2, price: 600.25 }],
    });
    const viaPrisma = await prismaA.combo.create({
      data: {
        ...mk('a'),
        items: { create: mk('a').items },
      },
      include: {
        category: true,
        items: {
          include: {
            product: { select: { id: true, name: true, slug: true, images: true, basePrice: true } },
            variant: { select: { id: true, sku: true, price: true } },
          },
        },
      },
    });
    const viaRepo: any = await combos.createCombo(TENANT_B, mk('b'));
    const remap = {
      'cat-a-1': 'CAT', 'cat-b-1': 'CAT', 'prod-a-1': 'PROD', 'prod-b-1': 'PROD',
      'var-a-1': 'VAR', 'var-b-1': 'VAR',
    };
    assertZeroDiff('combo create', normalized(viaPrisma, remap), normalized(viaRepo, remap));
    expect(viaRepo.salePrice.toString()).toBe('1200.5');
    expect(viaRepo.items[0].price.toString()).toBe('600.25');
    expect(viaRepo.stock).toBe(0);
    expect(viaRepo.manageStock).toBe(false);

    // Slug collision same tenant P2002; cross-tenant basics invisible.
    await expect(combos.createCombo(TENANT_B, mk('b'))).rejects.toMatchObject({ code: 'P2002' });
    expect(await combos.findWriteBasics(TENANT_A, viaRepo.id)).toBeNull();
    expect(await combos.slugExists(TENANT_B, 'eid-combo', viaRepo.id)).toBe(false);
  });

  it('update + replaceItems atomicity: bad FK rolls items back', async () => {
    const basics = await combos.slugExists(TENANT_B, 'eid-combo');
    expect(basics).toBe(true);
    const list = await prismaB.combo.findFirst({ where: { slug: 'eid-combo' } });
    await combos.updateCombo(TENANT_B, list.id, { name: 'New', basePrice: 999.99 });
    const after = await prismaB.combo.findFirst({ where: { id: list.id } });
    expect(after.name).toBe('New');
    expect(after.basePrice.toString()).toBe('999.99');
    expect(after.stock).toBe(0);

    await expect(
      combos.replaceItems(TENANT_B, list.id, [
        { productId: 'prod-b-1', quantity: 1 },
        { productId: 'prod-missing', quantity: 1 },
      ]),
    ).rejects.toMatchObject({ code: 'P2003' });
    const items = await prismaB.comboItem.findMany({ where: { comboId: list.id } });
    expect(items).toHaveLength(1);
    expect(items[0].quantity).toBe(2);

    await combos.replaceItems(TENANT_B, list.id, [
      { productId: 'prod-b-1', quantity: 3, price: null },
    ]);
    const items2 = await prismaB.comboItem.findMany({ where: { comboId: list.id } });
    expect(items2).toHaveLength(1);
    expect(items2[0].quantity).toBe(3);
    expect(items2[0].price).toBeNull();

    // Cross-tenant delete P2025; own delete cascades items.
    await expect(combos.removeCombo(TENANT_A, list.id)).rejects.toMatchObject({ code: 'P2025' });
    await combos.removeCombo(TENANT_B, list.id);
    expect(await prismaB.comboItem.count({ where: { comboId: list.id } })).toBe(0);
  });
});
