import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
installTenantContext();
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
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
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
    const svc = new ReferralsService(attachSqlFake(prisma as never), undefined, attachSqlFake(prisma as never) as never);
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
      id: 'c1', ordersCount: 2, _count: { orders: 2 },
    });
    const svc = new ReferralsService(attachSqlFake(prisma as never), undefined, attachSqlFake(prisma as never) as never);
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
    const svc = new ReferralsService(attachSqlFake(prisma as never), undefined, attachSqlFake(prisma as never) as never);
    await expect(
      svc.claimReferral({ code: 'ABCD2345', phone: '01712345678' }),
    ).rejects.toThrow('already used a referral code');
  });

  it('stores the normalized phone for a valid claim', async () => {
    const prisma = makePrisma();
    prisma.referral.findFirst.mockResolvedValue({
      id: 'r1', isActive: true, referrer: { phoneNumber: '01812345678' },
    });
    const svc = new ReferralsService(attachSqlFake(prisma as never), undefined, attachSqlFake(prisma as never) as never);
    await svc.claimReferral({ code: 'abcd2345', phone: '01712345678', name: ' Friend ' });
    expect(prisma.referralLead.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        referralId: 'r1',
        phone: '+8801712345678',
        name: 'Friend',
      }),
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
    const svc = new ReferralsService(attachSqlFake(prisma as never), undefined, attachSqlFake(prisma as never) as never);
    const result = await svc.convertLead(lead.id, 'order-1', 60000);
    expect(result.converted).toBe(true);
    expect(prisma.coupon.create).toHaveBeenCalledTimes(2);
    expect(Number(prisma.coupon.create.mock.calls[0][0].data.value)).toBe(100);
    expect(Number(prisma.coupon.create.mock.calls[1][0].data.value)).toBe(50);
    expect(prisma.referral.update).toHaveBeenCalledWith({
      where: { id: 'r1' },
      data: expect.objectContaining({ totalReferrals: { increment: 1 } }),
    });
    expect(
      Number(prisma.referral.update.mock.calls[0][0].data.totalReward),
    ).toBe(100);
    // Atomic pending->converted claim ran before minting.
    expect(prisma.referralLead.updateMany).toHaveBeenCalledWith({
      where: { id: lead.id, status: 'pending' },
      data: { status: 'converted', orderId: 'order-1' },
    });

    prisma.referralLead.findFirst.mockResolvedValue({ ...lead, status: 'converted' });
    const again = await svc.convertLead(lead.id, 'order-1', 60000);
    expect(again).toMatchObject({ converted: true, alreadyConverted: true });
    expect(prisma.coupon.create).toHaveBeenCalledTimes(2);
  });

  it('does not convert below the minimum order', async () => {
    const prisma = makePrisma();
    const svc = new ReferralsService(attachSqlFake(prisma as never), undefined, attachSqlFake(prisma as never) as never);
    await expect(svc.convertLead('lead-1', 'order-1', 100)).resolves.toEqual({
      converted: false, reason: 'below_min_order',
    });
    expect(prisma.coupon.create).not.toHaveBeenCalled();
  });
});

describe('ReferralsService.convertLead concurrency', () => {
  it('mints nothing when a concurrent hook wins the atomic claim', async () => {
    const prisma = makePrisma();
    const lead = {
      id: '11111111-2222-3333-4444-555555555555',
      referralId: 'r1', status: 'pending', orderId: null,
    };
    let claimed = false;
    prisma.referralLead.findFirst.mockImplementation(async () =>
      claimed ? { ...lead, status: 'converted' } : lead,
    );
    prisma.referralLead.updateMany.mockImplementation(async () => {
      claimed = true;
      return { count: 0 };
    });
    const svc = new ReferralsService(attachSqlFake(prisma as never), undefined, attachSqlFake(prisma as never) as never);
    const result = await svc.convertLead(lead.id, 'order-1', 60000);
    expect(result).toMatchObject({ converted: true, alreadyConverted: true });
    expect(prisma.coupon.create).not.toHaveBeenCalled();
    expect(prisma.referralReward.create).not.toHaveBeenCalled();
  });
});

