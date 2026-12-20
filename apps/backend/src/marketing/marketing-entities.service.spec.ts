import { attachSqlFake, installTenantContext } from './__tests__/sql-fake';
import { BadRequestException } from '@nestjs/common';
import { MarketingEntitiesService } from './marketing-entities.service';

function makeService() {
  const prisma: any = {
    marketingCampaign: { findFirst: jest.fn(), update: jest.fn(), findMany: jest.fn() },
    marketingAdSet: { findFirst: jest.fn(), update: jest.fn(), findMany: jest.fn() },
    marketingAd: { findFirst: jest.fn(), update: jest.fn(), findMany: jest.fn() },
    marketingCampaignInsight: { groupBy: jest.fn() },
    marketingAdSetInsight: { groupBy: jest.fn() },
    marketingAdInsight: { groupBy: jest.fn() },
    marketingProductAssignment: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
    product: { findMany: jest.fn() },
    orderAttribution: { findMany: jest.fn().mockResolvedValue([]) },
    orderItem: { findMany: jest.fn() },
    marketingAuditLog: { create: jest.fn().mockResolvedValue({}) },
  };
  const connections: any = {
    getDecryptedToken: jest.fn(() => ({ token: 'tok' })),
    refreshLongLivedToken: jest.fn(),
  };
  const adapter: any = {
    providerSlug: 'facebook',
    setEntityStatus: jest.fn().mockResolvedValue(undefined),
    withTokenRefresh: jest.fn(async (_c: any, _g: any, _r: any, fn: any) => fn('tok')),
  };
  const factory: any = { getAdapter: jest.fn(() => adapter) };
  const service = new MarketingEntitiesService( attachSqlFake(prisma) as never, connections, factory, attachSqlFake(prisma) as never);
  return { service, prisma, adapter };
}

const campaignRow = {
  id: 'camp-1',
  providerCampaignId: '2384345',
  name: 'Winter Sale',
  status: 'PAUSED',
  isArchived: false,
  deletedFromProvider: false,
  adAccount: {
    providerAccountId: 'act_111',
    connection: { id: 'conn-1', status: 'connected', platform: { slug: 'facebook' } },
  },
};

installTenantContext();

describe('MarketingEntitiesService', () => {
  beforeEach(() => jest.clearAllMocks());

  it('re-enables an old paused campaign via provider', async () => {
    const { service, prisma, adapter } = makeService();
    prisma.marketingCampaign.findFirst.mockResolvedValue(campaignRow);
    const res = await service.setEntityStatus('campaign', 'camp-1', 'ACTIVE', 'u-1');
    expect(adapter.setEntityStatus).toHaveBeenCalledWith(
      'tok',
      'campaign',
      '2384345',
      'ACTIVE',
      { providerAccountId: 'act_111', providerParentId: undefined },
    );
    expect(prisma.marketingCampaign.update).toHaveBeenCalledWith({
      where: { id: 'camp-1', tenantId: '11111111-1111-4111-8111-111111111111' },
      data: expect.objectContaining({ status: 'ACTIVE', effectiveStatus: 'ACTIVE' }),
    });
    expect(res).toEqual({ ok: true, level: 'campaign', id: 'camp-1', status: 'ACTIVE' });
  });

  it('refuses to re-enable a provider-deleted entity', async () => {
    const { service, prisma, adapter } = makeService();
    prisma.marketingCampaign.findFirst.mockResolvedValue({
      ...campaignRow,
      status: 'DELETED',
      deletedFromProvider: true,
    });
    await expect(
      service.setEntityStatus('campaign', 'camp-1', 'ACTIVE'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(adapter.setEntityStatus).not.toHaveBeenCalled();
  });

  it('spend by ad level aggregates insights with product assignments', async () => {
    const { service, prisma } = makeService();
    prisma.marketingAdInsight.groupBy.mockResolvedValue([
      {
        adId: 'ad-1',
        _sum: { spend: 125.5, impressions: 1000, clicks: 40, purchases: 3, purchaseValue: 900 },
      },
    ]);
    prisma.marketingAd.findMany.mockResolvedValue([{ id: 'ad-1', name: 'Ad One' }]);
    prisma.marketingProductAssignment.findMany.mockResolvedValue([
      { adId: 'ad-1', productId: 'prod-1', source: 'manual' },
    ]);
    prisma.product.findMany.mockResolvedValue([
      { id: 'prod-1', name: 'Panjabi', slug: 'panjabi' },
    ]);
    const res = await service.spendByLevel('ad', '2026-12-01', '2026-12-09');
    expect(res.totalSpend).toBe(125.5);
    expect(res.rows[0]).toMatchObject({
      entityId: 'ad-1',
      name: 'Ad One',
      spend: 125.5,
      products: [{ productId: 'prod-1', productName: 'Panjabi', source: 'manual' }],
    });
  });

  it('auto-detects product from ad landing URL slug at 0.95', async () => {
    const { service, prisma } = makeService();
    prisma.marketingAd.findFirst.mockResolvedValue({
      id: 'ad-1',
      providerAdId: '999',
      name: 'Generic Ad',
      status: 'ACTIVE',
      isArchived: false,
      deletedFromProvider: false,
      landingUrl: 'https://shop.example/products/premium-panjabi?utm=x',
      adSet: {
        providerAdSetId: '555',
        campaign: {
          providerCampaignId: '2384345',
          adAccount: {
            providerAccountId: 'act_111',
            connection: { id: 'conn-1', status: 'connected', platform: { slug: 'facebook' } },
          },
        },
      },
    });
    prisma.product.findMany.mockResolvedValue([
      { id: 'prod-1', name: 'Premium Panjabi', slug: 'premium-panjabi' },
      { id: 'prod-2', name: 'Other', slug: 'other-thing' },
    ]);
    const res = await service.suggestProducts('ad', 'ad-1');
    expect(res.suggestions).toEqual([
      {
        productId: 'prod-1',
        productName: 'Premium Panjabi',
        confidence: 0.95,
        signal: 'landing_url',
      },
    ]);
  });

  it('manual assign validates products exist', async () => {
    const { service, prisma } = makeService();
    prisma.marketingCampaign.findFirst.mockResolvedValue(campaignRow);
    prisma.product.findMany.mockResolvedValue([]);
    await expect(
      service.assignProducts('campaign', 'camp-1', ['missing-id']),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.marketingProductAssignment.create).not.toHaveBeenCalled();
  });
});
