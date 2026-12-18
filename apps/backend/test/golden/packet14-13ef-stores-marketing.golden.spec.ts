import { Prisma } from '@prisma/client';
import { DeliveryAreasDrizzleRepository } from '../../src/delivery-areas/delivery-areas-drizzle.repository';
import { MarketingDrizzleRepository } from '../../src/marketing/marketing-drizzle.repository';
import { StoresDrizzleRepository } from '../../src/stores/stores-drizzle.repository';
import { assertZeroDiff } from './canonical';
import {
  bootPacket10,
  expectRlsPosture,
  TENANT_A,
  TENANT_B,
  W,
  type Packet10Db,
} from './packet10-harness';

/**
 * Packet14 owed real-DB golden for packet13e (delivery-areas
 * district_charges, 1 site) + packet13f expansions (stores +30,
 * marketing +33; same 'stores.reads' / 'marketing.reads' /
 * 'delivery-areas.reads' keys, all flags OFF). Packet13 shipped
 * these with fake-equivalence only; this is the DEC-22 proof:
 * every packet13e/13f repository method on real embedded PG,
 * zero-diff vs old-shape SQL (tenant GUC only, no tenant
 * predicate — what Prisma executes under RLS alone), tenant
 * isolation negatives, corrupt cross-tenant FK targets reading
 * as null/empty, and secret columns seeded but never returned
 * (Store identityFingerprint/settings/capabilities,
 * MarketingConnection access/refresh tokens, secret
 * SystemSetting key). Flags stay OFF; flag-on still needs
 * shadow/soak + public-route proof.
 *
 * Seeds: A/B share ids (store-1, prod-1, conn-1, camp-1, ...)
 * with different values/money/secrets; B-only ids are corrupt
 * FK targets from A rows; Bangla text, literal %/_ ILIKE traps,
 * NULL decimals/payloads/dates, tie timestamps (id tiebreaker),
 * JSON payload + JSON 'null'-adjacent shapes.
 */

const TENANT_TABLES = [
  'Store', 'Product', 'Category', 'ProductCategory',
  'ProductStoreAssignment', 'StoreProductMapping', 'SyncRunItem',
  'SyncAttempt', 'StoreWebhookFailure', 'StoreOrderMapping', 'Order',
  'StoreHealthCheck', 'StoreAvailabilityRule', 'StoreWebhookDelivery',
  'SyncRun', 'StoreSyncIssue', 'MarketingConnection', 'AdAccount',
  'MarketingCampaign', 'MarketingAdSet', 'MarketingAd',
  'MarketingCampaignInsight', 'MarketingAdSetInsight',
  'MarketingAdInsight', 'MarketingSyncStatus', 'MarketingAuditLog',
  'MarketingProductAssignment', 'MarketingFundingEntry',
  'MarketingFundingLedger', 'MarketingPayment', 'Account',
  'JournalEntry', 'JournalEntryLine', 'OrderAttribution', 'OrderItem',
  'SystemSetting',
];
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const SECRET_A = 'SECRET-A-TOKEN';
const SECRET_B = 'SECRET-B-TOKEN';

let h: Packet10Db;
let stores: StoresDrizzleRepository;
let marketing: MarketingDrizzleRepository;
let delivery: DeliveryAreasDrizzleRepository;

/** Decimal -> tagged exact string; Dates stay Dates (canonical ISO). */
function norm(v: unknown): unknown {
  if (v instanceof Prisma.Decimal) return `dec:${v.toString()}`;
  if (v instanceof Date) return v;
  if (Array.isArray(v)) return v.map(norm);
  if (v !== null && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, norm(x)]),
    );
  }
  return v;
}
const zd = (label: string, oldShape: unknown, newShape: unknown) =>
  assertZeroDiff(label, norm(oldShape), norm(newShape));
const noSecrets = (v: unknown) => {
  const s = JSON.stringify(v);
  expect(s).not.toContain(SECRET_A);
  expect(s).not.toContain(SECRET_B);
  expect(s).not.toContain('accessTokenEnc');
  expect(s).not.toContain('refreshTokenEnc');
  expect(s).not.toContain('identityFingerprint');
};

// Old-shape column specs: [field, kind] p=plain e=enum::text
// dt=TIMESTAMP AT TIME ZONE 'UTC' do=@db.Date::text d=Decimal::text
type Spec = readonly [string, string?];
const sel = (a: string, specs: readonly Spec[]) =>
  specs
    .map(([f, k]) =>
      f === 'tenantId'
        ? `${a}.tenant_id AS "tenantId"`
        : k === 'dt'
          ? `(${a}."${f}" AT TIME ZONE 'UTC') AS "${f}"`
          : k === 'e' || k === 'do' || k === 'd'
            ? `${a}."${f}"::text AS "${f}"`
            : `${a}."${f}"`,
    )
    .join(', ');
/** Old-shape rows: decimal text -> Prisma.Decimal, date text -> UTC Date. */
const conv = (rows: Record<string, unknown>[], specs: readonly Spec[]) =>
  rows.map((r) => {
    const o: Record<string, unknown> = { ...r };
    for (const [f, k] of specs) {
      if (o[f] == null) o[f] = null;
      else if (k === 'd') o[f] = new Prisma.Decimal(o[f] as string);
      else if (k === 'do') o[f] = new Date(`${o[f] as string}T00:00:00.000Z`);
    }
    return o;
  });
const old = (sql: string, params: unknown[] = []) => h.oldQuery(TENANT_A, sql, params);

const FAILURE: Spec[] = [
  ['tenantId'], ['id'], ['storeId'], ['deliveryKey'], ['topic'], ['reason'],
  ['status', 'e'], ['payload'], ['occurrences'], ['firstSeenAt', 'dt'],
  ['lastSeenAt', 'dt'], ['resolvedAt', 'dt'],
];
const ATTEMPT: Spec[] = [
  ['tenantId'], ['id'], ['runId'], ['storeId'], ['objectType', 'e'],
  ['objectKey'], ['productId'], ['field'], ['attemptNo'], ['status', 'e'],
  ['errorCategory'], ['errorMessage'], ['nextRetryAt', 'dt'], ['createdAt', 'dt'],
];
const HEALTH: Spec[] = [
  ['tenantId'], ['id'], ['storeId'], ['state', 'e'], ['reason'], ['reachable'],
  ['authenticated'], ['permissionsOk'], ['mediaReachable'], ['detail'],
  ['checkedAt', 'dt'],
];
const RULE: Spec[] = [
  ['tenantId'], ['id'], ['storeId'], ['categoryId'], ['available'],
  ['inheritFromParent'], ['createdAt', 'dt'], ['updatedAt', 'dt'],
];
const CONN: Spec[] = [
  ['tenantId'], ['id'], ['platformId'], ['providerUserId'],
  ['providerBusinessId'], ['tokenType'], ['tokenExpiry', 'dt'],
  ['status', 'e'], ['lastSyncAt', 'dt'], ['lastError'],
  ['createdAt', 'dt'], ['updatedAt', 'dt'],
];
const PLATFORM: Spec[] = [['id'], ['name'], ['slug', 'e'], ['status'], ['createdAt', 'dt']];
const ACCT: Spec[] = [
  ['tenantId'], ['id'], ['connectionId'], ['businessId'], ['providerAccountId'],
  ['name'], ['currency'], ['timezone'], ['status'], ['isActive'],
  ['defaultPaymentAccountId'], ['lastSyncAt', 'dt'], ['lastError'],
  ['createdAt', 'dt'], ['updatedAt', 'dt'],
];
const CAMP: Spec[] = [
  ['tenantId'], ['id'], ['adAccountId'], ['providerCampaignId'], ['name'],
  ['objective'], ['buyingType'], ['status'], ['effectiveStatus'],
  ['dailyBudget', 'd'], ['lifetimeBudget', 'd'], ['createdTime', 'dt'],
  ['updatedTime', 'dt'], ['startTime', 'dt'], ['stopTime', 'dt'],
  ['isArchived'], ['deletedFromProvider'], ['lastSyncedAt', 'dt'],
  ['createdAt', 'dt'], ['updatedAt', 'dt'],
];
const ADSET: Spec[] = [
  ['tenantId'], ['id'], ['campaignId'], ['providerAdSetId'], ['name'],
  ['status'], ['optimizationGoal'], ['billingEvent'], ['bidStrategy'],
  ['budget', 'd'], ['startTime', 'dt'], ['endTime', 'dt'], ['isArchived'],
  ['deletedFromProvider'], ['lastSyncedAt', 'dt'], ['createdAt', 'dt'],
  ['updatedAt', 'dt'],
];
const AD: Spec[] = [
  ['tenantId'], ['id'], ['adSetId'], ['providerAdId'], ['name'], ['creativeId'],
  ['creativeName'], ['status'], ['landingUrl'], ['previewUrl'], ['isArchived'],
  ['deletedFromProvider'], ['lastSyncedAt', 'dt'], ['createdAt', 'dt'],
  ['updatedAt', 'dt'],
];
const INSIGHT: Spec[] = [
  ['tenantId'], ['id'], ['campaignId'], ['date', 'do'], ['impressions'],
  ['reach'], ['clicks'], ['cpc', 'd'], ['cpm', 'd'], ['ctr', 'd'],
  ['spend', 'd'], ['purchases'], ['purchaseValue', 'd'], ['roas', 'd'],
  ['frequency', 'd'], ['syncedAt', 'dt'],
];
const SYNCSTATUS: Spec[] = [
  ['tenantId'], ['id'], ['adAccountId'], ['provider'], ['status'], ['stage'],
  ['progressPct'], ['lastRunAt', 'dt'], ['lastSuccessAt', 'dt'], ['lastError'],
  ['recordsImported'], ['recordsUpdated'], ['updatedAt', 'dt'],
];
const AUDIT: Spec[] = [
  ['tenantId'], ['id'], ['action'], ['entityType'], ['entityId'], ['actorId'],
  ['actorEmail'], ['metadata'], ['createdAt', 'dt'],
];
const ASSIGN: Spec[] = [
  ['tenantId'], ['id'], ['level'], ['campaignId'], ['adSetId'], ['adId'],
  ['productId'], ['source'], ['confidence', 'd'], ['createdBy'],
  ['createdAt', 'dt'], ['updatedAt', 'dt'],
];
const FUNDING: Spec[] = [
  ['tenantId'], ['id'], ['platform'], ['adAccountId'], ['paymentId'],
  ['fundingType', 'e'], ['fundingSource'], ['fundingDate', 'dt'], ['currency'],
  ['currencyAmount', 'd'], ['baseCurrency'], ['baseAmount', 'd'],
  ['effectiveRate', 'd'], ['feeAmount', 'd'], ['taxAmount', 'd'], ['reference'],
  ['remarks'], ['journalEntryId'], ['status', 'e'], ['createdBy'],
  ['postedAt', 'dt'], ['createdAt', 'dt'], ['updatedAt', 'dt'],
];
const LEDGER: Spec[] = [
  ['tenantId'], ['id'], ['fundingEntryId'], ['adAccountId'],
  ['fundingType', 'e'], ['receivedAmount', 'd'], ['remainingAmount', 'd'],
  ['effectiveRate', 'd'], ['consumedAmount', 'd'], ['status', 'e'],
  ['createdAt', 'dt'], ['updatedAt', 'dt'],
];
const PAYMENT: Spec[] = [
  ['tenantId'], ['id'], ['adAccountId'], ['providerPaymentId'],
  ['platformAmount', 'd'], ['platformCurrency'], ['actualCost', 'd'],
  ['baseCurrency'], ['effectiveRate', 'd'], ['feeAmount', 'd'],
  ['taxAmount', 'd'], ['processingFee', 'd'], ['sourceAccountId'],
  ['paymentDate', 'dt'], ['status', 'e'], ['notes'], ['journalEntryId'],
  ['reconciledAt', 'dt'], ['createdAt', 'dt'], ['updatedAt', 'dt'],
];
const ACCOUNT: Spec[] = [
  ['tenantId'], ['id'], ['code'], ['name'], ['type', 'e'], ['parentId'],
  ['description'], ['isActive'], ['isGroup'], ['isSystem'], ['createdBy'],
  ['updatedBy'], ['createdAt', 'dt'], ['updatedAt', 'dt'],
];
const JOURNAL: Spec[] = [
  ['tenantId'], ['id'], ['entryNo'], ['periodId'], ['entryDate', 'dt'],
  ['description'], ['totalDebit', 'd'], ['totalCredit', 'd'], ['isOpening'],
  ['referenceNo'], ['createdBy'], ['updatedBy'], ['createdAt', 'dt'],
  ['updatedAt', 'dt'],
];

