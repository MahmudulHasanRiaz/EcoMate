import { Prisma } from '@prisma/client';
import { MarketingDrizzleRepository } from '../../src/marketing/marketing-drizzle.repository';
import { assertZeroDiff } from './canonical';
import {
  bootPacket10,
  expectRlsPosture,
  TENANT_A,
  TENANT_B,
  type Packet10Db,
} from './packet10-harness';

/**
 * Packet15 real-DB golden: MarketingConsumptionService
 * .totalConsumed (1 site, same 'marketing.reads' key, flag
 * OFF). Zero-diff vs old-shape SQL (tenant GUC only, no tenant
 * predicate — Prisma under RLS alone), tenant isolation, and
 * corrupt cross-tenant ledger FK reading as excluded.
 * Feed pure reads were proven in packet13e/14; no new feed
 * site is safe (validateToken/write pre-reads stay Prisma).
 */

let h: Packet10Db;
let marketing: MarketingDrizzleRepository;

const norm = (v: unknown): unknown => {
  if (v instanceof Prisma.Decimal) return `dec:${v.toString()}`;
  if (Array.isArray(v)) return v.map(norm);
  if (v !== null && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map(([k, x]) => [
        k,
        norm(x),
      ]),
    );
  }
  return v;
};

async function oldTotals(adAccountId?: string) {
  const rows = adAccountId
    ? await h.oldQuery(
        TENANT_A,
        'SELECT SUM(c."consumedAmount")::text AS "consumedAmount", ' +
          'SUM(c."calculatedCost")::text AS "calculatedCost" ' +
          'FROM "MarketingConsumption" c ' +
          'JOIN "MarketingFundingLedger" l ON l.id = c."ledgerId" ' +
          'WHERE l."adAccountId" = $1',
        [adAccountId],
      )
    : await h.oldQuery(
        TENANT_A,
        'SELECT SUM(c."consumedAmount")::text AS "consumedAmount", ' +
          'SUM(c."calculatedCost")::text AS "calculatedCost" ' +
          'FROM "MarketingConsumption" c',
        [],
      );
  const r = rows[0] ?? {};
  return {
    _sum: {
      consumedAmount:
        r.consumedAmount == null
          ? null
          : new Prisma.Decimal(r.consumedAmount as string),
      calculatedCost:
        r.calculatedCost == null
          ? null
          : new Prisma.Decimal(r.calculatedCost as string),
    },
  };
}

beforeAll(async () => {
  h = await bootPacket10('packet10-marketing-schema.sql', 'packet15-mkt');
  marketing = new MarketingDrizzleRepository(h.db);
  // A: two ledgers (acc1, acc2), three consumptions; one corrupt
  // consumption pointing at B-only ledger id.
  await h.seed(TENANT_A, 'MarketingFundingLedger', [
    { id: 'led-1', fundingEntryId: 'fe-1', adAccountId: 'acc1' },
    { id: 'led-2', fundingEntryId: 'fe-2', adAccountId: 'acc2' },
  ]);
  await h.seed(TENANT_A, 'MarketingConsumption', [
    {
      id: 'con-1',
      ledgerId: 'led-1',
      consumedAmount: '100.5000',
      effectiveRate: '120.0000',
      calculatedCost: '12060.00',
      source: 'spend_sync',
    },
    {
      id: 'con-2',
      ledgerId: 'led-1',
      consumedAmount: '0.0001',
      effectiveRate: '120.0000',
      calculatedCost: '0.01',
      source: 'spend_sync',
    },
    {
      id: 'con-3',
      ledgerId: 'led-2',
      consumedAmount: '50.0000',
      effectiveRate: '1.0000',
      calculatedCost: '50.00',
      source: 'allocation',
    },
    {
      id: 'con-corrupt',
      ledgerId: 'led-b-only',
      consumedAmount: '999.0000',
      effectiveRate: '1.0000',
      calculatedCost: '999.00',
      source: 'spend_sync',
    },
  ]);
  // B: same ids, different money; B-only ledger.
  await h.seed(TENANT_B, 'MarketingFundingLedger', [
    { id: 'led-1', fundingEntryId: 'fe-1', adAccountId: 'acc1' },
    { id: 'led-b-only', fundingEntryId: 'fe-b', adAccountId: 'acc1' },
  ]);
  await h.seed(TENANT_B, 'MarketingConsumption', [
    {
      id: 'con-1',
      ledgerId: 'led-1',
      consumedAmount: '777.0000',
      effectiveRate: '1.0000',
      calculatedCost: '777.00',
      source: 'spend_sync',
    },
  ]);
}, 120_000);

afterAll(async () => {
  await h?.stop();
});

describe('packet15 marketing consumption totals golden', () => {
  it('RLS posture on consumption + ledger', async () => {
    await expectRlsPosture(
      h,
      ['MarketingConsumption', 'MarketingFundingLedger'],
      'MarketingConsumption',
    );
  });

  it('unfiltered totals zero-diff (corrupt FK row included, as Prisma)', async () => {
    const expected = await oldTotals();
    const actual = await marketing.consumptionTotals(TENANT_A);
    assertZeroDiff('totalConsumed', norm(expected), norm(actual));
    expect(actual._sum.consumedAmount?.toString()).toBe('1149.5001');
    expect(actual._sum.calculatedCost?.toString()).toBe('13109.01');
  });

  it('adAccount-filtered totals zero-diff; corrupt cross-tenant ledger excluded', async () => {
    const expected = await oldTotals('acc1');
    const actual = await marketing.consumptionTotals(TENANT_A, 'acc1');
    assertZeroDiff('totalConsumed acc1', norm(expected), norm(actual));
    expect(actual._sum.consumedAmount?.toString()).toBe('100.5001');
    const acc2 = await marketing.consumptionTotals(TENANT_A, 'acc2');
    expect(acc2._sum.calculatedCost?.toString()).toBe('50');
  });

  it('unknown adAccount -> null sums, never Decimal(0)', async () => {
    const actual = await marketing.consumptionTotals(TENANT_A, 'nope');
    expect(actual._sum).toEqual({
      consumedAmount: null,
      calculatedCost: null,
    });
  });

  it('tenant isolation: B totals never include A rows', async () => {
    const b = await marketing.consumptionTotals(TENANT_B);
    expect(b._sum.consumedAmount?.toString()).toBe('777');
    const bAcc1 = await marketing.consumptionTotals(TENANT_B, 'acc1');
    expect(bAcc1._sum.consumedAmount?.toString()).toBe('777');
  });
});
