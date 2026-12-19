// Pin TZ before Date/pg parsing (P1 golden precedent).
process.env.TZ = 'UTC';

import * as fs from 'node:fs';
import * as path from 'node:path';
import { Client } from 'pg';
import {
  PlatformDatabaseService,
  mintOperatorContext,
  mintSystemContext,
  type DatabaseConfig,
  type PlatformContext,
  type PlatformPurpose,
} from '../../src/database';
import { Prisma } from '../../src/generated/prisma/client';
import { detailTenant, listTenants, tenantBySlug } from '../../src/tenants/tenants.drizzle';
import { detailPlan, listPlans, latestPlanVersion, currentDefaultVersion } from '../../src/plans/plans.drizzle';
import { billingSummary, listCoupons, listInvoices, listPaymentMethods } from '../../src/billing/billing.drizzle';
import { listBlogCategories, listBlogTags, listPublicBlogPosts, publicBlogPostBySlug } from '../../src/blog/blog.drizzle';
import { publicLandingRows, landingHealthRows } from '../../src/landing-content/landing-content.drizzle';
import { listPublishedCaseStudies, caseStudyBySlug } from '../../src/case-studies/case-studies.drizzle';
import { listPublishedClientReviews } from '../../src/client-reviews/client-reviews.drizzle';
import { mainHostForTenant, pendingVerificationDomains, redirectDomainByHost, tlsDomainByHost } from '../../src/domains/domains.drizzle';
import { featureByKey, listFeatures } from '../../src/features/features.drizzle';
import { listAddOns } from '../../src/pricing/add-ons.drizzle';
import { effectiveRateCard, latestRateCard } from '../../src/pricing/rate-card.drizzle';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence, platform P2 representative reads (all 10 P2
 * closures: tenants/plans/billing/blog/landing-content/case-studies/
 * client-reviews/domains/features/pricing .reads). Real embedded
 * PostgreSQL, no mocks: hand-built Prisma-shape expectations
 * canonical-JSON compared with zero diff against the Drizzle-path
 * functions run inside PlatformDatabaseService.withPlatform as
 * platform_app (SELECT-only grants, platform-p2-schema.sql), each
 * under its own registered purpose. This is representative coverage
 * (list/detail/public/system surfaces per closure), NOT every one of
 * the 121 converted read sites — the fake-tx unit specs cover site
 * shapes, this proves real-PG execution + shape/secret behaviour.
 *
 * Secret pin (adversarial check): TenantDomain verificationToken
 * is seeded with a SECRET value; tenants list/detail must carry
 * verificationToken: null and never the secret. The Prisma leg
 * redacts it to null too (run94), so both legs agree. Domains
 * closure reads never select it at all.
 */

const OP = '11111111-1111-4111-8111-111111111111';
const T = (iso: string) => new Date(iso);
const dec = (s: string) => new Prisma.Decimal(s);
type Row = Record<string, unknown>;

const ctx = (purpose: PlatformPurpose): PlatformContext =>
  mintOperatorContext({ operatorId: OP, role: 'SUPERADMIN', purpose });
const sysCtx = (purpose: PlatformPurpose, job: string): PlatformContext =>
  mintSystemContext({ job, purpose });

// --- Seed shapes (full Prisma scalar shape per model) -------------------
const PLAN1: Row = { id: 'plan-1', slug: 'starter', name: 'Starter', description: 'Start', isActive: true, isPublic: true, isFree: false, sortOrder: 1, badge: null, createdAt: T('2026-12-01T00:00:00.000Z'), updatedAt: T('2026-12-01T00:00:00.000Z') };
const PLAN2: Row = { id: 'plan-2', slug: 'growth', name: 'Growth', description: null, isActive: true, isPublic: true, isFree: false, sortOrder: 2, badge: 'Popular', createdAt: T('2026-12-02T00:00:00.000Z'), updatedAt: T('2026-12-02T00:00:00.000Z') };
// price seeded as DB numeric text; plans mapper emits the Prisma
// Decimal JSON string form, tenants mapper wraps Prisma.Decimal
// (run94 parity).
const PV1_SEED: Row = { id: 'pv-1', planId: 'plan-1', version: 1, price: '999.00', currency: 'BDT', interval: 'MONTHLY', intervalDays: null, trialDays: 14, features: ['storefront'], limits: { orders: 330 }, pricing: { baseFee: { amount: 999 } }, graceDays: 7, effectiveFrom: T('2026-12-01T00:00:00.000Z'), archivedAt: null, isDefault: true, createdAt: T('2026-12-01T00:00:00.000Z'), updatedAt: T('2026-12-01T00:00:00.000Z') };
const PV2_SEED: Row = { ...PV1_SEED, id: 'pv-2', planId: 'plan-2', version: 2, price: '2499.50', features: ['storefront', 'inbox'], limits: { orders: 1000 }, pricing: { baseFee: { amount: 2499.5 } }, isDefault: false, createdAt: T('2026-12-02T00:00:00.000Z'), updatedAt: T('2026-12-02T00:00:00.000Z') };
const PV1: Row = { ...PV1_SEED, price: '999' };
const PV2: Row = { ...PV2_SEED, price: '2499.5' };
const PV1_TENANTS: Row = { ...PV1_SEED, price: dec('999.00') };

