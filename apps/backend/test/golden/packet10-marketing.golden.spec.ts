import { MarketingDrizzleRepository } from '../../src/marketing/marketing-drizzle.repository';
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
 * Golden equivalence + isolation, packet10 owed golden:
 * 'marketing.reads' (28 Prisma sites). Every public method on
 * real embedded PG; Decimal aggregates asserted as exact
 * strings (never float), DATE columns as UTC-midnight Dates,
 * empty-window aggregates NULL (never Decimal(0)). B tenant
 * carries same-id campaign/order/session rows with different
 * money — A aggregates must never include them.
 */

const TABLES = [
  'AdAccount', 'JournalEntry', 'MarketingAd', 'MarketingAdInsight',
  'MarketingAdSet', 'MarketingAdSetInsight', 'MarketingCampaign',
  'MarketingCampaignInsight', 'MarketingConsumption',
  'MarketingCostAllocation', 'MarketingDailyProductCost',
  'MarketingDailySummary', 'MarketingFundingLedger',
  'MarketingProductAssignment', 'MarketingSession', 'Order',
  'OrderAttribution', 'OrderItem', 'Product', 'ProductMarketingCost',
];

const FROM = new Date('2026-02-01T00:00:00.000Z');
const TO = new Date('2026-02-28T23:59:59.000Z');
const EMPTY_FROM = new Date('2025-01-01T00:00:00.000Z');
const EMPTY_TO = new Date('2025-01-31T00:00:00.000Z');

let h: Packet10Db;
let repo: MarketingDrizzleRepository;

const dec = (v: unknown) => (v === null || v === undefined ? null : String(v));

