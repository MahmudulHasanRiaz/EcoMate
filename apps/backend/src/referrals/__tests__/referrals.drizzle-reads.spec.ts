import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { ReferralsService } from '../referrals.service';
import { ReferralsDrizzleRepository } from '../referrals-drizzle.repository';

/**
 * Packet12-B dual-path tests, 'referrals.reads' (pos pattern):
 * flag selection, SQL tenant predicate/params, Decimal-exact
 * mapping. Fakes only — golden proof is separate.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const CREATED = new Date('2026-12-01T10:00:00.000Z');

function makeDatabase(responses: Record<string, unknown>[][] = [[]]) {
  const queue = [...responses];
  const query = jest.fn(async (_t: string, _p?: unknown[]) =>
    queue.length > 1 ? queue.shift()! : queue[0],
  );
  const withTenant = jest.fn(async (_id: string, fn: any, _o?: unknown) =>
    fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}

const REGISTERED = {
  'referrals.reads': {
    owner: 'drizzle-migration',
    description: 'Referral reads served by Drizzle.',
    expiry: 'Remove with the Prisma read path at L3.',
  },
  'referrals.writes': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'referrals.reads',
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

describe('referrals.reads selection', () => {
  it('flag off: Prisma serves settings, database untouched', async () => {
    const prisma = {
      systemSetting: {
        findFirst: jest.fn().mockResolvedValue({ value: '{"enabled":false}' }),
      },
    };
    const { database, withTenant } = makeDatabase();
    const svc = new ReferralsService(
      prisma as never,
      undefined,
      database as never,
      makeFlags({}),
    );
    const settings = await inTenant(() => svc.getSettings());
    expect(settings.enabled).toBe(false);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: validateCode via SQL, settings + code bound', async () => {
    const prisma = {
      systemSetting: { findFirst: jest.fn() },
      referral: { findFirst: jest.fn() },
    };
    const { database, query } = makeDatabase([
      [{ value: '{"enabled":true,"rewardAmountPoisha":500}' }],
      [{ isActive: true }],
    ]);
    const svc = new ReferralsService(
      prisma as never,
      undefined,
      database as never,
      enabled(),
    );
    const result = await inTenant(() => svc.validateCode(' abc123 '));
    expect(result).toEqual({
      valid: true,
      rewardAmountPoisha: 500,
      friendRewardAmountPoisha: 0,
      minOrderPoisha: 0,
    });
    expect(prisma.referral.findFirst).not.toHaveBeenCalled();
    expect(query.mock.calls[0][0]).toContain('s.tenant_id = $1');
    expect(query.mock.calls[1][0]).toContain('r.tenant_id = $1');
    expect(query.mock.calls[1][1]).toEqual([TENANT_ID, 'ABC123']);
  });

  it('enabled but no DatabaseService wired: throws, never silent Prisma', async () => {
    const svc = new ReferralsService(
      {} as never,
      undefined,
      undefined,
      enabled(),
    );
    await expect(inTenant(() => svc.getSettings())).rejects.toThrow(
      /not wired/,
    );
  });
});

describe('ReferralsDrizzleRepository SQL shapes', () => {
  it('listReferrals: referrer nested, _count leads, Decimal exact', async () => {
    const { database, query } = makeDatabase([
      [
        {
          tenantId: TENANT_ID,
          id: 'ref-1',
          code: 'ABC123',
          referrerId: 'u-1',
          totalReferrals: 2,
          totalReward: '1234.50',
          isActive: true,
          createdAt: CREATED,
          updatedAt: CREATED,
          u__id: 'u-1',
          u__firstName: 'A',
          u__lastName: 'B',
          u__email: 'a@b.c',
          u__phoneNumber: '01xxx',
          leadsCount: 3,
        },
      ],
      [{ total: 1 }],
    ]);
    const repo = new ReferralsDrizzleRepository(database as never);
    const { data, total } = await repo.listReferrals(TENANT_ID, 0, 20);
    expect(total).toBe(1);
    expect(data[0].totalReward).toBeInstanceOf(Prisma.Decimal);
    expect(String(data[0].totalReward)).toBe('1234.5');
    expect(data[0].referrer.firstName).toBe('A');
    expect(data[0]._count).toEqual({ leads: 3 });
    expect(query.mock.calls[0][0]).toContain('l.tenant_id = $1');
    expect(query.mock.calls[0][0]).toContain('u.tenant_id = $1');
    expect(query.mock.calls[0][1]).toEqual([TENANT_ID, 20, 0]);
  });

  it('leadCounts: FILTER counts in one tenant-scoped query', async () => {
    const { database, query } = makeDatabase([[{ pending: 2, converted: 5 }]]);
    const repo = new ReferralsDrizzleRepository(database as never);
    await expect(repo.leadCounts(TENANT_ID, 'ref-1')).resolves.toEqual({
      pending: 2,
      converted: 5,
    });
    expect(query.mock.calls[0][0]).toContain('l.tenant_id = $1');
    expect(query.mock.calls[0][1]).toEqual([TENANT_ID, 'ref-1']);
  });

  it('listLeads: order nested with Decimal total, null order kept', async () => {
    const lead = {
      tenantId: TENANT_ID,
      id: 'lead-1',
      referralId: 'ref-1',
      phone: '01xxx',
      name: null,
      status: 'converted',
      orderId: 'o-1',
      rewardAmount: '50.00',
      rewardGiven: true,
      createdAt: CREATED,
      updatedAt: CREATED,
      o__id: 'o-1',
      o__displayId: '1001',
      o__total: '999.99',
      o__statusId: 'st-1',
      o__createdAt: CREATED,
    };
    const { database } = makeDatabase([[lead], [{ total: 1 }]]);
    const repo = new ReferralsDrizzleRepository(database as never);
    const { data } = await repo.listLeads(TENANT_ID, 'ref-1', 0, 20);
    expect(data[0].rewardAmount?.toString()).toBe('50');
    expect(data[0].order.total.toString()).toBe('999.99');
    expect(data[0].order.createdAt).toEqual(CREATED);
  });
});