const TENANT1: Row = { id: 'tenant-1', slug: 'panjabi-club', name: 'পাঞ্জাবি ক্লাব', status: 'ACTIVE', isSystem: false, ownerEmail: 'owner@example.com', ownerPhone: '+8801700000000', mediaRetentionDays: null, planVersionId: 'pv-1', trialEndsAt: null, currentPeriodStart: T('2026-12-01T00:00:00.000Z'), currentPeriodEnd: T('2027-01-01T00:00:00.000Z'), graceEndsAt: null, suspendedAt: null, deletedAt: null, createdAt: T('2026-12-03T00:00:00.000Z'), updatedAt: T('2026-12-03T00:00:00.000Z') };
const TENANT2: Row = { id: 'tenant-2', slug: 'null-heavy', name: 'Null Heavy 100%_sure', status: 'TRIAL', isSystem: false, ownerEmail: 'null@example.com', ownerPhone: null, mediaRetentionDays: 30, planVersionId: null, trialEndsAt: T('2027-01-15T00:00:00.000Z'), currentPeriodStart: null, currentPeriodEnd: null, graceEndsAt: null, suspendedAt: null, deletedAt: null, createdAt: T('2026-12-04T00:00:00.000Z'), updatedAt: T('2026-12-04T00:00:00.000Z') };
const TENANT_SYS: Row = { ...TENANT2, id: 'tenant-sys', slug: 'ecomate-support', name: 'System', isSystem: true, createdAt: T('2026-12-05T00:00:00.000Z'), updatedAt: T('2026-12-05T00:00:00.000Z') };

const DOMAIN1_SEED: Row = { id: 'domain-1', tenantId: 'tenant-1', host: 'shop.example.com', type: 'CUSTOM', baseDomain: 'example.com', isPrimary: true, role: 'STANDARD', isApex: false, makePrimaryOnVerify: false, verificationToken: 'SECRET-TOKEN-1', status: 'ACTIVE', tlsStatus: 'issued', verifiedAt: T('2026-12-03T01:00:00.000Z'), lastCheckedAt: T('2026-12-10T00:00:00.000Z'), createdAt: T('2026-12-03T00:00:00.000Z'), updatedAt: T('2026-12-03T00:00:00.000Z') };
const DOMAIN2_SEED: Row = { ...DOMAIN1_SEED, id: 'domain-2', host: 'old.example.com', isPrimary: false, role: 'REDIRECT', verificationToken: 'SECRET-TOKEN-2', createdAt: T('2026-12-03T02:00:00.000Z'), updatedAt: T('2026-12-03T02:00:00.000Z') };
const DOMAIN3_SEED: Row = { ...DOMAIN1_SEED, id: 'domain-3', tenantId: 'tenant-2', host: 'pending.example.com', isPrimary: false, verificationToken: 'SECRET-TOKEN-3', status: 'PENDING', tlsStatus: null, verifiedAt: null, lastCheckedAt: T('2026-12-01T00:00:00.000Z'), createdAt: T('2026-12-04T00:00:00.000Z'), updatedAt: T('2026-12-04T00:00:00.000Z') };
const domainShape = (seed: Row): Row => ({ ...seed, verificationToken: null });