async function seedAll(): Promise<void> {
  await h.seed(TENANT_A, 'AdAccount', [
    { id: 'acct-a1', name: 'Main Account', currency: 'BDT', status: 'ACTIVE', isActive: true, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
    { id: 'acct-a2', name: 'Second', currency: 'USD', status: 'ACTIVE', isActive: true, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_B, 'AdAccount', [
    { id: 'acct-a1', name: 'B Account', currency: 'BDT', status: 'ACTIVE', isActive: true, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_A, 'MarketingCampaign', [
    { id: 'camp-a1', adAccountId: 'acct-a1', name: 'Eid Campaign', status: 'ACTIVE', isArchived: false, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
    { id: 'camp-a2', adAccountId: 'acct-a2', name: 'Clearance', status: 'PAUSED', isArchived: false, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_B, 'MarketingCampaign', [
    { id: 'camp-a1', adAccountId: 'acct-a1', name: 'B Campaign', status: 'ACTIVE', isArchived: false, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_A, 'MarketingAdSet', [
    { id: 'adset-a1', campaignId: 'camp-a1', name: 'AdSet One', status: 'ACTIVE', isArchived: false, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_A, 'MarketingAd', [
    { id: 'ad-a1', adSetId: 'adset-a1', name: 'Ad One', status: 'ACTIVE', isArchived: false, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  const insight = (id: string, campaignId: string, date: string, spend: string, extra: Record<string, unknown> = {}) => ({
    id, campaignId, date, impressions: 1000, reach: 800, clicks: 50,
    spend, purchases: 4, purchaseValue: '6000.00', syncedAt: W('2026-02-10'), ...extra,
  });
  await h.seed(TENANT_A, 'MarketingCampaignInsight', [
    insight('ins-a1', 'camp-a1', '2026-02-03', '1000.50'),
    insight('ins-a2', 'camp-a1', '2026-02-04', '500.25', { impressions: 500, clicks: 25, purchases: 2, purchaseValue: '3000.00' }),
    insight('ins-a3', 'camp-a2', '2026-02-04', '200.00', { impressions: 200, clicks: 10, purchases: 1, purchaseValue: '900.00' }),
    insight('ins-out', 'camp-a1', '2026-03-05', '9999.00'),
  ]);
  await h.seed(TENANT_B, 'MarketingCampaignInsight', [
    insight('ins-b1', 'camp-a1', '2026-02-03', '7777.00'),
  ]);
  await h.seed(TENANT_A, 'MarketingAdSetInsight', [
    { id: 'asi-a1', adSetId: 'adset-a1', date: '2026-02-03', impressions: 900, clicks: 40, spend: '900.00', purchases: 3, purchaseValue: '4500.00', syncedAt: W('2026-02-10') },
  ]);
  await h.seed(TENANT_A, 'MarketingAdInsight', [
    { id: 'adi-a1', adId: 'ad-a1', date: '2026-02-03', impressions: 800, clicks: 30, spend: '800.00', purchases: 3, purchaseValue: '4500.00', syncedAt: W('2026-02-10') },
  ]);
  await h.seed(TENANT_A, 'Product', [
    { id: 'prod-a1', name: 'পাঞ্জাবি', slug: 'p', type: 'simple', basePrice: '1500.00', effectivePrice: '1500.00', stock: 5, availabilityMode: 'MANAGED_STOCK', isActive: true, status: 'active', createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_A, 'Order', [
    { id: 'ord-a1', displayId: 'ORD-1', kind: 'SALE', subtotal: '3000.00', total: '3100.50', createdAt: W('2026-02-05'), updatedAt: W('2026-02-05') },
    { id: 'ord-a2', displayId: 'ORD-2', kind: 'SALE', subtotal: '1000.00', total: '1000.00', createdAt: W('2026-02-06'), updatedAt: W('2026-02-06') },
    { id: 'ord-plain', displayId: 'ORD-3', kind: 'SALE', subtotal: '500.00', total: '500.00', createdAt: W('2026-02-06'), updatedAt: W('2026-02-06') },
  ]);
  await h.seed(TENANT_B, 'Order', [
    { id: 'ord-a1', displayId: 'ORD-B', kind: 'SALE', subtotal: '1.00', total: '99999.00', createdAt: W('2026-02-05'), updatedAt: W('2026-02-05') },
  ]);
  await h.seed(TENANT_A, 'OrderItem', [
    { id: 'oi-a1', orderId: 'ord-a1', productId: 'prod-a1', quantity: 2, price: '1500.00', createdAt: W('2026-02-05') },
    { id: 'oi-a2', orderId: 'ord-a1', productId: 'prod-gone', quantity: 1, price: '100.50', createdAt: W('2026-02-05') },
  ]);
  await h.seed(TENANT_A, 'MarketingSession', [
    { id: 'sess-a1', visitorId: 'vis-1', sessionToken: 'tok-1', fbclid: 'fb-1', utmSource: 'facebook', utmCampaign: 'eid', campaignId: 'camp-a1', adSetId: 'adset-a1', adId: 'ad-a1', startedAt: W('2026-02-05'), createdAt: W('2026-02-05'), updatedAt: W('2026-02-05') },
    { id: 'sess-a2', visitorId: 'vis-2', sessionToken: 'tok-2', utmCampaign: 'other', campaignId: null, startedAt: W('2026-02-06'), createdAt: W('2026-02-06'), updatedAt: W('2026-02-06') },
  ]);
  await h.seed(TENANT_B, 'MarketingSession', [
    { id: 'sess-a1', visitorId: 'vis-b', sessionToken: 'tok-b', utmCampaign: 'eid', campaignId: 'camp-a1', startedAt: W('2026-02-05'), createdAt: W('2026-02-05'), updatedAt: W('2026-02-05') },
  ]);
  await h.seed(TENANT_A, 'OrderAttribution', [
    { id: 'attr-a1', orderId: 'ord-a1', sessionId: 'sess-a1', campaignId: 'camp-a1', adSetId: 'adset-a1', adId: 'ad-a1', confidence: 95, method: 'fbclid', attributionVersion: 2, attributedAt: W('2026-02-05'), updatedAt: W('2026-02-05') },
    { id: 'attr-a2', orderId: 'ord-a2', sessionId: null, campaignId: 'camp-a2', confidence: 60, method: 'utm', attributionVersion: 2, attributedAt: W('2026-02-06'), updatedAt: W('2026-02-06') },
  ]);
  await h.seed(TENANT_B, 'OrderAttribution', [
    { id: 'attr-b1', orderId: 'ord-a1', sessionId: 'sess-a1', campaignId: 'camp-a1', confidence: 10, method: 'manual', attributionVersion: 1, attributedAt: W('2026-02-05'), updatedAt: W('2026-02-05') },
  ]);
  await h.seed(TENANT_A, 'MarketingCostAllocation', [
    { id: 'alloc-a1', orderId: 'ord-a1', attributionId: 'attr-a1', campaignId: 'camp-a1', allocatedSpend: '1500.75', allocatedCost: '1500.75', allocationMethod: 'product_value', calculatedAt: W('2026-02-07') },
    { id: 'alloc-a2', orderId: 'ord-a2', attributionId: 'attr-a2', campaignId: 'camp-a2', allocatedSpend: '200.00', allocatedCost: '200.00', allocationMethod: 'equal', calculatedAt: W('2026-02-07') },
  ]);
  await h.seed(TENANT_A, 'ProductMarketingCost', [
    { id: 'pmc-a1', orderItemId: 'oi-a1', allocationId: 'alloc-a1', marketingCost: '1400.00', allocationRatio: '0.9333', calculatedAt: W('2026-02-07') },
    { id: 'pmc-a2', orderItemId: 'oi-a2', allocationId: 'alloc-a1', marketingCost: '100.75', allocationRatio: '0.0667', calculatedAt: W('2026-02-07') },
  ]);
  await h.seed(TENANT_A, 'MarketingConsumption', [
    { id: 'cons-a1', ledgerId: 'led-a1', campaignId: 'camp-a1', consumedAmount: '1500.75', calculatedCost: '1500.75', spendDate: '2026-02-04', source: 'sync', allocatedAt: W('2026-02-07') },
  ]);
  await h.seed(TENANT_A, 'MarketingDailySummary', [
    { id: 'sum-a1', adAccountId: 'acct-a1', date: '2026-02-03', spend: '1000.50', purchases: 4, purchaseValue: '6000.00', orders: 3, revenue: '9000.00', marketingCost: '1000.50', profit: '2000.00', calculatedAt: W('2026-02-10') },
    { id: 'sum-a2', adAccountId: 'acct-a1', date: '2026-02-04', spend: '700.25', purchases: 3, purchaseValue: '3900.00', orders: 2, revenue: null, marketingCost: null, profit: null, calculatedAt: W('2026-02-10') },
  ]);
  await h.seed(TENANT_A, 'JournalEntry', [
    { id: 'je-a1', entryNo: 'JE-1', entryDate: W('2026-02-02'), description: 'Funding', totalDebit: '50000.00', totalCredit: '50000.00', referenceNo: 'FUND-001', createdAt: W('2026-02-02'), updatedAt: W('2026-02-02') },
    { id: 'je-a2', entryNo: 'JE-2', entryDate: W('2026-02-03'), description: 'Other', totalDebit: '10.00', totalCredit: '10.00', referenceNo: 'SALE-001', createdAt: W('2026-02-03'), updatedAt: W('2026-02-03') },
  ]);
  await h.seed(TENANT_A, 'MarketingProductAssignment', [
    { id: 'assign-a1', level: 'campaign', campaignId: 'camp-a1', productId: 'prod-a1', source: 'manual', createdAt: W('2026-01-02'), updatedAt: W('2026-01-02') },
    { id: 'assign-a2', level: 'adset', adSetId: 'adset-a1', productId: 'prod-a1', source: 'auto', createdAt: W('2026-01-02'), updatedAt: W('2026-01-02') },
    { id: 'assign-a3', level: 'ad', adId: 'ad-a1', productId: 'prod-gone', source: 'auto', createdAt: W('2026-01-02'), updatedAt: W('2026-01-02') },
  ]);
  await h.seed(TENANT_A, 'MarketingDailyProductCost', [
    { id: 'snap-a1', productId: 'prod-a1', date: '2026-02-03', spend: '1000.50', revenue: '6000.00', cost: '3200.00', profit: '1799.50', orders: 4, quantity: 8, createdAt: W('2026-02-10'), updatedAt: W('2026-02-10') },
    { id: 'snap-a2', productId: 'prod-a2', date: '2026-02-03', spend: '10.00', revenue: null, cost: null, profit: null, orders: 0, quantity: 0, createdAt: W('2026-02-10'), updatedAt: W('2026-02-10') },
  ]);
  await h.seed(TENANT_A, 'MarketingFundingLedger', [
    { id: 'led-a1', fundingEntryId: 'fe-1', adAccountId: 'acct-a1', fundingType: 'paid', receivedAmount: '50000.00', remainingAmount: '48499.25', consumedAmount: '1500.75', status: 'partially_consumed', createdAt: W('2026-02-02'), updatedAt: W('2026-02-07') },
    { id: 'led-a2', fundingEntryId: 'fe-2', adAccountId: 'acct-a1', fundingType: 'promotional', receivedAmount: '1000.00', remainingAmount: '1000.00', consumedAmount: '0.00', status: 'confirmed', createdAt: W('2026-02-02'), updatedAt: W('2026-02-02') },
  ]);
  await h.seed(TENANT_B, 'MarketingFundingLedger', [
    { id: 'led-b1', fundingEntryId: 'fe-b', adAccountId: 'acct-a1', fundingType: 'paid', receivedAmount: '1.00', remainingAmount: '1.00', consumedAmount: '0.00', status: 'confirmed', createdAt: W('2026-02-02'), updatedAt: W('2026-02-02') },
  ]);
}

beforeAll(async () => {
  h = await bootPacket10('packet10-marketing-schema.sql', 'packet10-marketing');
  repo = new MarketingDrizzleRepository(h.db);
  await seedAll();
}, 120_000);

afterAll(async () => {
  await h?.stop();
}, 60_000);

describe('marketing.reads golden', () => {
  it('kpis exact Decimal aggregates; B money excluded; empty window NULLs', async () => {
    const k = await repo.kpis(TENANT_A, FROM, TO);
    expect(dec(k.spend._sum.spend)).toBe('1700.75');
    expect(k.spend._sum.impressions).toBe(1700);
    expect(k.spend._sum.clicks).toBe(85);
    expect(k.spend._sum.purchases).toBe(7);
    expect(dec(k.spend._sum.purchaseValue)).toBe('9900');
    expect(k.orderAgg._count).toBe(2);
    expect(dec(k.orderAgg._sum.total)).toBe('4100.5');
    expect(dec(k.allocationStats._sum.allocatedCost)).toBe('1700.75');

    const old = await h.oldQuery(
      TENANT_A,
      `SELECT sum(spend)::text AS spend FROM "MarketingCampaignInsight"
       WHERE date >= $1::date AND date <= $2::date`,
      ['2026-02-01', '2026-02-28'],
    );
    // Raw wire text keeps DECIMAL(14,4) scale; Prisma.Decimal
    // (both paths) normalises to '1700.75' — same value.
    expect(old[0].spend).toBe('1700.7500');

    const empty = await repo.kpis(TENANT_A, EMPTY_FROM, EMPTY_TO);
    expect(empty.spend._sum.spend).toBeNull();
    expect(empty.orderAgg).toEqual({ _count: 0, _sum: { total: null } });
    expect(empty.allocationStats._sum.allocatedCost).toBeNull();

    const bk = await repo.kpis(TENANT_B, FROM, TO);
    expect(dec(bk.spend._sum.spend)).toBe('7777');
    expect(dec(bk.orderAgg._sum.total)).toBe('99999');
  });

  it('campaignPerformance own/missing/cross-tenant-name', async () => {
    const cp = await repo.campaignPerformance(TENANT_A, 'camp-a1', FROM, TO);
    expect(cp.campaign).toEqual({ id: 'camp-a1', name: 'Eid Campaign', status: 'ACTIVE' });
    expect(dec(cp.insights._sum.spend)).toBe('1500.75');
    expect(dec(cp.consumptions._sum.calculatedCost)).toBe('1500.75');
    expect(dec(cp.consumptions._sum.consumedAmount)).toBe('1500.75');
    expect(cp.attributions._count).toBe(1);
    expect(dec(cp.attributions._sum.total)).toBe('3100.5');

    const missing = await repo.campaignPerformance(TENANT_A, 'nope', FROM, TO);
    expect(missing.campaign).toBeNull();
    expect(missing.insights._sum.spend).toBeNull();
    expect(missing.attributions).toEqual({ _count: 0, _sum: { total: null } });

    const bcp = await repo.campaignPerformance(TENANT_B, 'camp-a1', FROM, TO);
    expect(bcp.campaign?.name).toBe('B Campaign');
    expect(dec(bcp.insights._sum.spend)).toBe('7777');
  });

  it('dailySummaries DATE->UTC midnight, nullable Decimals', async () => {
    const rows = await repo.dailySummaries(TENANT_A, FROM, TO);
    expect(rows).toHaveLength(2);
    expect(rows[0].date.toISOString()).toBe('2026-02-03T00:00:00.000Z');
    expect(dec(rows[0].spend)).toBe('1000.5');
    expect(dec(rows[1].spend)).toBe('700.25');
    expect(rows[1].revenue).toBeNull();
    expect(rows[1].orders).toBe(2);
    expect(await repo.dailySummaries(TENANT_B, FROM, TO)).toEqual([]);
  });

  it('profitability + fundingJournalEntries FUND- prefix only', async () => {
    const p = await repo.profitability(TENANT_A, FROM, TO);
    expect(p.revenueRows._count).toBe(2);
    expect(dec(p.revenueRows._sum.total)).toBe('4100.5');
    expect(dec(p.marketingCostStat._sum.allocatedCost)).toBe('1700.75');
    expect(dec(p.platformSpend._sum.spend)).toBe('1700.75');
    expect(p.platformSpend._sum.purchases).toBe(7);

    const je = await repo.fundingJournalEntries(TENANT_A, FROM, TO);
    expect(je).toHaveLength(1);
    expect(je[0].entryNo).toBe('JE-1');
    expect(dec(je[0].totalDebit)).toBe('50000');
    expect(je[0].entryDate.toISOString()).toBe('2026-02-02T10:00:00.000Z');
    expect(await repo.fundingJournalEntries(TENANT_B, FROM, TO)).toEqual([]);
  });

  it('intelligence attributions/items/product-null/allocations/costs', async () => {
    const intel = await repo.intelligence(TENANT_A, FROM, TO);
    expect(intel.attributions).toHaveLength(2);
    const first = intel.attributions[0];
    expect(first.method).toBe('fbclid');
    expect(dec(first.order.total)).toBe('3100.5');
    expect(first.order.items.map((i) => i.id)).toEqual(['oi-a1', 'oi-a2']);
    expect(first.order.items[0].product).toEqual({ id: 'prod-a1', name: 'পাঞ্জাবি' });
    expect(first.order.items[1].product).toBeNull();
    expect(dec(first.order.items[1].price)).toBe('100.5');
    expect(intel.allocations).toHaveLength(2);
    expect(dec(intel.allocations[0].allocatedCost)).toBe('1500.75');
    expect(intel.allocations[0].productCosts.map((c) => dec(c.marketingCost)))
      .toEqual(['1400', '100.75']);
    expect(intel.purchases._sum.purchases).toBe(7);
    const bIntel = await repo.intelligence(TENANT_B, FROM, TO);
    expect(bIntel.attributions).toHaveLength(1);
    expect(dec(bIntel.attributions[0].order.total)).toBe('99999');
    expect(bIntel.allocations).toEqual([]);
  });

  it('listSessions/listAttributions paging, filters, includes, isolation', async () => {
    const sessions = await repo.listSessions(TENANT_A, 1, 10);
    expect(sessions.total).toBe(2);
    expect(sessions.data.map((s) => s.id)).toEqual(['sess-a2', 'sess-a1']);
    const s1 = sessions.data.find((s) => s.id === 'sess-a1')!;
    expect(s1.campaign).toEqual({ id: 'camp-a1', name: 'Eid Campaign' });
    expect(s1.orderAttributions).toEqual([{ orderId: 'ord-a1' }]);
    expect(s1.tenantId).toBe(TENANT_A);
    const filtered = await repo.listSessions(TENANT_A, 1, 10, 'eid');
    expect(filtered.total).toBe(1);
    const page2 = await repo.listSessions(TENANT_A, 2, 1);
    expect(page2.data.map((s) => s.id)).toEqual(['sess-a1']);
    const bSessions = await repo.listSessions(TENANT_B, 1, 10);
    expect(bSessions.data[0].visitorId).toBe('vis-b');
    expect(bSessions.data[0].campaign).toEqual({ id: 'camp-a1', name: 'B Campaign' });

    const attrs = await repo.listAttributions(TENANT_A, 1, 10);
    expect(attrs.total).toBe(2);
    expect(attrs.data.map((a) => a.id)).toEqual(['attr-a2', 'attr-a1']);
    const a1 = attrs.data.find((a) => a.id === 'attr-a1')!;
    const order = a1.order as Record<string, unknown>;
    expect(order.displayId).toBe('ORD-1');
    expect(dec(order.total)).toBe('3100.5');
    expect(a1.campaign).toEqual({ id: 'camp-a1', name: 'Eid Campaign' });
    expect((await repo.listAttributions(TENANT_A, 1, 10, 'camp-a2')).total).toBe(1);
    const bAttrs = await repo.listAttributions(TENANT_B, 1, 10);
    expect(bAttrs.total).toBe(1);
    expect((bAttrs.data[0].order as Record<string, unknown>).displayId).toBe('ORD-B');
  });

  it('spendByLevel campaign/adset/ad + account filter + assignments', async () => {
    const camp = await repo.spendByLevel(TENANT_A, 'campaign', FROM, TO);
    expect(camp.grouped.map((g) => g.campaignId)).toEqual(['camp-a1', 'camp-a2']);
    expect(dec((camp.grouped[0]._sum as Record<string, unknown>).spend)).toBe('1500.75');
    expect(camp.names.get('camp-a1')).toBe('Eid Campaign');
    expect(camp.assignments.get('camp-a1')).toEqual([
      { productId: 'prod-a1', productName: 'পাঞ্জাবি', source: 'manual' },
    ]);
    const filtered = await repo.spendByLevel(TENANT_A, 'campaign', FROM, TO, 'acct-a2');
    expect(filtered.grouped.map((g) => g.campaignId)).toEqual(['camp-a2']);
    const noWindow = await repo.spendByLevel(TENANT_A, 'campaign', undefined, undefined);
    expect(dec((noWindow.grouped[0]._sum as Record<string, unknown>).spend)).toBe('11499.75');

    const adset = await repo.spendByLevel(TENANT_A, 'adset', FROM, TO, 'acct-a1');
    expect(adset.grouped.map((g) => g.adSetId)).toEqual(['adset-a1']);
    expect(adset.names.get('adset-a1')).toBe('AdSet One');
    expect(adset.assignments.get('adset-a1')?.[0].source).toBe('auto');

    const ad = await repo.spendByLevel(TENANT_A, 'ad', FROM, TO, 'acct-a1');
    expect(ad.grouped.map((g) => g.adId)).toEqual(['ad-a1']);
    expect(ad.names.get('ad-a1')).toBe('Ad One');
    expect(ad.assignments.get('ad-a1')).toEqual([
      { productId: 'prod-gone', productName: null, source: 'auto' },
    ]);
    const bCamp = await repo.spendByLevel(TENANT_B, 'campaign', FROM, TO);
    expect(dec((bCamp.grouped[0]._sum as Record<string, unknown>).spend)).toBe('7777');
    expect(bCamp.names.get('camp-a1')).toBe('B Campaign');
  });

  it('productSnapshotRows + fundingSummary exact sums, isolation', async () => {
    const snaps = await repo.productSnapshotRows(TENANT_A, FROM, TO);
    expect(snaps.map((s) => s.productId)).toEqual(['prod-a1', 'prod-a2']);
    expect(dec(snaps[0].spend)).toBe('1000.5');
    expect(dec(snaps[0].profit)).toBe('1799.5');
    expect(snaps[1].revenue).toBeNull();

    const funding = await repo.fundingSummary(TENANT_A);
    expect(funding.rows).toHaveLength(1);
    expect(funding.rows[0].adAccountId).toBe('acct-a1');
    expect(dec(funding.rows[0]._sum.receivedAmount)).toBe('51000');
    expect(dec(funding.rows[0]._sum.remainingAmount)).toBe('49499.25');
    expect(dec(funding.rows[0]._sum.consumedAmount)).toBe('1500.75');
    expect(funding.accounts).toEqual([
      { id: 'acct-a1', name: 'Main Account' },
      { id: 'acct-a2', name: 'Second' },
    ]);
    const bFunding = await repo.fundingSummary(TENANT_B);
    expect(dec(bFunding.rows[0]._sum.receivedAmount)).toBe('1');
    expect(bFunding.accounts).toEqual([{ id: 'acct-a1', name: 'B Account' }]);
  });

  it('zero-diff: kpis spend vs old-shape aggregate row', async () => {
    const old = await h.oldQuery(
      TENANT_A,
      `SELECT sum(spend)::text AS spend, sum(impressions)::text AS impressions,
       sum(clicks)::text AS clicks, sum(purchases)::text AS purchases,
       sum("purchaseValue")::text AS "purchaseValue"
       FROM "MarketingCampaignInsight"
       WHERE date >= $1::date AND date <= $2::date`,
      ['2026-02-01', '2026-02-28'],
    );
    const k = await repo.kpis(TENANT_A, FROM, TO);
    // Old-shape wire text keeps DECIMAL(14,4) scale; compare
    // after Prisma.Decimal normalisation (what Prisma returns).
    const { Prisma } = await import('@prisma/client');
    assertZeroDiff('kpis insight sum', {
      spend: String(new Prisma.Decimal(old[0].spend as string)),
      impressions: Number(old[0].impressions),
      clicks: Number(old[0].clicks),
      purchases: Number(old[0].purchases),
      purchaseValue: String(new Prisma.Decimal(old[0].purchaseValue as string)),
    }, {
      spend: dec(k.spend._sum.spend),
      impressions: k.spend._sum.impressions,
      clicks: k.spend._sum.clicks,
      purchases: k.spend._sum.purchases,
      purchaseValue: dec(k.spend._sum.purchaseValue),
    });
  });

  it('catalog RLS posture + no-GUC sees 0', async () => {
    await expectRlsPosture(h, TABLES, 'MarketingCampaign');
  });
});