describe('ReferralsService settings (tenant-determined reward)', () => {
  it('defaults are reward-free: 0/0 mints no coupon on conversion', async () => {
    const prisma = makePrisma();
    prisma.systemSetting.findFirst.mockResolvedValue(null);
    const lead = {
      id: '11111111-2222-3333-4444-555555555555',
      referralId: 'r1', status: 'pending', orderId: null,
    };
    prisma.referralLead.findFirst.mockResolvedValue(lead);
    prisma.referralLead.update.mockResolvedValue({ ...lead, status: 'converted' });
    prisma.referral.findFirst.mockResolvedValue({ totalReward: '0.00' });
    const svc = new ReferralsService(attachSqlFake(prisma as never), undefined, attachSqlFake(prisma as never) as never);
    await expect(svc.getSettings()).resolves.toMatchObject({
      rewardAmountPoisha: 0, friendRewardAmountPoisha: 0, minOrderPoisha: 0,
    });
    const result = await svc.convertLead(lead.id, 'order-1', 60000);
    expect(result.converted).toBe(true);
    expect(prisma.coupon.create).not.toHaveBeenCalled();
    expect(prisma.referralReward.create).not.toHaveBeenCalled();
  });

  it('persists tenant-set amounts and issuance uses exactly those', async () => {
    const prisma = makePrisma();
    const svc = new ReferralsService(attachSqlFake(prisma as never), undefined, attachSqlFake(prisma as never) as never);
    const saved = await svc.updateSettings({
      rewardAmountPoisha: 25000, friendRewardAmountPoisha: 0,
    });
    expect(saved.rewardAmountPoisha).toBe(25000);
    expect(prisma.systemSetting.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          value: expect.objectContaining({ rewardAmountPoisha: 25000 }),
        }),
      }),
    );
  });

  it('rejects negative, fractional and over-cap amounts', async () => {
    const svc = new ReferralsService(attachSqlFake(makePrisma() as never), undefined, attachSqlFake(makePrisma() as never) as never);
    await expect(svc.updateSettings({ rewardAmountPoisha: -1 })).rejects.toThrow('rewardAmountPoisha');
    await expect(svc.updateSettings({ friendRewardAmountPoisha: 1.5 })).rejects.toThrow('friendRewardAmountPoisha');
    await expect(svc.updateSettings({ rewardAmountPoisha: 10_000_001 })).rejects.toThrow('rewardAmountPoisha');
    await expect(svc.updateSettings({ minOrderPoisha: 100_000_001 })).rejects.toThrow('minOrderPoisha');
  });

  it('clamps corrupt over-cap stored values instead of minting them', async () => {
    const prisma = makePrisma();
    prisma.systemSetting.findFirst.mockResolvedValue({
      value: JSON.stringify({
        enabled: true, rewardAmountPoisha: 999_000_000,
        friendRewardAmountPoisha: -5, minOrderPoisha: 'x',
      }),
    });
    const svc = new ReferralsService(attachSqlFake(prisma as never), undefined, attachSqlFake(prisma as never) as never);
    await expect(svc.getSettings()).resolves.toMatchObject({
      rewardAmountPoisha: 10_000_000, friendRewardAmountPoisha: 0, minOrderPoisha: 0,
    });
  });
});