const SUB1: Row = { id: 'sub-1', tenantId: 'tenant-1', planVersionId: 'pv-1', status: 'ACTIVE', startedAt: T('2026-12-01T00:00:00.000Z'), currentPeriodStart: T('2026-12-01T00:00:00.000Z'), currentPeriodEnd: T('2027-01-01T00:00:00.000Z'), trialEndsAt: null, cancelAtPeriodEnd: false, canceledAt: null, endedAt: null, pendingPlanVersionId: null, pendingPlanEffectiveAt: null, entitlementsSnapshot: { orders: 330 }, freePeriodsRemaining: 0, createdAt: T('2026-12-01T00:00:00.000Z'), updatedAt: T('2026-12-01T00:00:00.000Z') };
const BINDING1: Row = { storeId: 'store-1', tenantId: 'tenant-1', provider: 'WOOCOMMERCE', providerStoreId: 'wc-1', domainNormalised: 'shop.example.com', identityFingerprint: 'fp-1', status: 'ACTIVE', lastSyncAt: T('2026-12-10T00:00:00.000Z'), lastError: null, createdAt: T('2026-12-03T00:00:00.000Z'), updatedAt: T('2026-12-03T00:00:00.000Z') };
const JOB1: Row = { id: 'job-1', tenantId: 'tenant-1', signupId: null, status: 'SUCCEEDED', step: 'done', error: null, attempts: 1, createdAt: T('2026-12-03T00:00:00.000Z'), updatedAt: T('2026-12-03T00:00:00.000Z') };

const METHOD1: Row = { id: 'method-1', type: 'BKASH', name: 'bKash', accountName: 'EcoMate', accountNumber: '01700000000', instructions: 'Send money', qrMediaUrl: null, isActive: true, visibility: 'PUBLIC', sortOrder: 1, createdAt: T('2026-12-01T00:00:00.000Z'), updatedAt: T('2026-12-01T00:00:00.000Z') };
const INV1_SEED: Row = { id: 'inv-1', tenantId: 'tenant-1', subscriptionId: 'sub-1', number: 'INV-1', status: 'OPEN', subtotal: '999.00', discount: '0.00', tax: '0.00', total: '999.00', currency: 'BDT', dueAt: T('2026-12-10T00:00:00.000Z'), paidAt: null, periodStart: T('2026-12-01T00:00:00.000Z'), periodEnd: T('2027-01-01T00:00:00.000Z'), notes: null, kind: 'SUBSCRIPTION', metadata: {}, createdAt: T('2026-12-05T00:00:00.000Z'), updatedAt: T('2026-12-05T00:00:00.000Z') };
const INV2_SEED: Row = { ...INV1_SEED, id: 'inv-2', number: 'INV-2', status: 'PAID', subtotal: '500.00', total: '500.00', dueAt: T('2026-12-20T00:00:00.000Z'), paidAt: T('2026-12-06T00:00:00.000Z'), createdAt: T('2026-12-06T00:00:00.000Z'), updatedAt: T('2026-12-06T00:00:00.000Z') };
const invTenantDetail = (seed: Row): Row => ({ ...seed, subtotal: dec(seed.subtotal as string), discount: dec('0.00'), tax: dec('0.00'), total: dec(seed.total as string) });
const invBilling = (seed: Row): Row => ({ ...seed, subtotal: dec(seed.subtotal as string), discount: dec('0.00'), tax: dec('0.00'), total: dec(seed.total as string) });
const COUPON1: Row = { id: 'coupon-1', code: 'OWN100', type: 'PERCENT', value: '100.00', duration: 'ONCE', durationMonths: null, planIds: [], maxRedemptions: null, redeemedCount: 1, expiresAt: null, isActive: true, createdAt: T('2026-12-01T00:00:00.000Z'), updatedAt: T('2026-12-01T00:00:00.000Z') };

const CAT1: Row = { id: 'cat-1', nameEn: 'Guides', nameBn: 'গাইড', descEn: null, descBn: null, slug: 'guides', parentId: null, sortOrder: 1, createdAt: T('2026-12-01T00:00:00.000Z'), updatedAt: T('2026-12-01T00:00:00.000Z') };
const TAG1: Row = { id: 'tag-1', nameEn: 'COD', nameBn: 'সিওডি', slug: 'cod', createdAt: T('2026-12-01T00:00:00.000Z'), updatedAt: T('2026-12-01T00:00:00.000Z') };
const POST1: Row = { id: 'post-1', titleEn: 'COD Guide', titleBn: 'সিওডি গাইড', slug: 'cod-guide', excerptEn: 'Excerpt', excerptBn: null, contentEn: '<p>Hi</p>', contentBn: '', author: 'EcoMate', categoryId: 'cat-1', featuredImageUrl: null, videoUrl: null, galleryUrls: [], thumbnailType: 'image', thumbnailUrl: null, thumbnailVideoUrl: null, thumbnailAutoplay: false, videos: [], galleryImages: [], readTime: 3, status: 'published', publishedAt: T('2026-12-10T00:00:00.000Z'), seoTitleEn: null, seoTitleBn: null, seoDescEn: null, seoDescBn: null, canonicalUrl: null, deletedAt: null, createdAt: T('2026-12-09T00:00:00.000Z'), updatedAt: T('2026-12-09T00:00:00.000Z') };
const POST2: Row = { ...POST1, id: 'post-2', slug: 'draft-post', titleEn: 'Draft', status: 'draft', publishedAt: null, categoryId: null, createdAt: T('2026-12-11T00:00:00.000Z'), updatedAt: T('2026-12-11T00:00:00.000Z') };
const LINK1: Row = { id: 'link-1', postId: 'post-1', tagId: 'tag-1', createdAt: T('2026-12-09T00:00:00.000Z') };

