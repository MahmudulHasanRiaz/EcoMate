import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { ReferralsService } from '../referrals.service';

/**
 * Dual-path write tests (packet18-D, 'referrals.writes').
 * convertLead money minting is PINNED Prisma — asserted below.
 * Golden: packet18d (DEC-22).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'referrals.reads': { owner: 'd', description: 't', expiry: 't' },
  'referrals.writes': { owner: 'd', description: 't', expiry: 't' },
};
const D = new Date('2026-12-01T10:00:00.000Z');
const referralRow = {
  tenantId: TENANT_ID,
  id: 'ref-1',
  code: 'ABCD2345',
  referrerId: 'user-1',
  totalReferrals: 0,
  totalReward: '0.00',
  isActive: true,
  createdAt: D,
  updatedAt: D,
};
const leadRow = {
  tenantId: TENANT_ID,
  id: 'lead-1',
  referralId: 'ref-1',
  phone: '+8801700000000',
  name: null,
  status: 'pending',
  orderId: null,
  rewardAmount: null,
  rewardGiven: false,
  createdAt: D,
  updatedAt: D,
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'referrals.writes',
  });
type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: never, opts?: unknown) => {
    options.push(opts);
    return (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query });
  });
  return { database: { withTenant }, withTenant, calls, options };
}
function makePrisma() {
  return {
    systemSetting: {
      findFirst: jest.fn().mockResolvedValue(null),
      upsert: jest.fn().mockResolvedValue({}),
    },
    referral: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ ...referralRow, rewards: [] }),
      update: jest.fn().mockResolvedValue(referralRow),
    },
    referralLead: {
      findFirst: jest.fn().mockResolvedValue(null),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn().mockResolvedValue(leadRow),
    },
    customerProfile: { findFirst: jest.fn().mockResolvedValue(null) },
    $transaction: jest.fn(),
  };
}
function makeService(
  prisma: unknown,
  database: unknown,
  flags: ClosureFlagsService,
) {
  return new ReferralsService(
    prisma as never,
    undefined,
    database as never,
    flags,
  );
}
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
/** Settings absent; referral absent then created; lead counts 0. */
const happy: Handler = (text) =>
  text.includes('"SystemSetting"')
    ? text.startsWith('SELECT')
      ? []
      : [{ key: 'referral_settings' }]
    : text.includes('COUNT(*) FILTER')
      ? [{ pending: 0, converted: 0 }]
      : text.startsWith('INSERT INTO "Referral"')
        ? [referralRow]
        : text.startsWith('INSERT INTO "ReferralLead"')
          ? [leadRow]
          : text.includes('referrerPhoneNumber')
            ? [
                {
                  id: 'ref-1',
                  isActive: true,
                  referrerPhoneNumber: '01800000000',
                },
              ]
            : text.includes('COUNT(*)::int AS n')
              ? [{ n: 0 }]
              : [];

describe('referrals.writes closure', () => {
  it('default off: settings/setActive stay Prisma, db untouched', async () => {
    const prisma = makePrisma();
    prisma.referral.findFirst.mockResolvedValue(referralRow);
    const { database, withTenant } = makeDatabase(happy);
    const svc = makeService(prisma, database, makeFlags({}));
    await inTenant(() =>
      svc.updateSettings({ rewardAmountPoisha: 500 } as never),
    );
    await inTenant(() => svc.setActive('ref-1', false));
    expect(prisma.systemSetting.upsert).toHaveBeenCalledTimes(1);
    expect(prisma.referral.update).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled updateSettings: read-modify-write one tx, ON CONFLICT upsert', async () => {
    const handler: Handler = (text) =>
      text.startsWith('SELECT')
        ? [
            {
              value: JSON.stringify({ rewardAmountPoisha: 100, enabled: true }),
            },
          ]
        : [{ key: 'referral_settings' }];
    const { database, calls, options } = makeDatabase(handler);
    const svc = makeService(makePrisma(), database, enabled());
    const next = await inTenant(() =>
      svc.updateSettings({ friendRewardAmountPoisha: 250 } as never),
    );
    expect(next.rewardAmountPoisha).toBe(100);
    expect(next.friendRewardAmountPoisha).toBe(250);
    expect(options).toEqual([
      { accessMode: 'read-write', operationClass: 'write' },
    ]);
    const upsert = calls.find((c) => c.text.startsWith('INSERT'));
    expect(upsert?.text).toContain('ON CONFLICT (tenant_id, key)');
    expect(upsert?.params?.[0]).toBe(TENANT_ID);
    expect(
      JSON.parse(upsert?.params?.[2] as string).friendRewardAmountPoisha,
    ).toBe(250);
  });

  it('enabled getOrCreateReferral: create leg in write tx, Decimal exact', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase(happy);
    const svc = makeService(prisma, database, enabled());
    const result: any = await inTenant(() => svc.getOrCreateReferral('user-1'));
    const insert = calls.find((c) =>
      c.text.startsWith('INSERT INTO "Referral"'),
    );
    expect(insert?.text).toContain('::numeric');
    expect(insert?.params?.[0]).toBe(TENANT_ID);
    expect(result.totalReward).toBe('0');
    expect(result.rewards).toEqual([]);
    expect(prisma.referral.create).not.toHaveBeenCalled();
  });

  it('enabled claimReferral: guards folded, exact errors, lead inserted', async () => {
    const { database, calls } = makeDatabase(happy);
    const svc = makeService(makePrisma(), database, enabled());
    const lead = await inTenant(() =>
      svc.claimReferral({ code: 'abcd2345', phone: '01700000000' } as never),
    );
    expect(lead).toEqual({ id: 'lead-1', status: 'pending' });
    const guard = calls.find((c) => c.text.includes('referrerPhoneNumber'));
    expect(guard?.params).toEqual([TENANT_ID, 'ABCD2345']);
    expect(calls.some((c) => c.text.includes('o."customerId" = c.id'))).toBe(
      true,
    );

    const self = makeDatabase((text, params) =>
      text.includes('referrerPhoneNumber')
        ? [{ id: 'ref-1', isActive: true, referrerPhoneNumber: '01700000000' }]
        : happy(text, params),
    );
    const svc2 = makeService(makePrisma(), self.database, enabled());
    await expect(
      inTenant(() =>
        svc2.claimReferral({ code: 'ABCD2345', phone: '01700000000' } as never),
      ),
    ).rejects.toThrow('You cannot use your own referral code');
    expect(
      self.calls.some((c) => c.text.startsWith('INSERT INTO "ReferralLead"')),
    ).toBe(false);
  });

  it('enabled setActive missing -> NotFound; convertLead stays Prisma-pinned', async () => {
    const missing = makeDatabase(() => []);
    const svc = makeService(makePrisma(), missing.database, enabled());
    await expect(inTenant(() => svc.setActive('nope', true))).rejects.toThrow(
      'Referral not found',
    );

    const prisma = makePrisma();
    prisma.$transaction.mockImplementation(async (fn: never) =>
      (fn as (tx: unknown) => Promise<unknown>)({
        referralLead: {
          findFirst: jest
            .fn()
            .mockResolvedValue({ ...leadRow, status: 'converted' }),
        },
      }),
    );
    const { database, withTenant } = makeDatabase(happy);
    const svc2 = makeService(prisma, database, enabled());
    const result: any = await inTenant(() => svc2.convertLead('lead-1'));
    expect(result.alreadyConverted).toBe(true);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    // getSettings read is Prisma here (reads flag off); no write tx.
    expect(withTenant).not.toHaveBeenCalled();
  });
});