describe('ReferralsService.convertForOrder (auto-issuance hook)', () => {
  const pendingLead = {
    id: '11111111-2222-3333-4444-555555555555',
    referralId: 'r1', status: 'pending', orderId: null,
    referral: { isActive: true },
  };

  it('defaults to delivered: placed is a no-op, delivered converts', async () => {
    const prisma = makePrisma();
    prisma.referralLead.findFirst.mockResolvedValue(pendingLead);
    prisma.referralLead.update.mockResolvedValue({ ...pendingLead, status: 'converted' });
    prisma.referral.findFirst.mockResolvedValue({ totalReward: '0.00' });
    const svc = new ReferralsService(attachSqlFake(prisma as never), undefined, attachSqlFake(prisma as never) as never);
    await expect(
      svc.convertForOrder('01712345678', 'order-1', 60000, 'placed'),
    ).resolves.toEqual({ converted: false, reason: 'trigger_mismatch' });
    expect(prisma.coupon.create).not.toHaveBeenCalled();
    const result = await svc.convertForOrder('01712345678', 'order-1', 60000, 'delivered');
    expect(result.converted).toBe(true);
    expect(prisma.coupon.create).toHaveBeenCalledTimes(2);
  });

  it('converts on placed only when the tenant configured it', async () => {
    const prisma = makePrisma();
    prisma.systemSetting.findFirst.mockResolvedValue({
      value: JSON.stringify({
        enabled: true, rewardAmountPoisha: 10000,
        friendRewardAmountPoisha: 0, minOrderPoisha: 0,
        rewardTrigger: 'placed',
      }),
    });
    prisma.referralLead.findFirst.mockResolvedValue(pendingLead);
    prisma.referralLead.update.mockResolvedValue({ ...pendingLead, status: 'converted' });
    prisma.referral.findFirst.mockResolvedValue({ totalReward: '0.00' });
    const svc = new ReferralsService(attachSqlFake(prisma as never), undefined, attachSqlFake(prisma as never) as never);
    await expect(
      svc.convertForOrder('01712345678', 'order-1', 60000, 'delivered'),
    ).resolves.toEqual({ converted: false, reason: 'trigger_mismatch' });
    const result = await svc.convertForOrder('01712345678', 'order-1', 60000, 'placed');
    expect(result.converted).toBe(true);
    expect(prisma.coupon.create).toHaveBeenCalledTimes(1);
  });

  it('no-ops when the tenant lacks storefront_referral', async () => {
    const prisma = makePrisma();
    const flags = { canUse: jest.fn().mockReturnValue(false) };
    const svc = new ReferralsService(attachSqlFake(prisma as never), flags as never, attachSqlFake(prisma as never) as never);
    await expect(
      svc.convertForOrder('01712345678', 'order-1', 60000, 'delivered'),
    ).resolves.toEqual({ converted: false, reason: 'feature_disabled' });
    expect(flags.canUse).toHaveBeenCalledWith('storefront_referral');
    expect(prisma.referralLead.findFirst).not.toHaveBeenCalled();
  });

  it('no-ops when the program is disabled or the code is inactive', async () => {
    const prisma = makePrisma();
    prisma.systemSetting.findFirst.mockResolvedValue({
      value: JSON.stringify({ enabled: false, rewardAmountPoisha: 10000 }),
    });
    const svc = new ReferralsService(attachSqlFake(prisma as never), undefined, attachSqlFake(prisma as never) as never);
    await expect(
      svc.convertForOrder('01712345678', 'order-1', 60000, 'delivered'),
    ).resolves.toEqual({ converted: false, reason: 'program_disabled' });

    const prisma2 = makePrisma();
    prisma2.referralLead.findFirst.mockResolvedValue({
      ...pendingLead, referral: { isActive: false },
    });
    const svc2 = new ReferralsService(attachSqlFake(prisma2 as never), undefined, attachSqlFake(prisma2 as never) as never);
    await expect(
      svc2.convertForOrder('01712345678', 'order-1', 60000, 'delivered'),
    ).resolves.toEqual({ converted: false, reason: 'code_inactive' });
    expect(prisma2.coupon.create).not.toHaveBeenCalled();
  });

  it('settings default rewardTrigger to delivered for legacy rows', async () => {
    const prisma = makePrisma();
    const svc = new ReferralsService(attachSqlFake(prisma as never), undefined, attachSqlFake(prisma as never) as never);
    await expect(svc.getSettings()).resolves.toMatchObject({
      rewardTrigger: 'delivered',
    });
    prisma.systemSetting.findFirst.mockResolvedValue(null);
    await expect(svc.getSettings()).resolves.toMatchObject({
      rewardTrigger: 'delivered', rewardAmountPoisha: 0,
    });
  });
});