const ADDON1: Row = { id: 'addon-1', slug: 'inbox', name: 'Unified Inbox', description: null, price: '499.00', currency: 'BDT', interval: 'MONTHLY', intervalDays: null, features: ['inbox'], limits: {}, isActive: true, isPublic: true, sortOrder: 1, metering: null, createdAt: T('2026-12-01T00:00:00.000Z'), updatedAt: T('2026-12-01T00:00:00.000Z') };
const FEATURE1: Row = { key: 'storefront', name: 'Storefront', description: 'Shop', category: 'core', dependencies: [], unit: null, isActive: true, sortOrder: 1, kind: 'INITIAL', scope: null, withoutAccess: null, addOnId: null, createdAt: T('2026-12-01T00:00:00.000Z'), updatedAt: T('2026-12-01T00:00:00.000Z') };
const FEATURE2: Row = { ...FEATURE1, key: 'inbox', name: 'Inbox', category: 'channels', sortOrder: 2, kind: 'ADD_ON', addOnId: 'addon-1' };

const LC1: Row = { id: 'lc-1', section: 'hero', key: 'title', locale: 'en', value: { text: 'Sell more' }, sortOrder: 1, isActive: true, status: 'published', version: 2, createdAt: T('2026-12-01T00:00:00.000Z'), updatedAt: T('2026-12-02T00:00:00.000Z') };
const LC2: Row = { ...LC1, id: 'lc-2', key: 'subtitle', value: { text: 'Draft copy' }, sortOrder: 2, status: 'draft', version: 3 };
const REV1: Row = { id: 'rev-1', landingContentId: 'lc-2', version: 2, value: { text: 'Live copy' }, actorId: null, note: null, createdAt: T('2026-12-02T00:00:00.000Z') };

const CASE1: Row = { id: 'case-1', title: 'Panjabi Club story', slug: 'panjabi-club', client: 'Panjabi Club', businessType: 'Fashion', problem: 'P', solution: 'S', outcome: 'O', metrics: [{ stat: '2x', label: 'orders' }], featuredImageUrl: null, videoUrl: null, websiteUrl: null, seoTitle: null, seoDescription: null, isPublished: true, createdAt: T('2026-12-05T00:00:00.000Z'), updatedAt: T('2026-12-05T00:00:00.000Z'), thumbnailType: 'image', thumbnailUrl: null, thumbnailVideoUrl: null, thumbnailAutoplay: false, videos: [], galleryImages: [] };
const CASE2: Row = { ...CASE1, id: 'case-2', slug: 'hidden', isPublished: false, createdAt: T('2026-12-06T00:00:00.000Z'), updatedAt: T('2026-12-06T00:00:00.000Z') };
const REVIEW1: Row = { id: 'review-1', reviewerName: 'Arif', role: 'Founder', companyName: 'Shop', category: 'Fashion', location: 'Dhaka', quoteEn: 'Great', quoteBn: '', websiteUrl: null, logoUrl: null, rating: 5, metrics: [], format: 'text', videoProvider: 'youtube', videoDuration: '', caseStudyId: 'case-1', sortOrder: 1, isFeatured: true, status: 'published', sourceKey: null, createdAt: T('2026-12-05T00:00:00.000Z'), updatedAt: T('2026-12-05T00:00:00.000Z'), thumbnailType: 'image', thumbnailUrl: null, thumbnailVideoUrl: null, thumbnailAutoplay: false, videos: [], galleryImages: [] };
const REVIEW2: Row = { ...REVIEW1, id: 'review-2', status: 'draft', isFeatured: false, sortOrder: 2 };

