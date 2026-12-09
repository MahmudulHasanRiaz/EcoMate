import { ReferralsService, poishaToBdt } from '../referrals.service';

function makePrisma(overrides: Record<string, unknown> = {}) {
  const prisma: Record<string, any> = {
    systemSetting: {
      findFirst: jest.fn().mockResolvedValue({
        value: JSON.stringify({
          enabled: true,
          rewardAmountPoisha: 10000,
          friendRewardAmountPoisha: 5000,
          minOrderPoisha: 50000,
        }),
      }),
      upsert: jest.fn().mockResolvedValue({}),
    },
    referral: {
      findFirst: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn(),
      update: jest.fn().mockResolvedValue({}),
    },
    referralLead: {
      findFirst: jest.fn().mockResolvedValue(null),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn().mockResolvedValue({ id: 'lead-1', status: 'pending' }),
      update: jest.fn(),
    },
    customerProfile: { findFirst: jest.fn().mockResolvedValue(null) },
    coupon: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({}) },
    referralReward: { create: jest.fn().mockResolvedValue({}) },
    $transaction: jest.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
    ...overrides,
  };
  return prisma;
}

describe('poishaToBdt', () => {
  it('converts integer poisha exactly', () => {
    expect(poishaToBdt(0)).toBe('0.00');
    expect(poishaToBdt(1)).toBe('0.01');
    expect(poishaToBdt(10000)).toBe('100.00');
    expect(poishaToBdt(12345)).toBe('123.45');
  });
});

describe('ReferralsService.claimReferral', () => {
  it('rejects self-referral by phone in any stored form', async () => {
    const prisma = makePrisma();
    prisma.referral.findFirst.mockResolvedValue({
      id: 'r1', isActive: true, referrer: { phoneNumber: '01712345678' },
    });
    const svc = new ReferralsService(prisma as never);
    await expect(
      svc.claimReferral({ code: 'ABCD2345', phone: '+8801712345678' }),
    ).rejects.toThrow('own referral code');
  });

  it('rejects a phone that already ordered (existing customer)', async () => {
    const prisma = makePrisma();
    prisma.referral.findFirst.mockResolvedValue({
      id: 'r1', isActive: true, referrer: { phoneNumber: '01812345678' },
    });
    prisma.customerProfile.findFirst.mockResolvedValue({
      id: 'c1', _count: { orders: 2 },
    });
    const svc = new ReferralsService(prisma as never);
    await expect(
      svc.claimReferral({ code: 'ABCD2345', phone: '01712345678' }),
    ).rejects.toThrow('already a customer');
  });

  it('rejects duplicate attribution across referrers', async () => {
    const prisma = makePrisma();
    prisma.referral.findFirst.mockResolvedValue({
      id: 'r1', isActive: true, referrer: { phoneNumber: '01812345678' },
    });
    prisma.referralLead.findFirst.mockResolvedValue({ id: 'old' });
    const svc = new ReferralsService(prisma as never);
    await expect(
      svc.claimReferral({ code: 'ABCD2345', phone: '01712345678' }),
    ).rejects.toThrow('already used a referral code');
  });

  it('stores the normalized phone for a valid claim', async () => {
    const prisma = makePrisma();
    prisma.referral.findFirst.mockResolvedValue({
      id: 'r1', isActive: true, referrer: { phoneNumber: '01812345678' },
    });
    const svc = new ReferralsService(prisma as never);
    await svc.claimReferral({ code: 'abcd2345', phone: '01712345678', name: ' Friend ' });
    expect(prisma.referralLead.create).toHaveBeenCalledWith({
      data: { referralId: 'r1', phone: '+8801712345678', name: 'Friend' },
    });
  });
});

describe('ReferralsService.convertLead', () => {
  it('issues exact-poisha coupons once and is idempotent', async () => {
    const prisma = makePrisma();
    const lead = {
      id: '11111111-2222-3333-4444-555555555555',
      referralId: 'r1', status: 'pending', orderId: null,
    };
    prisma.referralLead.findFirst.mockResolvedValue(lead);
    prisma.referralLead.update.mockResolvedValue({ ...lead, status: 'converted' });
    prisma.referral.findFirst.mockResolvedValue({ totalReward: '0.00' });
    const svc = new ReferralsService(prisma as never);
    const result = await svc.convertLead(lead.id, 'order-1', 60000);
    expect(result.converted).toBe(true);
    expect(prisma.coupon.create).toHaveBeenCalledTimes(2);
    expect(prisma.coupon.create.mock.calls[0][0].data.value).toBe('100.00');
    expect(prisma.coupon.create.mock.calls[1][0].data.value).toBe('50.00');
    expect(prisma.referral.update).toHaveBeenCalledWith({
      where: { id: 'r1' },
      data: { totalReferrals: { increment: 1 }, totalReward: '100.00' },
    });

    prisma.referralLead.findFirst.mockResolvedValue({ ...lead, status: 'converted' });
    const again = await svc.convertLead(lead.id, 'order-1', 60000);
    expect(again).toMatchObject({ converted: true, alreadyConverted: true });
    expect(prisma.coupon.create).toHaveBeenCalledTimes(2);
  });

  it('does not convert below the minimum order', async () => {
    const prisma = makePrisma();
    const svc = new ReferralsService(prisma as never);
    await expect(svc.convertLead('lead-1', 'order-1', 100)).resolves.toEqual({
      converted: false, reason: 'below_min_order',
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
