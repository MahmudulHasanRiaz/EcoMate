import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { ChannelEntitiesService } from '../channel-entities.service';
import { ChannelEntitiesDrizzleRepository } from '../channel-entities-drizzle.repository';

/**
 * Packet12-B dual-path tests, 'channel-entities.reads' (pos
 * pattern): flag selection, SQL tenant predicate/params,
 * Decimal-exact mapping. Fakes only — golden proof is separate.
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
  'channel-entities.reads': {
    owner: 'drizzle-migration',
    description: 'Channel entity reads served by Drizzle.',
    expiry: 'Remove with the Prisma read path at L3.',
  },
  'channel-entities.writes': {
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
    DRIZZLE_CLOSURES: 'channel-entities.reads',
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

const entityRow = {
  tenantId: TENANT_ID,
  id: 'ent-1',
  channel: 'MESSAGING',
  platform: 'whatsapp',
  name: 'Shop',
  username: null,
  link: null,
  phone: '01xxx',
  address: null,
  note: null,
  logoUrl: null,
  icon: null,
  isActive: true,
  sortOrder: 0,
  createdAt: CREATED,
  updatedAt: CREATED,
};

describe('channel-entities.reads selection', () => {
  it('flag off: Prisma serves, database untouched', async () => {
    const prisma = {
      salesChannelEntity: {
        findMany: jest.fn().mockResolvedValue([{ id: 'ent-1' }]),
      },
    };
    const { database, withTenant } = makeDatabase();
    const svc = new ChannelEntitiesService(
      prisma as never,
      undefined,
      undefined,
      database as never,
      makeFlags({}),
    );
    const result: any = await inTenant(() => svc.listEntities('MESSAGING'));
    expect(result).toEqual([{ id: 'ent-1' }]);
    expect(prisma.salesChannelEntity.findMany).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: SQL path, tenant_id=$1, channel bound', async () => {
    const prisma = { salesChannelEntity: { findMany: jest.fn() } };
    const { database, query } = makeDatabase([[entityRow]]);
    const svc = new ChannelEntitiesService(
      prisma as never,
      undefined,
      undefined,
      database as never,
      enabled(),
    );
    const result: any = await inTenant(() => svc.listEntities('MESSAGING'));
    expect(prisma.salesChannelEntity.findMany).not.toHaveBeenCalled();
    expect(query.mock.calls[0][0]).toContain('e.tenant_id = $1');
    expect(query.mock.calls[0][1]).toEqual([TENANT_ID, 'MESSAGING']);
    expect(result[0].name).toBe('Shop');
    expect(result[0].createdAt).toEqual(CREATED);
  });

  it('enabled but no DatabaseService wired: throws, never silent Prisma', async () => {
    const svc = new ChannelEntitiesService(
      {} as never,
      undefined,
      undefined,
      undefined,
      enabled(),
    );
    await expect(inTenant(async () => svc.listWarehouses())).rejects.toThrow(
      /not wired/,
    );
  });
});

describe('ChannelEntitiesDrizzleRepository SQL shapes', () => {
  it('listShowrooms: include tree assembled, today agg exact', async () => {
    const warehouse = {
      tenantId: TENANT_ID,
      id: 'wh-1',
      name: 'শোরুম',
      slug: 'showroom',
      type: 'showroom',
      address: null,
      city: 'Dhaka',
      country: 'Bangladesh',
      phone: null,
      email: null,
      logoUrl: null,
      hours: '9 AM - 9 PM',
      isActive: true,
      createdAt: CREATED,
      updatedAt: CREATED,
    };
    const { database, query } = makeDatabase([
      [warehouse],
      [
        {
          tenantId: TENANT_ID,
          id: 'st-1',
          showroomId: 'wh-1',
          userId: 'u-1',
          roles: ['cashier'],
          createdAt: CREATED,
          updatedAt: CREATED,
          u__id: 'u-1',
          u__firstName: 'A',
          u__lastName: 'B',
          u__email: 'a@b.c',
          u__betterAuthUserId: null,
        },
      ],
      [],
      [
        {
          id: 'ses-1',
          showroomId: 'wh-1',
          cashierId: 'u-1',
          openedAt: CREATED,
          terminalId: null,
        },
      ],
      [{ showroomId: 'wh-1', _count: 3, _sumTotal: '1500.50' }],
    ]);
    const repo = new ChannelEntitiesDrizzleRepository(database as never);
    const rows = await repo.listShowrooms(TENANT_ID, CREATED);
    expect(rows[0].posStaff[0].user.firstName).toBe('A');
    expect(rows[0].posSessions[0].id).toBe('ses-1');
    expect(rows[0].ordersToday).toBe(3);
    expect(rows[0].salesToday).toBe(1500.5);
    for (const call of query.mock.calls)
      expect(call[0]).toContain('tenant_id = $1');
    expect(query.mock.calls[4][1]).toEqual([
      TENANT_ID,
      ['wh-1'],
      CREATED.toISOString(),
    ]);
  });

  it('showroomReportData: Decimal sums exact, EXISTS tenant-scoped', async () => {
    const { database, query } = makeDatabase([
      [{ _count: 2, _sumTotal: '99999999.99' }],
      [{ posSessionId: 'ses-1', _count: 2, _sumTotal: '99999999.99' }],
      [{ date: '2026-12-01', orders: '2', sales: '99999999.99' }],
      [{ _count: 1, _sumAmount: '10.10' }],
      [
        {
          id: 'o-1',
          displayId: '1001',
          total: '500.00',
          createdAt: CREATED,
          posSessionId: 'ses-1',
          cashierId: 'u-1',
        },
      ],
      [{ orderId: 'o-1', gatewayCode: 'cash', amount: '500.00' }],
      [{ id: 'ses-1', cashierId: 'u-1' }],
    ]);
    const repo = new ChannelEntitiesDrizzleRepository(database as never);
    const data = await repo.showroomReportData(TENANT_ID, 'wh-1', {
      staffId: 'u-1',
      payment: 'cash',
    });
    expect(data.totals._sum.total).toBeInstanceOf(Prisma.Decimal);
    expect(data.totals._sum.total?.toString()).toBe('99999999.99');
    expect(data.orders[0].total.toString()).toBe('500');
    expect(data.orders[0].posSession).toEqual({ cashierId: 'u-1' });
    expect(data.orders[0].payments[0].amount.toString()).toBe('500');
    expect(query.mock.calls[0][0]).toContain('ps.tenant_id = $1');
    expect(query.mock.calls[0][0]).toContain('p.tenant_id = $1');
    expect(query.mock.calls[0][1]).toEqual([TENANT_ID, 'wh-1', 'u-1', 'cash']);
    // byDay raw gains explicit tenant predicate (RLS-only before).
    expect(query.mock.calls[2][0]).toContain('o.tenant_id = $1');
    expect(query.mock.calls[2][0]).toContain("AT TIME ZONE 'Asia/Dhaka'");
  });

  it('overviewData: entity split, channel group, terminal showroom', async () => {
    const { database, query } = makeDatabase([
      [
        {
          id: 'store-1',
          kind: 'WOOCOMMERCE',
          name: 'Shop',
          status: 'CONNECTED',
          healthState: 'HEALTHY',
          autoSyncEnabled: true,
          lastError: null,
          lastSyncAt: CREATED,
          createdAt: CREATED,
        },
      ],
      [{ id: 'wh-1', hours: null, isActive: true }],
      [
        { channel: 'MESSAGING', isActive: true },
        { channel: 'PHONE_CALL', isActive: false },
      ],
      [{ channel: 'POS', _count: 4, _sumTotal: '2000.00' }],
      [
        {
          id: 't-1',
          name: 'Counter 1',
          showroomId: 'wh-1',
          lastSeenAt: CREATED,
          offlineQueueCount: 2,
          showroomName: 'শোরুম',
        },
      ],
      [],
      [{ storeId: 'store-1', startedAt: CREATED, finishedAt: CREATED }],
    ]);
    const repo = new ChannelEntitiesDrizzleRepository(database as never);
    const data = await repo.overviewData(TENANT_ID, CREATED);
    expect(data.messagingRows).toEqual([{ isActive: true }]);
    expect(data.phoneRows).toEqual([{ isActive: false }]);
    expect(data.ordersToday[0]._sum.total?.toString()).toBe('2000');
    expect(data.terminals[0].showroom).toEqual({ name: 'শোরুম' });
    expect(data.latestRuns).toHaveLength(1);
    for (const call of query.mock.calls)
      expect(call[0]).toContain('tenant_id = $1');
    // No credential/settings columns selected for stores.
    expect(query.mock.calls[0][0]).not.toContain('settings');
    expect(query.mock.calls[0][0]).not.toContain('capabilities');
  });

  it('dayCloseData: session balances Decimal exact', async () => {
    const { database } = makeDatabase([
      [
        {
          id: 'ses-1',
          cashierId: 'u-1',
          terminalId: null,
          status: 'open',
          openingBalance: '1000.50',
          closingBalance: null,
          expectedBalance: null,
          openedAt: CREATED,
          closedAt: null,
        },
      ],
      [{ id: 'o-1', total: '250.25' }],
      [{ orderId: 'o-1', gatewayCode: 'cash', amount: '250.25' }],
      [{ _count: 0, _sumAmount: null }],
    ]);
    const repo = new ChannelEntitiesDrizzleRepository(database as never);
    const data = await repo.dayCloseData(
      TENANT_ID,
      'wh-1',
      CREATED,
      new Date(CREATED.getTime() + 86400000),
    );
    expect(data.sessions[0].openingBalance.toString()).toBe('1000.5');
    expect(data.sessions[0].closingBalance).toBeNull();
    expect(data.orders[0].payments[0].amount.toString()).toBe('250.25');
    expect(data.refundAgg._sum.amount).toBeNull();
  });
});