const RATE1: Row = { id: 'rate-1', version: 1, status: 'ACTIVE', effectiveFrom: T('2026-12-01T00:00:00.000Z'), effectiveTo: null, source: 'ASSUMPTION', createdById: null, createdAt: T('2026-12-01T00:00:00.000Z'), updatedAt: T('2026-12-01T00:00:00.000Z') };
const ENTRY1_SEED: Row = { id: 'entry-1', rateCardId: 'rate-1', meterKey: 'orders_per_month', unitCost: '3.500000', mcIdle: null, mcSat: null, variableSharePct: null, bindingPool: null, utilisationBand: null, stepCostBdt: null, stepCapacity: null, derivationMethod: 'ASSUMPTION', poolRef: null, retryFactorApplied: false, confidence: 'PROVISIONAL', window: null, derivedValue: null, drift: null, phasingSchedule: null, createdAt: T('2026-12-01T00:00:00.000Z'), updatedAt: T('2026-12-01T00:00:00.000Z') };

let golden: GoldenDb;
let db: PlatformDatabaseService;

const JSON_COLS = new Set(['limits', 'pricing', 'entitlementsSnapshot', 'metadata', 'videos', 'galleryImages', 'metrics', 'value', 'metering', 'phasingSchedule']);
async function insertRow(client: Client, table: string, row: Row): Promise<void> {
  const cols = Object.keys(row);
  await client.query(
    `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
    cols.map((c) => (JSON_COLS.has(c) && !(c === 'value' && table === 'Coupon') && row[c] !== null ? JSON.stringify(row[c]) : row[c])),
  );
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(`[golden-platform-p2] mode=${golden.mode} server=${golden.serverVersion}`);
  const schemaSql = fs.readFileSync(path.join(__dirname, 'platform-p2-schema.sql'), 'utf8');
  const owner = new Client({ connectionString: golden.ownerUrl });
  try {
    await owner.connect();
    await owner.query("SET TIME ZONE 'UTC'");
    await owner.query(schemaSql);
    await insertRow(owner, 'PlatformUser', { id: OP, email: 'op@example.com', passwordHash: 'hash-SECRET', name: 'Op', role: 'SUPERADMIN', status: 'ACTIVE', avatarKey: null, mfaSecret: 'mfa-SECRET', mfaPendingSecret: null, mfaEnabledAt: null, mfaRecoveryCodes: [], failedLoginCount: 0, lockedUntil: null, lastLoginAt: null, createdAt: T('2026-12-01T00:00:00.000Z'), updatedAt: T('2026-12-01T00:00:00.000Z') });
    await insertRow(owner, 'Plan', PLAN1); await insertRow(owner, 'Plan', PLAN2);
    await insertRow(owner, 'PlanVersion', PV1_SEED); await insertRow(owner, 'PlanVersion', PV2_SEED);
    await insertRow(owner, 'Tenant', TENANT1); await insertRow(owner, 'Tenant', TENANT2); await insertRow(owner, 'Tenant', TENANT_SYS);
    await insertRow(owner, 'TenantDomain', DOMAIN1_SEED); await insertRow(owner, 'TenantDomain', DOMAIN2_SEED); await insertRow(owner, 'TenantDomain', DOMAIN3_SEED);
    await insertRow(owner, 'Subscription', SUB1);
    await insertRow(owner, 'TenantExternalStoreBinding', BINDING1);
    await insertRow(owner, 'ProvisioningJob', JOB1);
    await insertRow(owner, 'PaymentMethod', METHOD1);
    await insertRow(owner, 'Invoice', INV1_SEED); await insertRow(owner, 'Invoice', INV2_SEED);
    await insertRow(owner, 'InvoiceLine', { id: 'line-1', invoiceId: 'inv-1', description: 'Starter', quantity: 1, unitPrice: '999.00', amount: '999.00' });
    await insertRow(owner, 'Payment', { id: 'pay-1', invoiceId: 'inv-2', tenantId: 'tenant-1', methodId: 'method-1', proofId: null, amount: '500.00', currency: 'BDT', reference: 'TXN1', receivedAt: T('2026-12-06T00:00:00.000Z'), recordedBy: null, createdAt: T('2026-12-06T00:00:00.000Z') });
    await insertRow(owner, 'PaymentProof', { id: 'proof-1', invoiceId: 'inv-1', tenantId: 'tenant-1', methodId: 'method-1', amount: '999.00', transactionId: 'TXN2', senderNumber: null, screenshotUrl: null, note: null, status: 'PENDING', reviewedBy: null, reviewedAt: null, rejectionReason: null, createdAt: T('2026-12-07T00:00:00.000Z'), updatedAt: T('2026-12-07T00:00:00.000Z') });
    await insertRow(owner, 'Coupon', COUPON1);
    await insertRow(owner, 'BlogCategory', CAT1); await insertRow(owner, 'BlogTag', TAG1);
    await insertRow(owner, 'BlogPost', POST1); await insertRow(owner, 'BlogPost', POST2);
    await insertRow(owner, 'BlogPostTag', LINK1);
    await insertRow(owner, 'AddOn', ADDON1);
    await insertRow(owner, 'SubscriptionAddOn', { id: 'sa-1', subscriptionId: 'sub-1', addOnId: 'addon-1', startedAt: T('2026-12-01T00:00:00.000Z'), endedAt: null, trialGranted: false, quantity: 1, confirmedAt: T('2026-12-01T00:00:00.000Z') });
    await insertRow(owner, 'Feature', FEATURE1); await insertRow(owner, 'Feature', FEATURE2);
    await insertRow(owner, 'LandingContent', LC1); await insertRow(owner, 'LandingContent', LC2);
    await insertRow(owner, 'LandingContentRevision', REV1);
    await insertRow(owner, 'CaseStudy', CASE1); await insertRow(owner, 'CaseStudy', CASE2);
    await insertRow(owner, 'ClientReview', REVIEW1); await insertRow(owner, 'ClientReview', REVIEW2);
    await insertRow(owner, 'RateCard', RATE1); await insertRow(owner, 'RateCardEntry', ENTRY1_SEED);
  } finally {
    await owner.end().catch(() => undefined);
  }
  const config: DatabaseConfig = { enabled: true, connectionString: golden.appUrl, poolMax: 4, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000, statementTimeoutMs: 30_000, lockTimeoutMs: 5_000, idleInTransactionTimeoutMs: 60_000, applicationName: 'ecomate-platform-golden-p2' };
  db = new PlatformDatabaseService({ config });
});

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('tenants.reads', () => {
  it('list: system excluded, joins, verificationToken null (secret pinned)', async () => {
    const result = await db.withPlatform(ctx('tenants.read'), (tx) => listTenants(tx, { page: 1, limit: 20 }));
    assertZeroDiff('tenants list', { data: [
      { ...TENANT2, domains: [domainShape(DOMAIN3_SEED)], planVersion: null, subscription: null },
      { ...TENANT1, domains: [domainShape(DOMAIN1_SEED), domainShape(DOMAIN2_SEED)], planVersion: PV1_TENANTS, subscription: { ...SUB1, planVersion: PV1_TENANTS } },
    ], total: 2 }, result);
    expect(JSON.stringify(result)).not.toContain('SECRET');
  });
  it('detail: bindings/invoices/jobs/counts, secret absent', async () => {
    const result = await db.withPlatform(ctx('tenants.read'), (tx) => detailTenant(tx, 'tenant-1'));
    assertZeroDiff('tenant detail', { ...TENANT1, domains: [domainShape(DOMAIN1_SEED), domainShape(DOMAIN2_SEED)], externalStoreBindings: [BINDING1], planVersion: PV1_TENANTS, subscription: { ...SUB1, planVersion: PV1_TENANTS }, invoices: [invTenantDetail(INV2_SEED), invTenantDetail(INV1_SEED)], provisioningJobs: [JOB1], _count: { invoices: 2, payments: 1 } }, result);
    expect(JSON.stringify(result)).not.toContain('SECRET');
  });
  it('search: ILIKE wildcards literal; slug miss null', async () => {
    const hit = await db.withPlatform(ctx('tenants.read'), (tx) => listTenants(tx, { search: '100%_sure' }));
    expect(hit.total).toBe(1); expect(hit.data[0].id).toBe('tenant-2');
    const miss = await db.withPlatform(ctx('tenants.read'), (tx) => tenantBySlug(tx, 'nope'));
    expect(miss).toBeNull();
  });
});

describe('plans.reads', () => {
  it('list + detail with versions, price JSON-string form', async () => {
    const list = await db.withPlatform(ctx('plans.read'), (tx) => listPlans(tx));
    assertZeroDiff('plans list', [{ ...PLAN1, versions: [PV1] }, { ...PLAN2, versions: [PV2] }], list);
    const detail = await db.withPlatform(ctx('plans.read'), (tx) => detailPlan(tx, 'plan-2'));
    assertZeroDiff('plan detail', { ...PLAN2, versions: [PV2] }, detail);
  });
  it('latest version + current default', async () => {
    assertZeroDiff('latest pv', PV2, await db.withPlatform(ctx('plans.read'), (tx) => latestPlanVersion(tx, 'plan-2')));
    assertZeroDiff('default pv', { id: 'pv-1' }, await db.withPlatform(ctx('plans.read'), (tx) => currentDefaultVersion(tx)));
  });
});

describe('billing.reads', () => {
  it('invoices: Decimal exact, tenant/payments/counts', async () => {
    const result = await db.withPlatform(ctx('billing.read'), (tx) => listInvoices(tx, { skip: 0, take: 20 }));
    assertZeroDiff('billing invoices', { data: [
      { ...invBilling(INV2_SEED), tenant: { id: 'tenant-1', name: TENANT1.name, slug: 'panjabi-club' }, payments: [{ amount: dec('500.00') }], _count: { lines: 0, proofs: 0 } },
      { ...invBilling(INV1_SEED), tenant: { id: 'tenant-1', name: TENANT1.name, slug: 'panjabi-club' }, payments: [], _count: { lines: 1, proofs: 1 } },
    ], total: 2 }, result);
  });
  it('methods + coupons + summary aggregates', async () => {
    assertZeroDiff('methods', [METHOD1], await db.withPlatform(ctx('billing.read'), (tx) => listPaymentMethods(tx)));
    assertZeroDiff('coupons', { data: [{ ...COUPON1, value: dec('100.00'), _count: { redemptions: 0 } }], total: 1 }, await db.withPlatform(ctx('billing.read'), (tx) => listCoupons(tx, { skip: 0, take: 20 })));
    assertZeroDiff('summary', { pendingProofs: 1, openInvoices: 1, overdueInvoices: 1, collectedAmountText: '500.00' }, await db.withPlatform(ctx('billing.read'), (tx) => billingSummary(tx, T('2026-12-15T00:00:00.000Z'))));
  });
});

describe('blog.reads', () => {
  it('public list: published only, category+tags joins', async () => {
    const result = await db.withPlatform(sysCtx('blog.read', 'public-blog'), (tx) => listPublicBlogPosts(tx, { now: T('2026-12-15T00:00:00.000Z') }));
    assertZeroDiff('blog public', { data: [{ ...POST1, category: CAT1, tags: [{ ...LINK1, tag: TAG1 }] }], total: 1 }, result);
  });
  it('public by slug + categories/tags counts', async () => {
    assertZeroDiff('blog slug', { ...POST1, category: CAT1, tags: [{ ...LINK1, tag: TAG1 }] }, await db.withPlatform(sysCtx('blog.read', 'public-blog'), (tx) => publicBlogPostBySlug(tx, 'cod-guide', T('2026-12-15T00:00:00.000Z'))));
    assertZeroDiff('blog cats', [{ ...CAT1, _count: { posts: 1 } }], await db.withPlatform(ctx('blog.read'), (tx) => listBlogCategories(tx)));
    assertZeroDiff('blog tags', [{ ...TAG1, _count: { posts: 1 } }], await db.withPlatform(ctx('blog.read'), (tx) => listBlogTags(tx)));
  });
});

describe('landing-content.reads', () => {
  it('public rows + draft live-copy revision map', async () => {
    const result = await db.withPlatform(sysCtx('landing-content.read', 'public-landing-content'), (tx) => publicLandingRows(tx));
    assertZeroDiff('landing rows', [LC1, LC2], result.rows);
    assertZeroDiff('landing live map', [['lc-2', { text: 'Live copy' }]], [...result.liveValueById.entries()]);
  });
  it('health subset', async () => {
    assertZeroDiff('landing health', [
      { section: 'hero', key: 'subtitle', locale: 'en', isActive: true, status: 'draft' },
      { section: 'hero', key: 'title', locale: 'en', isActive: true, status: 'published' },
    ], await db.withPlatform(ctx('landing-content.read'), (tx) => landingHealthRows(tx)));
  });
});

describe('case-studies.reads + client-reviews.reads', () => {
  it('published only, exact scalar shapes', async () => {
    assertZeroDiff('cases', [CASE1], await db.withPlatform(sysCtx('case-studies.read', 'public-case-studies'), (tx) => listPublishedCaseStudies(tx)));
    assertZeroDiff('case slug', CASE1, await db.withPlatform(sysCtx('case-studies.read', 'public-case-studies'), (tx) => caseStudyBySlug(tx, 'panjabi-club')));
    assertZeroDiff('reviews', [REVIEW1], await db.withPlatform(sysCtx('client-reviews.read', 'public-client-reviews'), (tx) => listPublishedClientReviews(tx)));
  });
});

describe('domains.reads', () => {
  it('redirect/tls/main-host shapes, secret never present', async () => {
    const redirect = await db.withPlatform(sysCtx('domains.read', 'edge-redirect'), (tx) => redirectDomainByHost(tx, 'old.example.com'));
    assertZeroDiff('redirect', { tenantId: 'tenant-1', type: 'CUSTOM', role: 'REDIRECT', status: 'ACTIVE', isPrimary: false, tenant: { status: 'ACTIVE' } }, redirect);
    assertZeroDiff('tls', { type: 'CUSTOM', status: 'ACTIVE', tenant: { status: 'ACTIVE' } }, await db.withPlatform(sysCtx('domains.read', 'tls-ask'), (tx) => tlsDomainByHost(tx, 'shop.example.com')));
    assertZeroDiff('main host', { host: 'shop.example.com' }, await db.withPlatform(sysCtx('domains.read', 'edge-redirect'), (tx) => mainHostForTenant(tx, 'tenant-1')));
    expect(JSON.stringify(redirect)).not.toContain('SECRET');
  });
  it('pending verification poll batch', async () => {
    assertZeroDiff('pending domains', [{ id: 'domain-3', tenantId: 'tenant-2' }], await db.withPlatform(sysCtx('domains.read', 'domain-poll'), (tx) => pendingVerificationDomains(tx, T('2026-12-15T00:00:00.000Z'))));
  });
});

describe('features.reads', () => {
  it('list + detail with addOn select (Decimal price)', async () => {
    const addonSelect = { id: 'addon-1', slug: 'inbox', name: 'Unified Inbox', price: dec('499.00'), currency: 'BDT', isActive: true };
    assertZeroDiff('features list', [{ ...FEATURE2, addOn: addonSelect }, { ...FEATURE1, addOn: null }].sort((a, b) => String(a.category).localeCompare(String(b.category))), await db.withPlatform(ctx('features.read'), (tx) => listFeatures(tx, {})));
    assertZeroDiff('feature detail', { ...FEATURE2, addOn: addonSelect }, await db.withPlatform(ctx('features.read'), (tx) => featureByKey(tx, 'inbox')));
  });
});

describe('pricing.reads', () => {
  it('add-ons list with subscription count, Decimal price', async () => {
    assertZeroDiff('addons', [{ ...ADDON1, price: dec('499.00'), _count: { subscriptions: 1 } }], await db.withPlatform(ctx('pricing.read'), (tx) => listAddOns(tx, false)));
  });
  it('rate card latest/effective with entries', async () => {
    const expected = { ...RATE1, entries: [{ ...ENTRY1_SEED, unitCost: dec('3.500000') }] };
    assertZeroDiff('rate latest', expected, await db.withPlatform(ctx('pricing.read'), (tx) => latestRateCard(tx)));
    assertZeroDiff('rate effective', expected, await db.withPlatform(ctx('pricing.read'), (tx) => effectiveRateCard(tx, T('2026-12-15T00:00:00.000Z'))));
  });
});

describe('purpose/role negatives (all P2 purposes)', () => {
  it('READONLY may not mint any P2 read purpose; write opclass rejected', () => {
    const purposes: PlatformPurpose[] = ['tenants.read', 'plans.read', 'billing.read', 'blog.read', 'landing-content.read', 'case-studies.read', 'client-reviews.read', 'domains.read', 'features.read', 'pricing.read'];
    for (const purpose of purposes) {
      expect(() => mintOperatorContext({ operatorId: OP, role: 'READONLY', purpose })).toThrow();
      expect(() => mintOperatorContext({ operatorId: OP, role: 'SUPERADMIN', purpose, operationClass: 'write' })).toThrow();
      // READ_ROLES all mint read successfully.
      for (const role of ['SUPERADMIN', 'BILLING', 'SUPPORT'] as const) {
        expect(mintOperatorContext({ operatorId: OP, role, purpose }).operationClass).toBe('read');
      }
    }
  });
  it('read-only tx physically cannot write', async () => {
    await expect(db.withPlatform(ctx('tenants.read'), (tx) => tx.query('UPDATE "Tenant" SET name = $1 WHERE id = $2', ['x', 'tenant-1']))).rejects.toMatchObject({ code: '25006' });
  });
});