async function seedAll(): Promise<void> {
  // Global platform registry (no tenant_id): seed on raw pool.
  await h.oldPool.query(
    `INSERT INTO "MarketingPlatform" (id, name, slug, status, "createdAt") VALUES
     ('plat-1','Meta','facebook','active',$1), ('plat-2','Google','google_ads','active',$1)`,
    [W('2026-01-01')],
  );

  const store = (id: string, extra: Record<string, unknown> = {}) => ({
    id, kind: 'SHOPIFY', name: id, identityFingerprint: SECRET_A,
    status: 'CONNECTED', healthState: 'HEALTHY',
    settings: { secret: SECRET_A }, capabilities: { x: 1 },
    lastHealthCheckAt: W('2026-02-10'), createdAt: W('2026-01-02'),
    updatedAt: W('2026-01-03'), ...extra,
  });
  await h.seed(TENANT_A, 'Store', [
    store('store-1', { name: 'পাঞ্জাবি Shop' }),
    store('store-2', { kind: 'NATIVE', name: 'Native', createdAt: W('2026-01-01') }),
    store('store-3', { kind: 'WOOCOMMERCE', name: 'Woo', status: 'PENDING', healthState: 'DISCONNECTED', lastHealthCheckAt: null }),
  ]);
  await h.seed(TENANT_B, 'Store', [
    store('store-1', { name: 'B Shop', identityFingerprint: SECRET_B, settings: { secret: SECRET_B } }),
    store('store-b-only', { name: 'B Only' }),
  ]);

  const product = (id: string, extra: Record<string, unknown> = {}) => ({
    id, name: id, slug: id, basePrice: '100.00', salePrice: null, sku: null,
    categoryId: null, isActive: true, status: 'active',
    createdAt: W('2026-01-05'), updatedAt: W('2026-01-06'), ...extra,
  });
  await h.seed(TENANT_A, 'Product', [
    product('prod-1', { name: 'পাঞ্জাবি 100% Cotton', sku: 'PAN%1', basePrice: '1500.50', salePrice: '1200.00', categoryId: 'cat-1' }),
    product('prod-2', { name: 'Kurti_X', basePrice: '800.00', categoryId: 'cat-2' }),
    product('prod-3', { name: 'পাঞ্জাবি Plain', sku: 'PAN2', basePrice: '900.00', salePrice: '0.00' }),
  ]);
  await h.seed(TENANT_B, 'Product', [
    product('prod-1', { name: 'B Panjabi', sku: 'PAN%1', basePrice: '9999.99' }),
    product('prod-b-only', { name: 'B Only Product' }),
  ]);

  await h.seed(TENANT_A, 'Category', [
    { id: 'cat-1', name: 'পাঞ্জাবি', slug: 'panjabi', parentId: null, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
    { id: 'cat-2', name: 'Kids', slug: 'kids', parentId: 'cat-1', createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_B, 'Category', [
    { id: 'cat-1', name: 'B Cat', slug: 'panjabi', parentId: null, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
    { id: 'cat-b-only', name: 'B Only Cat', slug: 'b-only', parentId: null, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_A, 'ProductCategory', [
    { productId: 'prod-1', categoryId: 'cat-2' },
    { productId: 'prod-1', categoryId: 'cat-b-only' }, // corrupt FK target
  ]);
  await h.seed(TENANT_B, 'ProductCategory', [{ productId: 'prod-1', categoryId: 'cat-1' }]);

  const assign = (id: string, storeId: string, productId: string, available: boolean) => ({
    id, storeId, productId, available, createdAt: W('2026-01-07'), updatedAt: W('2026-01-07'),
  });
  await h.seed(TENANT_A, 'ProductStoreAssignment', [
    assign('psa-1', 'store-1', 'prod-1', true),
    assign('psa-2', 'store-1', 'prod-2', false),
    assign('psa-3', 'store-2', 'prod-1', true),
  ]);
  await h.seed(TENANT_B, 'ProductStoreAssignment', [
    assign('psa-1', 'store-1', 'prod-3', true),
    assign('psa-b', 'store-b-only', 'prod-b-only', true),
  ]);
  await h.seed(TENANT_A, 'StoreProductMapping', [
    { id: 'spm-1', storeId: 'store-1', productId: 'prod-1', externalId: 'ext-p1', createdAt: W('2026-01-07'), updatedAt: W('2026-01-07') },
  ]);
  await h.seed(TENANT_B, 'StoreProductMapping', [
    { id: 'spm-1', storeId: 'store-1', productId: 'prod-2', externalId: 'ext-p2', createdAt: W('2026-01-07'), updatedAt: W('2026-01-07') },
  ]);

  const item = (id: string, extra: Record<string, unknown> = {}) => ({
    id, runId: 'run-1', storeId: 'store-1', productId: 'prod-1',
    objectType: 'PRODUCT', externalObjectId: null, status: 'FAILED',
    reason: 'boom', field: null, auditLevel: null, durationMs: 5,
    errorCategory: null, createdAt: '2026-02-09 10:00:00', updatedAt: W('2026-02-09'),
    ...extra,
  });
  await h.seed(TENANT_A, 'SyncRunItem', [
    item('item-1'),
    item('item-5', { status: 'SUCCESS', reason: null }), // tie createdAt, id DESC first
    item('item-2', { productId: 'prod-2', status: 'SUCCESS', reason: null, createdAt: '2026-02-08 10:00:00' }),
    item('item-3', { productId: null, createdAt: '2026-02-10 10:00:00' }),
    item('item-4', { storeId: 'store-2', createdAt: '2026-02-10 11:00:00' }),
  ]);
  await h.seed(TENANT_B, 'SyncRunItem', [item('item-1', { reason: 'B boom' })]);

  const failure = (id: string, extra: Record<string, unknown> = {}) => ({
    id, storeId: 'store-1', deliveryKey: `dk-${id}`, topic: 'orders/create',
    reason: 'INGEST_FAILED', status: 'OPEN',
    payload: { externalOrderId: 'ext-1', total: 500 }, occurrences: 2,
    firstSeenAt: W('2026-02-08'), lastSeenAt: '2026-02-10 09:00:00',
    resolvedAt: null, ...extra,
  });
  await h.seed(TENANT_A, 'StoreWebhookFailure', [
    failure('fail-1'),
    failure('fail-2', { payload: null, lastSeenAt: '2026-02-09 09:00:00', reason: 'BAD_SIG' }),
    failure('fail-3', { status: 'RESOLVED', resolvedAt: W('2026-02-09'), lastSeenAt: '2026-02-10 08:00:00' }),
    failure('fail-4', { storeId: 'store-2', lastSeenAt: '2026-02-10 09:30:00' }),
  ]);
  await h.seed(TENANT_B, 'StoreWebhookFailure', [
    failure('fail-1', { payload: { externalOrderId: 'ext-b', secret: SECRET_B } }),
  ]);
  await h.seed(TENANT_A, 'StoreOrderMapping', [
    { id: 'som-1', storeId: 'store-1', externalOrderId: 'ext-1', orderId: 'ord-1', createdAt: W('2026-02-08'), updatedAt: W('2026-02-08') },
  ]);
  await h.seed(TENANT_B, 'StoreOrderMapping', [
    { id: 'som-1', storeId: 'store-1', externalOrderId: 'ext-2', orderId: 'ord-2', createdAt: W('2026-02-08'), updatedAt: W('2026-02-08') },
  ]);
  const order = (id: string, extra: Record<string, unknown> = {}) => ({
    id, storeId: 'store-1', externalOrderId: null, trashedAt: null,
    createdAt: W('2026-02-08'), updatedAt: W('2026-02-08'), ...extra,
  });
  await h.seed(TENANT_A, 'Order', [
    order('ord-1', { externalOrderId: 'ext-1' }),
    order('ord-2'),
    order('ord-3', { externalOrderId: 'ext-3', trashedAt: W('2026-02-09') }),
    order('ord-4', { storeId: 'store-2', externalOrderId: 'ext-4' }),
  ]);
  await h.seed(TENANT_B, 'Order', [order('ord-1', { externalOrderId: 'ext-b1' })]);

  const attempt = (id: string, extra: Record<string, unknown> = {}) => ({
    id, runId: null, storeId: 'store-1', objectType: 'ORDER',
    objectKey: `k-${id}`, productId: null, field: null, attemptNo: 1,
    status: 'PENDING', errorCategory: null, errorMessage: 'waiting',
    nextRetryAt: null, createdAt: '2026-02-09 10:00:00', ...extra,
  });
  await h.seed(TENANT_A, 'SyncAttempt', [
    attempt('att-1'),
    attempt('att-4', { createdAt: '2026-02-08 10:00:00' }),
    attempt('att-2', { status: 'SUCCESS', createdAt: '2026-02-10 10:00:00' }),
    attempt('att-3', { objectType: 'PRODUCT', createdAt: '2026-02-10 11:00:00' }),
  ]);
  await h.seed(TENANT_B, 'SyncAttempt', [attempt('att-1', { errorMessage: 'B waiting' })]);

  const hc = (id: string, extra: Record<string, unknown> = {}) => ({
    id, storeId: 'store-1', state: 'HEALTHY', reason: 'ok', reachable: true,
    authenticated: true, permissionsOk: true, mediaReachable: null,
    detail: null, checkedAt: '2026-02-09 10:00:00', ...extra,
  });
  await h.seed(TENANT_A, 'StoreHealthCheck', [
    hc('hc-1'),
    hc('hc-2', { checkedAt: '2026-02-10 10:00:00' }),
    hc('hc-3', { state: 'ERROR', reason: 'down', mediaReachable: false, detail: { code: 503 }, checkedAt: '2026-02-10 10:00:00' }),
  ]);
  await h.seed(TENANT_B, 'StoreHealthCheck', [
    hc('hc-9', { state: 'ERROR', checkedAt: '2026-02-11 10:00:00' }),
  ]);

  const rule = (id: string, storeId: string, categoryId: string, extra: Record<string, unknown> = {}) => ({
    id, storeId, categoryId, available: true, inheritFromParent: false,
    createdAt: W('2026-01-08'), updatedAt: W('2026-01-09'), ...extra,
  });
  await h.seed(TENANT_A, 'StoreAvailabilityRule', [
    rule('rule-1', 'store-1', 'cat-1'),
    rule('rule-2', 'store-2', 'cat-2', { available: false, createdAt: W('2026-01-07') }),
    rule('rule-3', 'store-1', 'cat-b-only', { createdAt: W('2026-01-09') }),
  ]);
  await h.seed(TENANT_B, 'StoreAvailabilityRule', [rule('rule-1', 'store-1', 'cat-1', { available: false })]);

  const deliveryRow = (id: string, firstSeenAt: string, extra: Record<string, unknown> = {}) => ({
    id, storeId: 'store-1', deliveryKey: `del-${id}`, topic: 'orders/create',
    occurrences: 1, firstSeenAt, lastSeenAt: firstSeenAt, ...extra,
  });
  await h.seed(TENANT_A, 'StoreWebhookDelivery', [
    deliveryRow('del-1', '2026-02-10 09:30:00'),
    deliveryRow('del-2', '2026-02-09 12:00:00', { topic: 'products/update' }),
    deliveryRow('del-0', '2026-02-08 12:00:00'),
    deliveryRow('del-3', '2026-02-10 09:45:00', { storeId: 'store-2' }),
  ]);
  await h.seed(TENANT_B, 'StoreWebhookDelivery', [deliveryRow('del-1', '2026-02-10 09:50:00')]);

  const run = (id: string, extra: Record<string, unknown> = {}) => ({
    id, scope: 'ORDER_INGEST', status: 'SUCCESS', triggerType: 'WEBHOOK',
    storeId: 'store-1', initiatedById: null, windowDays: null,
    wideningReason: null, createdCount: 2, updatedCount: 1, skippedCount: 0,
    failedCount: 0, totalCount: 3, correlationId: null, errorCategory: null,
    parentRunId: null, metadata: null, startedAt: '2026-02-10 09:45:00',
    finishedAt: '2026-02-10 09:46:00', createdAt: '2026-02-10 09:45:00', ...extra,
  });
  await h.seed(TENANT_A, 'SyncRun', [
    run('run-1'),
    run('run-2', { status: 'FAILED', failedCount: 4, startedAt: '2026-02-09 09:45:00', finishedAt: null, createdAt: '2026-02-09 09:45:00' }),
    run('run-3', { scope: 'PRODUCT', startedAt: '2026-02-10 09:55:00', createdAt: '2026-02-10 09:55:00' }),
  ]);
  await h.seed(TENANT_B, 'SyncRun', [run('run-1', { createdCount: 99 })]);

  const issue = (id: string, code: string, extra: Record<string, unknown> = {}) => ({
    id, storeId: 'store-1', code, objectType: 'ORDER', objectKey: `k-${id}`,
    productId: null, field: null, message: `msg ${code}`, status: 'OPEN',
    occurrences: 3, firstSeenAt: W('2026-02-08'),
    lastSeenAt: '2026-02-10 09:00:00', resolvedAt: null, resolveNote: null,
    ...extra,
  });
  await h.seed(TENANT_A, 'StoreSyncIssue', [
    issue('issue-1', 'WEBHOOK_SIGNATURE'),
    issue('issue-2', 'DEAD_LETTER', { lastSeenAt: '2026-02-10 08:00:00' }),
    issue('issue-3', 'OTHER_CODE', { lastSeenAt: '2026-02-10 09:30:00' }),
    issue('issue-4', 'WEBHOOK_X', { status: 'RESOLVED', lastSeenAt: '2026-02-10 09:40:00' }),
  ]);
  await h.seed(TENANT_B, 'StoreSyncIssue', [issue('issue-1', 'WEBHOOK_B')]);

  // ── Marketing ────────────────────────────────────────────────
  const conn = (id: string, extra: Record<string, unknown> = {}) => ({
    id, platformId: 'plat-1', providerUserId: `pu-${id}`,
    providerBusinessId: null, accessTokenEnc: SECRET_A,
    refreshTokenEnc: SECRET_A, tokenType: 'system-user', tokenExpiry: null,
    status: 'connected', lastSyncAt: W('2026-02-09'), lastError: null,
    createdAt: W('2026-01-10'), updatedAt: W('2026-01-11'), ...extra,
  });
  await h.seed(TENANT_A, 'MarketingConnection', [
    conn('conn-1'),
    conn('conn-2', { platformId: 'plat-2', status: 'disconnected', createdAt: W('2026-01-12') }),
    conn('conn-3', { platformId: 'plat-missing', status: 'expired', createdAt: W('2026-01-13') }),
  ]);
  await h.seed(TENANT_B, 'MarketingConnection', [
    conn('conn-1', { providerUserId: 'pu-b', accessTokenEnc: SECRET_B, refreshTokenEnc: SECRET_B }),
  ]);

  const acct = (id: string, extra: Record<string, unknown> = {}) => ({
    id, connectionId: 'conn-1', businessId: null, providerAccountId: `act_${id}`,
    name: `Acct ${id}`, currency: 'USD', timezone: null, status: 'ACTIVE',
    isActive: true, defaultPaymentAccountId: null, lastSyncAt: null,
    lastError: null, createdAt: W('2026-01-14'), updatedAt: W('2026-01-15'),
    ...extra,
  });
  await h.seed(TENANT_A, 'AdAccount', [
    acct('acct-1'),
    acct('acct-2', { isActive: false, createdAt: W('2026-01-16') }),
    acct('acct-3', { connectionId: 'conn-missing', createdAt: W('2026-01-17') }),
  ]);
  await h.seed(TENANT_B, 'AdAccount', [
    acct('acct-1', { name: 'B Acct' }),
    acct('acct-b-only', { name: 'B Only Acct' }),
  ]);

  const camp = (id: string, extra: Record<string, unknown> = {}) => ({
    id, adAccountId: 'acct-1', providerCampaignId: `pc-${id}`,
    name: `Camp ${id}`, objective: null, buyingType: null, status: 'ACTIVE',
    effectiveStatus: 'ACTIVE', dailyBudget: '100.00', lifetimeBudget: null,
    createdTime: null, updatedTime: null, startTime: null, stopTime: null,
    isArchived: false, deletedFromProvider: false, lastSyncedAt: null,
    createdAt: W('2026-01-18'), updatedAt: W('2026-02-05'), ...extra,
  });
  await h.seed(TENANT_A, 'MarketingCampaign', [
    camp('camp-1', { name: 'ঈদ Sale 100%' }),
    camp('camp-2', { adAccountId: 'acct-2', name: 'Archived One', status: 'ARCHIVED', isArchived: true, dailyBudget: null, updatedAt: W('2026-02-04') }),
    camp('camp-3', { adAccountId: 'acct-b-only', name: 'Corrupt Acct Camp', updatedAt: W('2026-02-03') }),
    camp('camp-4', { name: 'Deleted One', status: 'DELETED', deletedFromProvider: true, updatedAt: W('2026-02-02') }),
  ]);
  await h.seed(TENANT_B, 'MarketingCampaign', [
    camp('camp-1', { name: 'B Camp', dailyBudget: '9999.00' }),
    camp('camp-b-only', { name: 'B Only Camp' }),
  ]);

  const adset = (id: string, extra: Record<string, unknown> = {}) => ({
    id, campaignId: 'camp-1', providerAdSetId: `ps-${id}`, name: `AdSet ${id}`,
    status: 'ACTIVE', optimizationGoal: null, billingEvent: null,
    bidStrategy: null, budget: '50.00', startTime: null, endTime: null,
    isArchived: false, deletedFromProvider: false, lastSyncedAt: null,
    createdAt: W('2026-01-19'), updatedAt: W('2026-01-20'), ...extra,
  });
  await h.seed(TENANT_A, 'MarketingAdSet', [adset('adset-1'), adset('adset-2', { budget: null })]);
  await h.seed(TENANT_B, 'MarketingAdSet', [adset('adset-1', { name: 'B AdSet' })]);
  const ad = (id: string, adSetId: string) => ({
    id, adSetId, providerAdId: `pa-${id}`, name: `Ad ${id}`, creativeId: null,
    creativeName: null, status: 'ACTIVE', landingUrl: 'https://x.test/p',
    previewUrl: null, isArchived: false, deletedFromProvider: false,
    lastSyncedAt: null, createdAt: W('2026-01-21'), updatedAt: W('2026-01-22'),
  });
  await h.seed(TENANT_A, 'MarketingAd', [ad('ad-1', 'adset-1'), ad('ad-2', 'adset-2')]);
  await h.seed(TENANT_B, 'MarketingAd', [ad('ad-1', 'adset-1')]);

  const insight = (id: string, fk: string, fkVal: string, extra: Record<string, unknown> = {}) => ({
    id, [fk]: fkVal, date: '2026-02-03', impressions: 10, reach: 8, clicks: 2,
    cpc: '1.5000', cpm: null, ctr: null, spend: '3.0000', purchases: 1,
    purchaseValue: '50.0000', roas: null, frequency: null,
    syncedAt: W('2026-02-06'), ...extra,
  });
  await h.seed(TENANT_A, 'MarketingCampaignInsight', [
    insight('ins-1', 'campaignId', 'camp-1'),
    insight('ins-2', 'campaignId', 'camp-1', { date: '2026-02-04', spend: '4.2500', impressions: 20, clicks: 5, purchases: 2 }),
    insight('ins-3', 'campaignId', 'camp-b-only', { date: '2026-02-05', spend: '7.0000' }),
    insight('ins-4', 'campaignId', 'camp-2', { date: '2026-02-02', spend: '1.0000' }),
  ]);
  await h.seed(TENANT_B, 'MarketingCampaignInsight', [
    insight('ins-1', 'campaignId', 'camp-1', { spend: '999.0000' }),
  ]);
  await h.seed(TENANT_A, 'MarketingAdSetInsight', [insight('asi-1', 'adSetId', 'adset-1', { spend: '2.0000' })]);
  await h.seed(TENANT_A, 'MarketingAdInsight', [insight('adi-1', 'adId', 'ad-1', { spend: '1.5000' })]);

  await h.seed(TENANT_A, 'MarketingSyncStatus', [{
    id: 'sync-1', adAccountId: 'acct-1', provider: 'facebook', status: 'idle',
    stage: null, progressPct: 100, lastRunAt: W('2026-02-06'),
    lastSuccessAt: W('2026-02-06'), lastError: null, recordsImported: 10,
    recordsUpdated: 2, updatedAt: W('2026-02-06'),
  }]);
  await h.seed(TENANT_B, 'MarketingSyncStatus', [{
    id: 'sync-1', adAccountId: 'acct-1', provider: 'facebook', status: 'error',
    stage: 'campaigns', progressPct: 50, lastRunAt: W('2026-02-06'),
    lastSuccessAt: null, lastError: 'B err', recordsImported: 0,
    recordsUpdated: 0, updatedAt: W('2026-02-06'),
  }]);

  await h.seed(TENANT_A, 'MarketingAuditLog', [
    { id: 'aud-1', action: 'connection.create', entityType: 'connection', entityId: 'conn-1', actorId: null, actorEmail: null, metadata: {}, createdAt: W('2026-02-01') },
    { id: 'aud-2', action: 'campaign.sync', entityType: 'campaign', entityId: 'camp-1', actorId: 'u1', actorEmail: 'a@x.test', metadata: null, createdAt: W('2026-02-02') },
  ]);
  await h.seed(TENANT_B, 'MarketingAuditLog', [
    { id: 'aud-1', action: 'b.action', entityType: 'connection', entityId: 'conn-1', actorId: null, actorEmail: null, metadata: { secret: SECRET_B }, createdAt: W('2026-02-03') },
  ]);

  const mAssign = (id: string, extra: Record<string, unknown> = {}) => ({
    id, level: 'campaign', campaignId: 'camp-1', adSetId: null, adId: null,
    productId: 'prod-1', source: 'manual', confidence: null, createdBy: null,
    createdAt: W('2026-01-25'), updatedAt: W('2026-01-26'), ...extra,
  });
  await h.seed(TENANT_A, 'MarketingProductAssignment', [
    mAssign('asg-1', { confidence: '0.950' }),
    mAssign('asg-2', { productId: 'prod-b-only', createdAt: W('2026-01-27') }),
    mAssign('asg-3', { level: 'adset', campaignId: null, adSetId: 'adset-1', productId: 'prod-2' }),
    mAssign('asg-4', { level: 'ad', campaignId: null, adId: 'ad-1' }),
  ]);
  await h.seed(TENANT_B, 'MarketingProductAssignment', [mAssign('asg-1', { productId: 'prod-b-only' })]);

  const funding = (id: string, extra: Record<string, unknown> = {}) => ({
    id, platform: 'facebook', adAccountId: 'acct-1', paymentId: null,
    fundingType: 'paid', fundingSource: 'BANK', fundingDate: W('2026-02-01'),
    currency: 'USD', currencyAmount: '100.0000', baseCurrency: 'BDT',
    baseAmount: '12000.00', effectiveRate: '120.0000', feeAmount: null,
    taxAmount: null, reference: null, remarks: null, journalEntryId: null,
    status: 'posted', createdBy: null, postedAt: W('2026-02-01'),
    createdAt: W('2026-02-01'), updatedAt: W('2026-02-02'), ...extra,
  });
  await h.seed(TENANT_A, 'MarketingFundingEntry', [
    funding('fund-1'),
    funding('fund-2', { adAccountId: 'acct-2', fundingDate: W('2026-01-30'), currencyAmount: '10.5000', baseAmount: '1260.00', feeAmount: '0.2500' }),
  ]);
  await h.seed(TENANT_B, 'MarketingFundingEntry', [funding('fund-1', { baseAmount: '99999.00' })]);
  const ledger = (id: string, extra: Record<string, unknown> = {}) => ({
    id, fundingEntryId: 'fund-1', adAccountId: 'acct-1', fundingType: 'paid',
    receivedAmount: '100.0000', remainingAmount: '40.0000',
    effectiveRate: '120.0000', consumedAmount: '60.0000', status: 'confirmed',
    createdAt: W('2026-02-01'), updatedAt: W('2026-02-02'), ...extra,
  });
  await h.seed(TENANT_A, 'MarketingFundingLedger', [
    ledger('led-1'),
    ledger('led-2', { fundingEntryId: 'fund-2', adAccountId: 'acct-2', receivedAmount: '10.5000', remainingAmount: '10.5000', consumedAmount: '0.0000' }),
    ledger('led-3', { fundingEntryId: 'fund-b-only', receivedAmount: '5.0000', remainingAmount: '5.0000', consumedAmount: '0.0000', createdAt: W('2026-02-03') }),
  ]);
  await h.seed(TENANT_B, 'MarketingFundingLedger', [ledger('led-1', { remainingAmount: '999.0000' })]);

  const account = (id: string, code: string, extra: Record<string, unknown> = {}) => ({
    id, code, name: `Account ${id}`, type: 'asset', parentId: null,
    description: null, isActive: true, isGroup: false, isSystem: false,
    createdBy: null, updatedBy: null, createdAt: W('2026-01-01'),
    updatedAt: W('2026-01-01'), ...extra,
  });
  await h.seed(TENANT_A, 'Account', [
    account('acct-src', '1010'),
    account('acct-payable', '2110', { type: 'liability' }),
  ]);
  await h.seed(TENANT_B, 'Account', [
    account('acct-payable', '2110', { name: 'B Payable', type: 'liability' }),
    account('acct-b-only', '9999'),
  ]);
  const journal = (id: string, extra: Record<string, unknown> = {}) => ({
    id, entryNo: `JE-${id}`, periodId: 'per-1', entryDate: W('2026-02-01'),
    description: `Journal ${id}`, totalDebit: '6000.00', totalCredit: '6000.00',
    isOpening: false, referenceNo: null, createdBy: null, updatedBy: null,
    createdAt: W('2026-02-01'), updatedAt: W('2026-02-01'), ...extra,
  });
  await h.seed(TENANT_A, 'JournalEntry', [journal('je-1')]);
  await h.seed(TENANT_B, 'JournalEntry', [
    journal('je-1', { description: 'B Journal' }),
    journal('je-b-only'),
  ]);
  const line = (id: string, extra: Record<string, unknown> = {}) => ({
    id, entryId: 'je-1', accountId: 'acct-payable', debit: '0.00',
    credit: '7000.00', description: null, createdAt: W('2026-02-01'),
    updatedAt: W('2026-02-01'), ...extra,
  });
  await h.seed(TENANT_A, 'JournalEntryLine', [
    line('line-1'),
    line('line-2', { credit: '0.00' }),
    line('line-3', { entryId: 'je-b-only', credit: '555.00' }), // corrupt join
    line('line-4', { accountId: 'acct-src', credit: '111.00' }),
  ]);
  await h.seed(TENANT_B, 'JournalEntryLine', [line('line-1', { credit: '9999.00' })]);

  const payment = (id: string, extra: Record<string, unknown> = {}) => ({
    id, adAccountId: 'acct-1', providerPaymentId: null,
    platformAmount: '50.0000', platformCurrency: 'USD', actualCost: '6000.00',
    baseCurrency: 'BDT', effectiveRate: '120.0000', feeAmount: null,
    taxAmount: null, processingFee: null, sourceAccountId: 'acct-src',
    paymentDate: W('2026-02-03'), status: 'reconciled', notes: null,
    journalEntryId: 'je-1', reconciledAt: W('2026-02-03'),
    createdAt: W('2026-02-03'), updatedAt: W('2026-02-04'), ...extra,
  });
  await h.seed(TENANT_A, 'MarketingPayment', [
    payment('pay-1'),
    payment('pay-2', { status: 'pending', actualCost: null, effectiveRate: null, sourceAccountId: null, journalEntryId: null, reconciledAt: null, paymentDate: W('2026-02-02') }),
    payment('pay-3', { adAccountId: 'acct-2', actualCost: '0.00', paymentDate: W('2026-02-01') }),
    payment('pay-4', { sourceAccountId: 'acct-b-only', journalEntryId: 'je-b-only', actualCost: '10.00', paymentDate: W('2026-01-31') }),
  ]);
  await h.seed(TENANT_B, 'MarketingPayment', [payment('pay-1', { actualCost: '99999.00' })]);

  const setting = (key: string, value: string) => ({ key, value, updatedAt: W('2026-02-01') });
  await h.seed(TENANT_A, 'SystemSetting', [
    setting('marketing_campaign_aliases', JSON.stringify({ eid: 'camp-1' })),
    setting('district_charges', JSON.stringify({ Dhaka: 60, Chittagong: 120 })),
    setting('marketing_app_secret', SECRET_A),
  ]);
  await h.seed(TENANT_B, 'SystemSetting', [
    setting('marketing_campaign_aliases', JSON.stringify({ eid: 'camp-b-only' })),
    setting('district_charges', JSON.stringify({ Dhaka: 999 })),
    setting('marketing_app_secret', SECRET_B),
  ]);

  const attr = (id: string, orderId: string, extra: Record<string, unknown> = {}) => ({
    id, orderId, sessionId: null, campaignId: 'camp-1', adSetId: null,
    adId: null, confidence: 90, createdAt: W('2026-02-05'),
    updatedAt: W('2026-02-05'), ...extra,
  });
  await h.seed(TENANT_A, 'OrderAttribution', [
    attr('attr-1', 'ord-1'), attr('attr-2', 'ord-2'), attr('attr-3', 'ord-3'),
    attr('attr-4', 'ord-4', { campaignId: 'camp-2' }),
  ]);
  await h.seed(TENANT_B, 'OrderAttribution', [attr('attr-1', 'ord-b')]);
  const oi = (id: string, orderId: string, productId: string | null) => ({
    id, orderId, productId, quantity: 1, price: '100.00', createdAt: W('2026-02-05'),
  });
  await h.seed(TENANT_A, 'OrderItem', [
    oi('oi-1', 'ord-1', 'prod-1'), oi('oi-2', 'ord-2', 'prod-2'),
    oi('oi-3', 'ord-3', null), oi('oi-4', 'ord-4', 'prod-3'),
  ]);
  await h.seed(TENANT_B, 'OrderItem', [oi('oi-1', 'ord-1', 'prod-b-only')]);
}

beforeAll(async () => {
  h = await bootPacket10('packet14-13ef-schema.sql', 'packet14-13ef');
  stores = new StoresDrizzleRepository(h.db);
  marketing = new MarketingDrizzleRepository(h.db);
  delivery = new DeliveryAreasDrizzleRepository(h.db);
  await seedAll();
}, 120_000);

afterAll(async () => {
  await h?.stop();
});

describe('packet14 13f stores golden', () => {
  it('RLS posture: FORCE + policy on tenant tables, no-GUC 0, platform global', async () => {
    await expectRlsPosture(h, TENANT_TABLES, 'Store');
    const client = await h.oldPool.connect();
    try {
      const res = await client.query('SELECT count(*)::text AS n FROM "MarketingPlatform"');
      expect(res.rows[0].n).toBe('2'); // global registry, as production
    } finally {
      client.release();
    }
  });

  it('storeExists + productSyncStateInputs + failures + ingested + counts zero-diff', async () => {
    expect(await stores.storeExists(TENANT_A, 'store-1')).toBe(true);
    expect(await stores.storeExists(TENANT_A, 'store-b-only')).toBe(false);
    expect(await stores.storeExists(TENANT_B, 'store-b-only')).toBe(true);
    expect(await stores.storeExists(TENANT_C, 'store-1')).toBe(false);

    const inputs = await stores.productSyncStateInputs(TENANT_A, 'store-1');
    zd('assignments', await old(
      'SELECT "productId" FROM "ProductStoreAssignment" WHERE "storeId" = $1 AND available = true', ['store-1'],
    ), inputs.assignments);
    zd('mappings', await old(
      'SELECT "productId" FROM "StoreProductMapping" WHERE "storeId" = $1', ['store-1'],
    ), inputs.mappings);
    zd('items', await old(
      `SELECT "productId", status::text AS status, reason FROM "SyncRunItem"
       WHERE "storeId" = $1 AND "productId" IS NOT NULL
       ORDER BY "createdAt" DESC, id DESC LIMIT 5000`, ['store-1'],
    ), inputs.items);
    expect(inputs.items.map((i) => i.status)).toEqual(['SUCCESS', 'FAILED', 'SUCCESS']);
    const bInputs = await stores.productSyncStateInputs(TENANT_B, 'store-1');
    expect(bInputs.assignments).toEqual([{ productId: 'prod-3' }]);
    expect(bInputs.items).toEqual([{ productId: 'prod-1', status: 'FAILED', reason: 'B boom' }]);

    const failures = await stores.openWebhookFailures(TENANT_A, 'store-1');
    zd('open failures', conv(await old(
      `SELECT ${sel('f', FAILURE)} FROM "StoreWebhookFailure" f
       WHERE f."storeId" = $1 AND f.status = 'OPEN'
       ORDER BY f."lastSeenAt" DESC, f.id DESC`, ['store-1'],
    ), FAILURE), failures);
    noSecrets(failures);
    expect((await stores.openWebhookFailures(TENANT_B, 'store-1'))[0].payload)
      .toEqual({ externalOrderId: 'ext-b', secret: SECRET_B }); // B sees own only
    expect(await stores.openWebhookFailures(TENANT_C, 'store-1')).toEqual([]);

    expect(await stores.ingestedExternalOrderIds(TENANT_A, 'store-1', ['ext-1', 'ext-2']))
      .toEqual(['ext-1']); // ext-2 mapping is B's
    expect(await stores.ingestedExternalOrderIds(TENANT_A, 'store-1', [])).toEqual([]);

    const counts = await stores.syncStateCounts(TENANT_A, 'store-1');
    const oldOrders = await old(
      `SELECT count(*)::int AS total FROM "Order"
       WHERE "storeId" = $1 AND "externalOrderId" IS NOT NULL AND "trashedAt" IS NULL`, ['store-1'],
    );
    const oldAttempts = await old(
      `SELECT count(*)::int AS total FROM "SyncAttempt"
       WHERE "storeId" = $1 AND "objectType" = 'ORDER' AND status = 'PENDING'`, ['store-1'],
    );
    zd('counts', { orderTotal: oldOrders[0].total, orderPending: oldAttempts[0].total }, counts);
    expect(counts).toEqual({ orderTotal: 1, orderPending: 2 });
    expect(await stores.syncStateCounts(TENANT_C, 'store-1'))
      .toEqual({ orderTotal: 0, orderPending: 0 });
  });

  it('storeTabProducts: Decimal exact, literal %/_ ILIKE, Bangla, isolation', async () => {
    const ids = ['prod-1', 'prod-2', 'prod-3', 'prod-b-only'];
    const all = await stores.storeTabProducts(TENANT_A, ids, '');
    const oldAll = await old(
      `SELECT id, name, sku, status, "isActive", "basePrice"::text AS "basePrice",
              "salePrice"::text AS "salePrice" FROM "Product" WHERE id = ANY($1::text[])`,
      [ids],
    );
    zd('products', oldAll.map((r) => ({
      ...r,
      basePrice: new Prisma.Decimal(r.basePrice as string),
      salePrice: r.salePrice == null ? null : new Prisma.Decimal(r.salePrice as string),
    })), all);
    expect(all).toHaveLength(3); // prod-b-only never surfaces
    const p1 = all.find((p) => p.id === 'prod-1')!;
    expect(p1.basePrice).toBeInstanceOf(Prisma.Decimal);
    expect(String(p1.salePrice)).toBe('1200'); // 1200.00 exact, no float
    expect(all.find((p) => p.id === 'prod-2')!.salePrice).toBeNull();

    // Literal % in search: matches prod-1 name/sku, not everything.
    expect((await stores.storeTabProducts(TENANT_A, ids, '100%')).map((p) => p.id))
      .toEqual(['prod-1']);
    expect((await stores.storeTabProducts(TENANT_A, ids, 'PAN%1')).map((p) => p.id))
      .toEqual(['prod-1']);
    // Literal _ : Kurti_X only.
    expect((await stores.storeTabProducts(TENANT_A, ids, '_X')).map((p) => p.id))
      .toEqual(['prod-2']);
    // Bangla contains, case-insensitive latin.
    expect((await stores.storeTabProducts(TENANT_A, ids, 'পাঞ্জাবি')).map((p) => p.id).sort())
      .toEqual(['prod-1', 'prod-3']);
    expect((await stores.storeTabProducts(TENANT_A, ids, 'kurti')).map((p) => p.id))
      .toEqual(['prod-2']);
    const b = await stores.storeTabProducts(TENANT_B, ids, '');
    expect(b.map((p) => p.id).sort()).toEqual(['prod-1', 'prod-b-only']);
    expect(String(b.find((p) => p.id === 'prod-1')!.basePrice)).toBe('9999.99');
    expect(await stores.storeTabProducts(TENANT_C, ids, '')).toEqual([]);
  });

  it('pendingOrderAttempts + latestStoreHealthCheck zero-diff, tie + isolation', async () => {
    const pending = await stores.pendingOrderAttempts(TENANT_A, 'store-1');
    zd('pending', conv(await old(
      `SELECT ${sel('a', ATTEMPT)} FROM "SyncAttempt" a
       WHERE a."storeId" = $1 AND a."objectType" = 'ORDER' AND a.status = 'PENDING'
       ORDER BY a."createdAt" DESC, a.id DESC`, ['store-1'],
    ), ATTEMPT), pending);
    expect(pending.map((p) => p.id)).toEqual(['att-1', 'att-4']);

    const health = await stores.latestStoreHealthCheck(TENANT_A, 'store-1');
    zd('health', conv(await old(
      `SELECT ${sel('h', HEALTH)} FROM "StoreHealthCheck" h
       WHERE h."storeId" = $1 ORDER BY h."checkedAt" DESC, h.id DESC LIMIT 1`,
      ['store-1'],
    ), HEALTH)[0], health);
    expect(health!.id).toBe('hc-3'); // tie broken id DESC, B hc-9 invisible
    expect(await stores.latestStoreHealthCheck(TENANT_A, 'store-b-only')).toBeNull();
    expect((await stores.latestStoreHealthCheck(TENANT_B, 'store-1'))!.id).toBe('hc-9');
  });

  it('availabilityInputs + availabilityRulesInputs zero-diff (NATIVE/missing/corrupt)', async () => {
    const inputs = await stores.availabilityInputs(TENANT_A, 'prod-1');
    const oldProduct = await old(
      'SELECT id, status, "isActive", "categoryId" FROM "Product" WHERE id = $1', ['prod-1'],
    );
    const oldPcs = await old(
      'SELECT "categoryId" FROM "ProductCategory" WHERE "productId" = $1', ['prod-1'],
    );
    zd('product', { ...oldProduct[0], productCategories: oldPcs }, inputs.product);
    zd('stores', await old(
      `SELECT id, kind::text AS kind, name FROM "Store"
       ORDER BY "createdAt" ASC, id ASC`,
    ), inputs.stores);
    noSecrets(inputs);
    zd('assignments', await old(
      'SELECT "storeId", available FROM "ProductStoreAssignment" WHERE "productId" = $1',
      ['prod-1'],
    ), inputs.assignments);
    zd('rules', conv(await old(
      `SELECT ${sel('r', RULE)} FROM "StoreAvailabilityRule" r
       WHERE r."storeId" = ANY($1::text[])`,
      [inputs.stores.map((s) => s.id)],
    ), RULE), inputs.rules);
    zd('categories', await old('SELECT id, "parentId" FROM "Category"'), inputs.categories);
    expect(inputs.categories.map((c) => c.id).sort()).toEqual(['cat-1', 'cat-2']);
    expect(await stores.availabilityInputs(TENANT_A, 'prod-b-only'))
      .toEqual({ product: null, stores: [], assignments: [], rules: [], categories: [] });
    const bInputs = await stores.availabilityInputs(TENANT_B, 'prod-1');
    expect(bInputs.stores.map((s) => s.id).sort()).toEqual(['store-1', 'store-b-only']);
    expect(bInputs.product!.productCategories).toEqual([{ categoryId: 'cat-1' }]);

    for (const storeId of ['store-1', undefined] as const) {
      const got = await stores.availabilityRulesInputs(TENANT_A, storeId);
      const oldRules = conv(await old(
        `SELECT ${sel('r', RULE)} FROM "StoreAvailabilityRule" r
         ${storeId ? 'WHERE r."storeId" = $1' : ''}
         ORDER BY r."createdAt" ASC, r.id ASC`,
        storeId ? [storeId] : [],
      ), RULE);
      const oldCats = await old('SELECT id, name, slug, "parentId" FROM "Category"');
      zd(`rules ${storeId}`, {
        storeKind: storeId ? 'SHOPIFY' : null, rules: oldRules, categories: oldCats,
      }, got);
    }
    expect(await stores.availabilityRulesInputs(TENANT_A, 'store-2'))
      .toEqual({ storeKind: 'NATIVE', rules: [], categories: [] });
    expect(await stores.availabilityRulesInputs(TENANT_A, 'store-b-only'))
      .toEqual({ storeKind: null, rules: [], categories: [] });
  });

  it('webhookFailuresPage + webhookHealthInputs zero-diff, bounds + isolation', async () => {
    for (const [status, skip, take] of [
      [undefined, 0, 20], ['OPEN', 0, 1], ['OPEN', 1, 1], ['RESOLVED', 0, 20],
    ] as const) {
      const page = await stores.webhookFailuresPage(TENANT_A, 'store-1', status, skip, take);
      const params: unknown[] = ['store-1'];
      let where = 'f."storeId" = $1';
      if (status) { params.push(status); where += ` AND f.status = $${params.length}`; }
      const oldCount = await old(
        `SELECT count(*)::int AS total FROM "StoreWebhookFailure" f WHERE ${where}`, params,
      );
      const oldRows = conv(await old(
        `SELECT ${sel('f', FAILURE)} FROM "StoreWebhookFailure" f WHERE ${where}
         ORDER BY f."lastSeenAt" DESC, f.id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, take, skip],
      ), FAILURE);
      zd(`failures page ${status}/${skip}`, { data: oldRows, total: oldCount[0].total }, page);
    }
    await expect(stores.webhookFailuresPage(TENANT_A, 'store-1', 'NOPE', 0, 20))
      .rejects.toThrow(); // invalid enum label errors, never silent empty

    const oneHourAgo = new Date('2026-02-10T09:00:00.000Z');
    const oneDayAgo = new Date('2026-02-09T10:00:00.000Z');
    const health = await stores.webhookHealthInputs(
      TENANT_A, 'store-1', oneHourAgo, oneDayAgo, ['DEAD_LETTER'],
    );
    const bound = (d: Date) => d.toISOString();
    const cnt = async (sql: string, params: unknown[]) =>
      (await old(sql, params))[0].total as number;
    const oldStore = await old(
      `SELECT name, kind::text AS kind, status::text AS status,
              "healthState"::text AS "healthState",
              ("lastHealthCheckAt" AT TIME ZONE 'UTC') AS "lastHealthCheckAt"
       FROM "Store" WHERE id = $1`, ['store-1'],
    );
    zd('webhook health', {
      store: oldStore[0],
      deliveriesLastHour: await cnt(
        `SELECT count(*)::int AS total FROM "StoreWebhookDelivery"
         WHERE "storeId" = $1 AND "firstSeenAt" >= ($2::timestamptz AT TIME ZONE 'UTC')`,
        ['store-1', bound(oneHourAgo)]),
      deliveriesLast24h: await cnt(
        `SELECT count(*)::int AS total FROM "StoreWebhookDelivery"
         WHERE "storeId" = $1 AND "firstSeenAt" >= ($2::timestamptz AT TIME ZONE 'UTC')`,
        ['store-1', bound(oneDayAgo)]),
      lastDelivery: (await old(
        `SELECT ("firstSeenAt" AT TIME ZONE 'UTC') AS "firstSeenAt", topic
         FROM "StoreWebhookDelivery" WHERE "storeId" = $1
         ORDER BY "firstSeenAt" DESC, id DESC LIMIT 1`, ['store-1']))[0],
      runsLastHour: await old(
        `SELECT "createdCount", "updatedCount", "skippedCount", "failedCount"
         FROM "SyncRun" WHERE "storeId" = $1 AND scope = 'ORDER_INGEST'
         AND "startedAt" >= ($2::timestamptz AT TIME ZONE 'UTC')`,
        ['store-1', bound(oneHourAgo)]),
      lastRun: (await old(
        `SELECT id, status::text AS status,
                ("startedAt" AT TIME ZONE 'UTC') AS "startedAt",
                ("finishedAt" AT TIME ZONE 'UTC') AS "finishedAt", "failedCount"
         FROM "SyncRun" WHERE "storeId" = $1 AND scope = 'ORDER_INGEST'
         ORDER BY "startedAt" DESC, id DESC LIMIT 1`, ['store-1']))[0],
      openIssues: await old(
        `SELECT code, message, occurrences,
                ("lastSeenAt" AT TIME ZONE 'UTC') AS "lastSeenAt"
         FROM "StoreSyncIssue" WHERE "storeId" = $1 AND status = 'OPEN'
         AND (code = ANY($2::text[]) OR code LIKE 'WEBHOOK%' ESCAPE '\\')
         ORDER BY "lastSeenAt" DESC, id DESC LIMIT 5`,
        ['store-1', ['DEAD_LETTER']]),
      intakeFailures24h: await cnt(
        `SELECT count(*)::int AS total FROM "StoreWebhookFailure"
         WHERE "storeId" = $1 AND status = 'OPEN'
         AND "lastSeenAt" >= ($2::timestamptz AT TIME ZONE 'UTC')`,
        ['store-1', bound(oneDayAgo)]),
      lastIntakeFailure: (await old(
        `SELECT ("lastSeenAt" AT TIME ZONE 'UTC') AS "lastSeenAt", reason
         FROM "StoreWebhookFailure" WHERE "storeId" = $1 AND status = 'OPEN'
         ORDER BY "lastSeenAt" DESC, id DESC LIMIT 1`, ['store-1']))[0],
    }, health);
    expect(health.deliveriesLastHour).toBe(1);
    expect(health.deliveriesLast24h).toBe(2);
    expect(health.openIssues.map((i) => i.code))
      .toEqual(['WEBHOOK_SIGNATURE', 'DEAD_LETTER']);
    noSecrets(health);
    const missing = await stores.webhookHealthInputs(
      TENANT_A, 'store-b-only', oneHourAgo, oneDayAgo, [],
    );
    expect(missing.store).toBeNull();
    expect(missing.deliveriesLast24h).toBe(0);
    const bHealth = await stores.webhookHealthInputs(
      TENANT_B, 'store-1', oneHourAgo, oneDayAgo, ['DEAD_LETTER'],
    );
    expect(bHealth.store!.name).toBe('B Shop');
    expect(bHealth.runsLastHour[0].createdCount).toBe(99);
  });
});

async function oldPlatform(id: string) {
  const rows = await h.oldQuery(TENANT_A,
    `SELECT ${sel('p', PLATFORM)} FROM "MarketingPlatform" p WHERE p.id = $1`, [id]);
  return rows.length ? conv(rows, PLATFORM)[0] : null;
}
async function oldConnectionSelect(id: string) {
  const rows = await old(
    `SELECT id, status::text AS status, "providerUserId",
            ("createdAt" AT TIME ZONE 'UTC') AS "createdAt", "platformId"
     FROM "MarketingConnection" WHERE id = $1`, [id]);
  if (!rows.length) return null;
  const { platformId, ...rest } = rows[0];
  return { ...rest, platform: await oldPlatform(platformId as string) };
}

describe('packet14 13f marketing golden', () => {
  it('connectionsList/detail zero-diff, disconnected filter, secrets never returned', async () => {
    for (const includeDisconnected of [false, true]) {
      const list = await marketing.connectionsList(TENANT_A, includeDisconnected);
      const oldRows = conv(await old(
        `SELECT ${sel('c', CONN)},
                (SELECT count(*)::int FROM "AdAccount" a
                 WHERE a."connectionId" = c.id) AS "adAccountsCount"
         FROM "MarketingConnection" c
         ${includeDisconnected ? '' : "WHERE c.status <> 'disconnected'"}
         ORDER BY c."createdAt" DESC, c.id DESC`), CONN);
      const oldShape = [];
      for (const r of oldRows) {
        const { adAccountsCount, ...rest } = r;
        oldShape.push({
          ...rest,
          platform: await oldPlatform(r.platformId as string),
          _count: { adAccounts: adAccountsCount },
        });
      }
      zd(`connections ${includeDisconnected}`, oldShape, list);
      noSecrets(list);
    }
    const list = await marketing.connectionsList(TENANT_A, true);
    expect(list.map((c) => c.id)).toEqual(['conn-3', 'conn-2', 'conn-1']);
    expect(list[0].platform).toBeNull(); // plat-missing
    expect(list[2]._count).toEqual({ adAccounts: 2 }); // acct-3 is conn-missing
    const bList = await marketing.connectionsList(TENANT_B, true);
    expect(bList).toHaveLength(1);
    expect(bList[0].providerUserId).toBe('pu-b');
    noSecrets(bList);
    expect(await marketing.connectionsList(TENANT_C, true)).toEqual([]);

    const detail = await marketing.connectionDetail(TENANT_A, 'conn-1');
    const oldConn = conv(await old(
      `SELECT ${sel('c', CONN)} FROM "MarketingConnection" c WHERE c.id = $1`,
      ['conn-1']), CONN)[0];
    const oldAccts = conv(await old(
      `SELECT ${sel('a', ACCT)} FROM "AdAccount" a
       WHERE a."connectionId" = $1 ORDER BY a.id ASC`, ['conn-1']), ACCT);
    zd('connection detail', {
      ...oldConn, platform: await oldPlatform('plat-1'), adAccounts: oldAccts,
    }, detail);
    noSecrets(detail);
    expect(detail!.adAccounts.map((a: any) => a.id)).toEqual(['acct-1', 'acct-2']);
    expect(await marketing.connectionDetail(TENANT_C, 'conn-1')).toBeNull();
    expect((await marketing.connectionDetail(TENANT_B, 'conn-1'))!.providerUserId).toBe('pu-b');
  });

  it('adAccountsPage/detail zero-diff, inactive + connection filters, corrupt conn', async () => {
    for (const [page, perPage, connectionId, includeInactive] of [
      [1, 20, undefined, false], [1, 20, undefined, true],
      [1, 1, 'conn-1', true], [2, 1, 'conn-1', true],
    ] as const) {
      const got = await marketing.adAccountsPage(
        TENANT_A, page, perPage, connectionId, includeInactive);
      const params: unknown[] = [];
      const clauses: string[] = [];
      if (!includeInactive) clauses.push('a."isActive" = true');
      if (connectionId) { params.push(connectionId); clauses.push(`a."connectionId" = $${params.length}`); }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const oldCount = await old(
        `SELECT count(*)::int AS total FROM "AdAccount" a ${where}`, params);
      const oldRows = conv(await old(
        `SELECT ${sel('a', ACCT)},
                (SELECT count(*)::int FROM "MarketingCampaign" x WHERE x."adAccountId" = a.id) AS "campaignsCount",
                (SELECT count(*)::int FROM "MarketingFundingEntry" x WHERE x."adAccountId" = a.id) AS "fundingCount",
                (SELECT count(*)::int FROM "MarketingPayment" x WHERE x."adAccountId" = a.id) AS "paymentsCount"
         FROM "AdAccount" a ${where}
         ORDER BY a."createdAt" DESC, a.id DESC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, perPage, (page - 1) * perPage]), ACCT);
      const oldShape = [];
      for (const r of oldRows) {
        const { campaignsCount, fundingCount, paymentsCount, ...rest } = r;
        const sync = conv(await old(
          `SELECT ${sel('s', SYNCSTATUS)} FROM "MarketingSyncStatus" s
           WHERE s."adAccountId" = $1`, [r.id]), SYNCSTATUS);
        oldShape.push({
          ...rest,
          connection: await oldConnectionSelect(r.connectionId as string),
          _count: {
            campaigns: campaignsCount, fundingEntries: fundingCount,
            payments: paymentsCount,
          },
          syncStatus: sync[0] ?? null,
        });
      }
      zd(`adAccounts ${page}/${connectionId}/${includeInactive}`,
        { data: oldShape, total: oldCount[0].total }, got);
      noSecrets(got);
    }
    const detail = await marketing.adAccountDetail(TENANT_A, 'acct-1');
    const oldAcct = conv(await old(
      `SELECT ${sel('a', ACCT)} FROM "AdAccount" a WHERE a.id = $1`, ['acct-1']), ACCT)[0];
    const oldCamps = conv(await old(
      `SELECT ${sel('c', CAMP)} FROM "MarketingCampaign" c
       WHERE c."adAccountId" = $1 ORDER BY c.name ASC, c.id ASC`, ['acct-1']), CAMP);
    const oldSync = conv(await old(
      `SELECT ${sel('s', SYNCSTATUS)} FROM "MarketingSyncStatus" s
       WHERE s."adAccountId" = $1`, ['acct-1']), SYNCSTATUS)[0];
    zd('adAccount detail', {
      ...oldAcct, connection: await oldConnectionSelect('conn-1'),
      syncStatus: oldSync, campaigns: oldCamps,
    }, detail);
    expect(detail!.syncStatus!.status).toBe('idle'); // not B's error row
    const corrupt = await marketing.adAccountDetail(TENANT_A, 'acct-3');
    expect(corrupt!.connection).toBeNull();
    expect(await marketing.adAccountDetail(TENANT_C, 'acct-1')).toBeNull();
  });

  it('campaignsPage filters + campaignDetail zero-diff, literal % search, corrupt acct', async () => {
    for (const filter of [
      {}, { status: 'ARCHIVED' }, { status: 'DELETED' }, { status: 'ACTIVE' },
      { search: '100%' }, { search: 'ঈদ' }, { adAccountId: 'acct-1' },
      { adAccountId: 'acct-b-only' },
    ] as const) {
      const got = await marketing.campaignsPage(TENANT_A, 1, 20, filter);
      const params: unknown[] = [];
      const clauses: string[] = [];
      if (filter.adAccountId) { params.push(filter.adAccountId); clauses.push(`c."adAccountId" = $${params.length}`); }
      if (filter.status === 'ARCHIVED') clauses.push(`(c.status = 'ARCHIVED' OR c."isArchived" = true)`);
      else if (filter.status === 'DELETED') clauses.push(`(c.status = 'DELETED' OR c."deletedFromProvider" = true)`);
      else if (filter.status) { params.push(filter.status); clauses.push(`c.status = $${params.length}`); }
      if (filter.search) {
        params.push(`%${filter.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
        clauses.push(`c.name ILIKE $${params.length} ESCAPE '\\'`);
      }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const oldCount = await old(
        `SELECT count(*)::int AS total FROM "MarketingCampaign" c ${where}`, params);
      const oldRows = conv(await old(
        `SELECT ${sel('c', CAMP)},
                a.id AS "adAccount__id", a.name AS "adAccount__name",
                a."providerAccountId" AS "adAccount__providerAccountId",
                (SELECT count(*)::int FROM "MarketingAdSet" x WHERE x."campaignId" = c.id) AS "adSetsCount",
                (SELECT count(*)::int FROM "OrderAttribution" x WHERE x."campaignId" = c.id) AS "attributionsCount"
         FROM "MarketingCampaign" c
         LEFT JOIN "AdAccount" a ON a.id = c."adAccountId"
         ${where} ORDER BY c."updatedAt" DESC, c.id DESC LIMIT 20 OFFSET 0`,
        params), CAMP);
      const oldShape = oldRows.map((r) => {
        const { adAccount__id, adAccount__name, adAccount__providerAccountId,
          adSetsCount, attributionsCount, ...rest } = r;
        return {
          ...rest,
          adAccount: adAccount__id == null ? null : {
            id: adAccount__id, name: adAccount__name,
            providerAccountId: adAccount__providerAccountId,
          },
          _count: { adSets: adSetsCount, orderAttributions: attributionsCount },
        };
      });
      zd(`campaigns ${JSON.stringify(filter)}`,
        { data: oldShape, total: oldCount[0].total }, got);
    }
    const all = await marketing.campaignsPage(TENANT_A, 1, 20, {});
    expect(all.data.map((c) => c.id)).toEqual(['camp-1', 'camp-2', 'camp-3', 'camp-4']);
    expect(all.data[2].adAccount).toBeNull(); // acct-b-only corrupt
    expect(String(all.data[0].dailyBudget)).toBe('100');
    expect(all.data[1].dailyBudget).toBeNull();
    expect((await marketing.campaignsPage(TENANT_B, 1, 20, {})).data
      .map((c) => c.id).sort()).toEqual(['camp-1', 'camp-b-only']);

    const detail = await marketing.campaignDetail(TENANT_A, 'camp-1');
    const oldCamp = conv(await old(
      `SELECT ${sel('c', CAMP)} FROM "MarketingCampaign" c WHERE c.id = $1`,
      ['camp-1']), CAMP)[0];
    const oldAcct = conv(await old(
      `SELECT ${sel('a', ACCT)} FROM "AdAccount" a WHERE a.id = $1`, ['acct-1']), ACCT)[0];
    const oldAdSets = conv(await old(
      `SELECT ${sel('s', ADSET)} FROM "MarketingAdSet" s
       WHERE s."campaignId" = $1 ORDER BY s.id ASC`, ['camp-1']), ADSET);
    const oldAds = conv(await old(
      `SELECT ${sel('d', AD)} FROM "MarketingAd" d
       WHERE d."adSetId" = ANY($1::text[]) ORDER BY d.id ASC`,
      [['adset-1', 'adset-2']]), AD);
    zd('campaign detail', {
      ...oldCamp,
      adAccount: { ...oldAcct, connection: await oldConnectionSelect('conn-1') },
      adSets: oldAdSets.map((s) => ({
        ...s, ads: oldAds.filter((a) => a.adSetId === s.id),
      })),
    }, detail);
    noSecrets(detail);
    expect((await marketing.campaignDetail(TENANT_A, 'camp-3'))!.adAccount).toBeNull();
    expect(await marketing.campaignDetail(TENANT_C, 'camp-1')).toBeNull();
  });

  it('entityAssignments/spendAggregates/product lookups zero-diff all levels', async () => {
    for (const [level, fk, ids] of [
      ['campaign', 'campaignId', ['camp-1', 'camp-b-only']],
      ['adset', 'adSetId', ['adset-1']],
      ['ad', 'adId', ['ad-1']],
    ] as const) {
      const got = await marketing.entityAssignments(TENANT_A, level, [...ids]);
      zd(`assignments ${level}`, conv(await old(
        `SELECT ${sel('pa', ASSIGN)} FROM "MarketingProductAssignment" pa
         WHERE pa.level = $1 AND pa."${fk}" = ANY($2::text[])
         ORDER BY pa."createdAt" ASC, pa.id ASC`, [level, [...ids]]), ASSIGN), got);
    }
    expect(String((await marketing.entityAssignments(TENANT_A, 'campaign', ['camp-1']))[0].confidence))
      .toBe('0.95');

    for (const [level, table, fk, ids] of [
      ['campaign', 'MarketingCampaignInsight', 'campaignId', ['camp-1', 'camp-2']],
      ['adset', 'MarketingAdSetInsight', 'adSetId', ['adset-1']],
      ['ad', 'MarketingAdInsight', 'adId', ['ad-1']],
    ] as const) {
      for (const [from, to] of [[undefined, undefined], ['2026-02-04', '2026-02-04']] as const) {
        const got = await marketing.entitySpendAggregates(TENANT_A, level, [...ids], from, to);
        const params: unknown[] = [[...ids]];
        const clauses = [`i."${fk}" = ANY($1::text[])`];
        if (from) { params.push(`${from}T00:00:00.000Z`); clauses.push(`i.date >= ($${params.length}::timestamptz AT TIME ZONE 'UTC')`); }
        if (to) { params.push(`${to}T00:00:00.000Z`); clauses.push(`i.date <= ($${params.length}::timestamptz AT TIME ZONE 'UTC')`); }
        const oldRows = await old(
          `SELECT i."${fk}" AS "entityId", sum(i.spend)::text AS spend,
                  sum(i.impressions)::text AS impressions,
                  sum(i.clicks)::text AS clicks,
                  sum(i.purchases)::text AS purchases
           FROM "${table}" i WHERE ${clauses.join(' AND ')} GROUP BY i."${fk}"`,
          params);
        zd(`spend ${level} ${from}`, oldRows.map((r) => ({
          entityId: r.entityId,
          _sum: {
            spend: r.spend == null ? null : new Prisma.Decimal(r.spend as string),
            impressions: r.impressions == null ? null : Number(r.impressions),
            clicks: r.clicks == null ? null : Number(r.clicks),
            purchases: r.purchases == null ? null : Number(r.purchases),
          },
        })).sort((x, y) => String(x.entityId).localeCompare(String(y.entityId))),
        [...got].sort((x, y) => x.entityId.localeCompare(y.entityId)));
      }
    }
    const campSpend = await marketing.entitySpendAggregates(
      TENANT_A, 'campaign', ['camp-1'], undefined, undefined);
    expect(String(campSpend[0]._sum.spend)).toBe('7.25'); // B 999 excluded
    expect(await marketing.entitySpendAggregates(TENANT_C, 'campaign', ['camp-1']))
      .toEqual([]);

    zd('product names', await old(
      'SELECT id, name FROM "Product" WHERE id = ANY($1::text[])',
      [['prod-1', 'prod-b-only']]),
    await marketing.productNamesByIds(TENANT_A, ['prod-1', 'prod-b-only']));
    zd('product slug scan', await old(
      'SELECT id, name, slug FROM "Product" ORDER BY id ASC LIMIT 5000'),
    await marketing.productSlugScan(TENANT_A));
  });

  it('insightsPage + auditPage zero-diff, date/account filters, corrupt campaign', async () => {
    for (const filter of [
      {}, { campaignId: 'camp-1' }, { adAccountId: 'acct-1' },
      { adAccountId: 'acct-b-only' },
      { fromDate: '2026-02-03', toDate: '2026-02-04' },
    ] as const) {
      const got = await marketing.insightsPage(TENANT_A, filter, 1, 20);
      const params: unknown[] = [];
      const clauses: string[] = [];
      let join = '';
      if (filter.campaignId) { params.push(filter.campaignId); clauses.push(`i."campaignId" = $${params.length}`); }
      if (filter.adAccountId) {
        join = 'JOIN "MarketingCampaign" c ON c.id = i."campaignId" ';
        params.push(filter.adAccountId);
        clauses.push(`c."adAccountId" = $${params.length}`);
      }
      if (filter.fromDate) { params.push(`${filter.fromDate}T00:00:00.000Z`); clauses.push(`i.date >= ($${params.length}::timestamptz AT TIME ZONE 'UTC')`); }
      if (filter.toDate) { params.push(`${filter.toDate}T23:59:59.000Z`); clauses.push(`i.date <= ($${params.length}::timestamptz AT TIME ZONE 'UTC')`); }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const oldCount = await old(
        `SELECT count(*)::int AS total FROM "MarketingCampaignInsight" i ${join}${where}`,
        params);
      const oldRows = conv(await old(
        `SELECT ${sel('i', INSIGHT)}, c2.id AS "campaign__id", c2.name AS "campaign__name"
         FROM "MarketingCampaignInsight" i
         LEFT JOIN "MarketingCampaign" c2 ON c2.id = i."campaignId"
         ${join}${where} ORDER BY i.date DESC, i.id DESC LIMIT 20 OFFSET 0`,
        params), INSIGHT);
      zd(`insights ${JSON.stringify(filter)}`, {
        data: oldRows.map((r) => {
          const { campaign__id, campaign__name, ...rest } = r;
          return {
            ...rest,
            campaign: campaign__id == null ? null
              : { id: campaign__id, name: campaign__name },
          };
        }),
        total: oldCount[0].total,
      }, got);
    }
    const all = await marketing.insightsPage(TENANT_A, {}, 1, 20);
    expect(all.data.map((i) => i.id)).toEqual(['ins-3', 'ins-2', 'ins-1', 'ins-4']);
    expect(all.data[0].campaign).toBeNull(); // camp-b-only corrupt
    expect(all.data[2].date).toEqual(new Date('2026-02-03T00:00:00.000Z'));
    expect(String(all.data[2].spend)).toBe('3');
    expect(all.data[2].cpm).toBeNull();

    const audit = await marketing.auditPage(TENANT_A, 1, 20);
    zd('audit', {
      data: conv(await old(
        `SELECT ${sel('a', AUDIT)} FROM "MarketingAuditLog" a
         ORDER BY a."createdAt" DESC, a.id DESC LIMIT 20 OFFSET 0`), AUDIT),
      total: 2,
    }, audit);
    noSecrets(audit);
    expect((await marketing.auditPage(TENANT_B, 1, 20)).data[0].action).toBe('b.action');
  });

  it('fundingEntriesPage + paymentsPage/detail + creditDueInputs zero-diff', async () => {
    for (const adAccountId of [undefined, 'acct-1'] as const) {
      const got = await marketing.fundingEntriesPage(TENANT_A, 1, 20, adAccountId);
      const oldRows = conv(await old(
        `SELECT ${sel('e', FUNDING)} FROM "MarketingFundingEntry" e
         ${adAccountId ? 'WHERE e."adAccountId" = $1' : ''}
         ORDER BY e."fundingDate" DESC, e."createdAt" DESC, e.id DESC LIMIT 20 OFFSET 0`,
        adAccountId ? [adAccountId] : []), FUNDING);
      const oldShape = [];
      for (const r of oldRows) {
        const acctRows = conv(await old(
          `SELECT ${sel('a', ACCT)} FROM "AdAccount" a WHERE a.id = $1`,
          [r.adAccountId]), ACCT);
        const ledgerRows = conv(await old(
          `SELECT ${sel('l', LEDGER)} FROM "MarketingFundingLedger" l
           WHERE l."fundingEntryId" = $1 ORDER BY l."createdAt" ASC, l.id ASC`,
          [r.id]), LEDGER);
        oldShape.push({ ...r, adAccount: acctRows[0] ?? null, ledger: ledgerRows });
      }
      zd(`funding ${adAccountId}`, { data: oldShape, total: oldRows.length }, got);
    }
    const funding = await marketing.fundingEntriesPage(TENANT_A, 1, 20);
    expect(String(funding.data[0].baseAmount)).toBe('12000');
    expect(funding.data[0].ledger.map((l: any) => l.id)).toEqual(['led-1']);

    const oldPaymentShape = async (rows: Record<string, unknown>[]) => {
      const out = [];
      for (const r of conv(rows, PAYMENT)) {
        const acctRows = conv(await old(
          `SELECT ${sel('a', ACCT)} FROM "AdAccount" a WHERE a.id = $1`,
          [r.adAccountId]), ACCT);
        const srcRows = r.sourceAccountId == null ? [] : conv(await old(
          `SELECT ${sel('a', ACCOUNT)} FROM "Account" a WHERE a.id = $1`,
          [r.sourceAccountId]), ACCOUNT);
        const jeRows = r.journalEntryId == null ? [] : conv(await old(
          `SELECT ${sel('j', JOURNAL)} FROM "JournalEntry" j WHERE j.id = $1`,
          [r.journalEntryId]), JOURNAL);
        out.push({
          ...r, adAccount: acctRows[0] ?? null,
          sourceAccount: srcRows[0] ?? null, journalEntry: jeRows[0] ?? null,
        });
      }
      return out;
    };
    for (const [adAccountId, status] of [
      [undefined, undefined], ['acct-1', undefined], [undefined, 'reconciled'],
    ] as const) {
      const got = await marketing.paymentsPage(TENANT_A, 1, 20, adAccountId, status);
      const params: unknown[] = [];
      const clauses: string[] = [];
      if (adAccountId) { params.push(adAccountId); clauses.push(`p."adAccountId" = $${params.length}`); }
      if (status) { params.push(status); clauses.push(`p.status = $${params.length}`); }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const oldCount = await old(
        `SELECT count(*)::int AS total FROM "MarketingPayment" p ${where}`, params);
      const oldRows = await old(
        `SELECT ${sel('p', PAYMENT)} FROM "MarketingPayment" p ${where}
         ORDER BY p."paymentDate" DESC, p.id DESC LIMIT 20 OFFSET 0`, params);
      zd(`payments ${adAccountId}/${status}`,
        { data: await oldPaymentShape(oldRows), total: oldCount[0].total }, got);
    }
    const pay4 = await marketing.paymentDetail(TENANT_A, 'pay-4');
    expect(pay4!.sourceAccount).toBeNull(); // acct-b-only corrupt
    expect(pay4!.journalEntry).toBeNull(); // je-b-only corrupt
    const pay1 = await marketing.paymentDetail(TENANT_A, 'pay-1');
    zd('payment detail', (await oldPaymentShape(await old(
      `SELECT ${sel('p', PAYMENT)} FROM "MarketingPayment" p WHERE p.id = $1`,
      ['pay-1'])))[0], pay1);
    expect(String(pay1!.actualCost)).toBe('6000');
    expect(await marketing.paymentDetail(TENANT_C, 'pay-1')).toBeNull();
    await expect(marketing.paymentsPage(TENANT_A, 1, 20, undefined, 'NOPE'))
      .rejects.toThrow(); // invalid enum label

    const credit = await marketing.creditDueInputs(TENANT_A, undefined, '2110');
    const oldAccts = conv(await old(
      `SELECT ${sel('a', ACCT)} FROM "AdAccount" a ORDER BY a.id ASC`), ACCT);
    const oldAccounts = [];
    for (const a of oldAccts) {
      oldAccounts.push({
        ...a,
        fundingLedger: conv(await old(
          `SELECT ${sel('l', LEDGER)} FROM "MarketingFundingLedger" l
           WHERE l."adAccountId" = $1 ORDER BY l.id ASC`, [a.id]), LEDGER),
      });
    }
    const oldPayable = await old(
      'SELECT id FROM "Account" WHERE code = $1', ['2110']);
    const oldLines = await old(
      `SELECT l.credit::text AS credit, je.description
       FROM "JournalEntryLine" l JOIN "JournalEntry" je ON je.id = l."entryId"
       WHERE l."accountId" = $1 AND l.credit > 0`, [oldPayable[0].id]);
    const oldReconciled = await old(
      `SELECT "adAccountId", "actualCost"::text AS "actualCost"
       FROM "MarketingPayment" WHERE status = 'reconciled' AND "actualCost" > 0`);
    zd('credit due', {
      accounts: oldAccounts,
      campaigns: await old(
        `SELECT id, "adAccountId" FROM "MarketingCampaign"
         WHERE "adAccountId" = ANY($1::text[])`,
        [oldAccts.map((a) => a.id)]),
      payableLines: oldLines.map((r) => ({
        credit: new Prisma.Decimal(r.credit as string),
        entry: { description: r.description },
      })),
      reconciledPayments: oldReconciled.map((r) => ({
        adAccountId: r.adAccountId,
        actualCost: new Prisma.Decimal(r.actualCost as string),
      })),
    }, credit);
    expect(credit.payableLines).toHaveLength(1); // zero + corrupt-join excluded
    expect(String(credit.payableLines[0].credit)).toBe('7000');
    expect(credit.reconciledPayments.map((p) => String(p.actualCost)).sort())
      .toEqual(['10', '6000']); // pay-3 zero excluded, B 99999 excluded
    const scoped = await marketing.creditDueInputs(TENANT_A, 'acct-2', '2110');
    expect(scoped.accounts.map((a) => a.id)).toEqual(['acct-2']);
    const noPayable = await marketing.creditDueInputs(TENANT_A, undefined, 'NOPE');
    expect(noPayable.payableLines).toEqual([]);
  });

  it('aliases + entityRead + assignmentsWithProductNames + attributionMix zero-diff', async () => {
    const alias = await marketing.campaignAliasSettingValue(TENANT_A);
    const oldAlias = await old(
      `SELECT value FROM "SystemSetting" WHERE key = $1`,
      ['marketing_campaign_aliases']);
    expect(alias).toBe(oldAlias[0].value);
    expect(alias).not.toContain(SECRET_A); // secret key never selected
    expect(await marketing.campaignAliasSettingValue(TENANT_B))
      .toBe(JSON.stringify({ eid: 'camp-b-only' }));
    expect(await marketing.campaignAliasSettingValue(TENANT_C)).toBeNull();
    zd('campaign names', await old(
      'SELECT id, name FROM "MarketingCampaign" WHERE id = ANY($1::text[])',
      [['camp-1', 'camp-b-only']]),
    await marketing.campaignNamesByIds(TENANT_A, ['camp-1', 'camp-b-only']));

    expect(await marketing.entityRead(TENANT_A, 'campaign', 'camp-1'))
      .toEqual({ name: 'ঈদ Sale 100%', landingUrl: null });
    expect(await marketing.entityRead(TENANT_A, 'adset', 'adset-1'))
      .toEqual({ name: 'AdSet adset-1', landingUrl: null });
    expect(await marketing.entityRead(TENANT_A, 'ad', 'ad-1'))
      .toEqual({ name: 'Ad ad-1', landingUrl: 'https://x.test/p' });
    expect(await marketing.entityRead(TENANT_A, 'campaign', 'camp-b-only')).toBeNull();
    expect((await marketing.entityRead(TENANT_B, 'campaign', 'camp-1'))!.name)
      .toBe('B Camp');

    const withNames = await marketing.assignmentsWithProductNames(
      TENANT_A, 'campaign', 'camp-1');
    const oldAssign = conv(await old(
      `SELECT ${sel('pa', ASSIGN)} FROM "MarketingProductAssignment" pa
       WHERE pa.level = $1 AND pa."campaignId" = $2
       ORDER BY pa."createdAt" ASC, pa.id ASC`, ['campaign', 'camp-1']), ASSIGN);
    const oldShape = [];
    for (const r of oldAssign) {
      const p = await old(
        'SELECT id, name, slug FROM "Product" WHERE id = $1', [r.productId]);
      oldShape.push({
        ...r, productName: p[0]?.name ?? null, productSlug: p[0]?.slug ?? null,
      });
    }
    zd('assignments with names', oldShape, withNames);
    expect(withNames[1].productName).toBeNull(); // prod-b-only corrupt
    expect(await marketing.assignmentsWithProductNames(TENANT_C, 'campaign', 'camp-1'))
      .toEqual([]);

    const mix = await marketing.attributionMixInputs(TENANT_A, 'campaign', 'camp-1');
    const oldAttr = await old(
      `SELECT "orderId" FROM "OrderAttribution"
       WHERE "campaignId" = $1 ORDER BY id ASC LIMIT 500`, ['camp-1']);
    const oldItems = await old(
      `SELECT "productId" FROM "OrderItem"
       WHERE "orderId" = ANY($1::text[]) AND "productId" IS NOT NULL`,
      [oldAttr.map((r) => r.orderId)]);
    zd('attribution mix', {
      orderIds: oldAttr.map((r) => r.orderId),
      itemProductIds: oldItems.map((r) => r.productId),
    }, mix);
    expect(mix.orderIds).toEqual(['ord-1', 'ord-2', 'ord-3']);
    expect(mix.itemProductIds.sort()).toEqual(['prod-1', 'prod-2']);
    expect(await marketing.attributionMixInputs(TENANT_A, 'campaign', 'camp-2'))
      .toEqual({ orderIds: ['ord-4'], itemProductIds: [] }); // <3: items not fetched
    expect((await marketing.attributionMixInputs(TENANT_B, 'campaign', 'camp-1')).orderIds)
      .toEqual(['ord-b']);
  });
});

describe('packet14 13e delivery golden', () => {
  it('district_charges settingByKey zero-diff + isolation + missing', async () => {
    const got = await delivery.settingByKey(TENANT_A, 'district_charges');
    const oldRows = await old(
      `SELECT tenant_id AS "tenantId", key, value,
              ("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"
       FROM "SystemSetting" WHERE key = $1`, ['district_charges']);
    zd('district charges', oldRows[0], got);
    expect(JSON.parse(got!.value)).toEqual({ Dhaka: 60, Chittagong: 120 });
    const b = await delivery.settingByKey(TENANT_B, 'district_charges');
    expect(JSON.parse(b!.value)).toEqual({ Dhaka: 999 });
    expect(await delivery.settingByKey(TENANT_C, 'district_charges')).toBeNull();
    expect(await delivery.settingByKey(TENANT_A, 'no_such_key')).toBeNull();
  });

  it('concurrent tenant mix: parallel stores+marketing reads never cross', async () => {
    const [aConn, bConn, aFail, bFail, aCamp, bCamp] = await Promise.all([
      marketing.connectionsList(TENANT_A, true),
      marketing.connectionsList(TENANT_B, true),
      stores.openWebhookFailures(TENANT_A, 'store-1'),
      stores.openWebhookFailures(TENANT_B, 'store-1'),
      marketing.campaignsPage(TENANT_A, 1, 20, {}),
      marketing.campaignsPage(TENANT_B, 1, 20, {}),
    ]);
    expect(aConn.every((c) => c.tenantId === TENANT_A)).toBe(true);
    expect(bConn.every((c) => c.tenantId === TENANT_B)).toBe(true);
    expect(aFail.every((f) => f.tenantId === TENANT_A)).toBe(true);
    expect(bFail.every((f) => f.tenantId === TENANT_B)).toBe(true);
    expect(aCamp.data.every((c) => c.tenantId === TENANT_A)).toBe(true);
    expect(bCamp.data.every((c) => c.tenantId === TENANT_B)).toBe(true);
    noSecrets([aConn, bConn, aCamp, bCamp]);
  });
});
