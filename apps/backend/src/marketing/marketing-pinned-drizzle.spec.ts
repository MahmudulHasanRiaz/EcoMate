import { Decimal } from '../database/shared-types';
import { runWithTenant } from '../tenancy/tenant-context';
import {
  MarketingPinnedDrizzleRepository,
  marketingPinned,
  marketingPinnedOptional,
} from './marketing-pinned-drizzle.repository';

/**
 * Pinned-legs conversion spec: SQL shape, tenant predicate,
 * Decimal/date/enum mapping, upsert conflict targets, tx
 * folding and Prisma error parity for the final marketing
 * Prisma removal. Fakes only for DatabaseService — these prove
 * SQL/parameter/row-shape logic, not golden equivalence
 * against a real DB.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';

type Handler = (
  sql: string,
  params: unknown[],
) => Record<string, unknown>[] | Promise<Record<string, unknown>[]>;

function makeRepo(handler: Handler) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const withTenant = jest.fn(
    async (
      _tenantId: string,
      fn: (tx: { query: Handler }) => Promise<unknown>,
      _options?: unknown,
    ) =>
      fn({
        query: async (sql: string, params: unknown[] = []) => {
          calls.push({ sql, params });
          return handler(sql, params);
        },
      }),
  );
  const repo = new MarketingPinnedDrizzleRepository({
    withTenant,
  } as never);
  return { repo, calls, withTenant };
}

describe('MarketingPinnedDrizzleRepository', () => {
  it('one(): explicit tenant predicate, Decimal/date/enum mapping exact', async () => {
    const { repo, calls } = makeRepo(() => [
      {
        tenantId: TENANT_ID,
        id: 'entry-1',
        platform: 'facebook',
        adAccountId: 'acc-1',
        paymentId: null,
        fundingType: 'paid',
        fundingSource: 'BANK',
        fundingDate: new Date('2026-12-01T00:00:00.000Z'),
        currency: 'USD',
        currencyAmount: '100.0000',
        baseCurrency: 'BDT',
        baseAmount: '12345.67',
        effectiveRate: '123.4567',
        feeAmount: null,
        taxAmount: null,
        reference: null,
        remarks: null,
        journalEntryId: null,
        status: 'draft',
        createdBy: null,
        postedAt: null,
        createdAt: new Date('2026-12-01T10:00:00.000Z'),
        updatedAt: new Date('2026-12-01T10:00:00.000Z'),
      },
    ]);
    const row = await repo.one(TENANT_ID, 'MarketingFundingEntry', [
      ['id', 'eq', 'entry-1'],
    ]);
    expect(calls[0].sql).toContain('a.tenant_id = $1');
    expect(calls[0].params[0]).toBe(TENANT_ID);
    expect(row?.baseAmount).toBeInstanceOf(Decimal);
    expect(row?.baseAmount.toString()).toBe('12345.67');
    expect(row?.feeAmount).toBeNull();
    expect(row?.fundingDate).toBeInstanceOf(Date);
    expect(row?.status).toBe('draft');
  });

  it('create(): tenant_id, generated id, decimal bound as string, enum cast, defaults', async () => {
    const { repo, calls } = makeRepo((sql, params) => [
      { id: params[1], status: 'draft' },
    ]);
    await repo.create(TENANT_ID, 'MarketingFundingEntry', {
      platform: 'facebook',
      adAccountId: 'acc-1',
      fundingType: 'paid',
      fundingSource: 'BANK',
      fundingDate: new Date('2026-12-01T00:00:00.000Z'),
      currencyAmount: 100,
      baseAmount: 12345.67,
      effectiveRate: 123.4567,
    });
    const { sql, params } = calls[0];
    expect(sql).toContain('INSERT INTO "MarketingFundingEntry"');
    expect(sql).toContain('::numeric');
    expect(sql).toContain('::"MarketingFundingType"');
    expect(sql).toContain('::"MarketingFundingStatus"');
    expect(params).toContain(TENANT_ID);
    expect(params).toContain('12345.67');
    expect(params).not.toContain(12345.67);
  });

  it('update() on a missing row throws P2025 parity', async () => {
    const { repo } = makeRepo(() => []);
    await expect(
      repo.update(TENANT_ID, 'MarketingCampaign', 'missing', {
        status: 'PAUSED',
      }),
    ).rejects.toMatchObject({ code: 'P2025' });
  });

  it('unique violation maps 23505 -> P2002', async () => {
    const { repo } = makeRepo(() => {
      throw Object.assign(new Error('dup'), { code: '23505' });
    });
    await expect(
      repo.create(TENANT_ID, 'MarketingSession', {
        visitorId: 'v1',
        sessionToken: 'tok',
      }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('upsert(): conflict target and update set are exact', async () => {
    const { repo, calls } = makeRepo(() => [{ id: 's1' }]);
    await repo.upsert(
      TENANT_ID,
      'MarketingCampaignInsight',
      ['campaignId', 'date'],
      {
        campaignId: 'c1',
        date: new Date('2026-12-01T00:00:00.000Z'),
        spend: 10.5,
        impressions: 100,
        clicks: 5,
        purchases: 1,
      },
      { spend: 10.5, impressions: 100 },
    );
    expect(calls[0].sql).toContain('ON CONFLICT ("campaignId", "date")');
    expect(calls[0].sql).toContain('DO UPDATE SET');
    expect(calls[0].params).toContain('2026-12-01');
    expect(calls[0].params).toContain('10.5');
  });

  it('write(): multi-leg closure folds into ONE withTenant tx', async () => {
    const { repo, withTenant } = makeRepo(() => [{ id: 'x' }]);
    await repo.write(TENANT_ID, async (tx) => {
      const entry = await tx.create('MarketingFundingEntry', {
        platform: 'facebook',
        adAccountId: 'acc-1',
        fundingSource: 'BANK',
        fundingDate: new Date(),
        currencyAmount: 1,
        baseAmount: 1,
        effectiveRate: 1,
      });
      await tx.create('MarketingFundingLedger', {
        fundingEntryId: entry.id,
        adAccountId: 'acc-1',
        receivedAmount: 1,
        remainingAmount: 1,
        effectiveRate: 1,
      });
    });
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(withTenant.mock.calls[0][2]).toEqual({
      accessMode: 'read-write',
      operationClass: 'write',
    });
  });

  it('aggregateSum(): NULL stays null, value is exact Decimal', async () => {
    const empty = makeRepo(() => [{ total: null }]);
    await expect(
      empty.repo.aggregateSum(
        TENANT_ID,
        'MarketingConsumption',
        'consumedAmount',
        [['campaignId', 'eq', 'c1']],
      ),
    ).resolves.toBeNull();
    const filled = makeRepo(() => [{ total: '0.0001' }]);
    const total = await filled.repo.aggregateSum(
      TENANT_ID,
      'MarketingConsumption',
      'consumedAmount',
      [['campaignId', 'eq', 'c1']],
    );
    expect(total?.toString()).toBe('0.0001');
  });

  it('ordersMissingAttribution(): anti-join, kind bound as enum, tenant on both tables', async () => {
    const { repo, calls } = makeRepo(() => []);
    await repo.ordersMissingAttribution(TENANT_ID);
    expect(calls[0].sql).toContain('NOT EXISTS');
    expect(calls[0].sql).toContain('oa.tenant_id = $1');
    expect(calls[0].sql).toContain('::"OrderKind"');
    expect(calls[0].params).toContain('SALE');
  });

  it('recentRawPayloads(): null objectId becomes IS NULL, capped at 20', async () => {
    const { repo, calls } = makeRepo(() => []);
    await repo.recentRawPayloads(TENANT_ID, null, new Date());
    expect(calls[0].sql).toContain('"objectId" IS NULL');
    expect(calls[0].params).toContain(20);
  });

  it('selection: unwired or context-less pinned() throws; optional returns null', () => {
    expect(() => marketingPinned(undefined)).toThrow(/not wired/);
    expect(marketingPinnedOptional(undefined)).toBeNull();
    const { repo } = makeRepo(() => []);
    expect(marketingPinnedOptional(repo)).toBeNull();
    runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, () => {
      expect(marketingPinned(repo).tenantId).toBe(TENANT_ID);
      expect(marketingPinnedOptional(repo)?.tenantId).toBe(TENANT_ID);
    });
  });
});
