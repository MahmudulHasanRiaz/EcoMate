import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { ChannelEntitiesService, isOpenNowHours, slugify } from '../channel-entities.service';
describe('ChannelEntitiesService', () => {
  it('slugify showroom name', () => { expect(slugify('Dhaka Flagship!')).toBe('dhaka-flagship'); });
  it('rejects unknown messaging platform', async () => {
    const svc = new ChannelEntitiesService(attachSqlFake({} as any), undefined, undefined, attachSqlFake({} as any) as never);
    await expect(svc.createEntity({ channel: 'MESSAGING', platform: 'myspace', name: 'X' })).rejects.toThrow('Select a messaging platform');
  });
  it('assignStaff dedupes roles', async () => {
    const upsert = jest.fn(async (a: any) => a.create);
    const prisma: any = {
      warehouse: { findFirst: jest.fn(async () => ({ id: 'w1' })) },
      userProfile: { findFirst: jest.fn(async () => ({ id: 'u1' })) },
      posShowroomStaff: { upsert },
    };
    const svc = new ChannelEntitiesService(attachSqlFake(prisma), undefined, undefined, attachSqlFake(prisma) as never);
    const r: any = await svc.assignStaff('w1', { userId: 'u1', roles: ['POS_CASHIER','POS_CASHIER','POS_SALESMAN'] });
    expect(r.roles).toEqual(['POS_CASHIER','POS_SALESMAN']);
  });
});

describe('showroomReport gaps', () => {
  it('payment filter, refunds KPI, by-day', async () => {
    const orderFind = jest.fn(async () => [
      { id: 'o1', displayId: '1', total: 100, createdAt: new Date('2026-12-01T10:00:00Z'), posSession: { cashierId: 'u1' }, payments: [{ gatewayCode: 'cash', amount: 100 }] },
      { id: 'o2', displayId: '2', total: 50, createdAt: new Date('2026-12-02T10:00:00Z'), posSession: null, payments: [{ gatewayCode: 'cash', amount: 50 }] },
    ]);
    const prisma: any = {
      warehouse: { findFirst: jest.fn(async () => ({ id: 'w1' })) },
      order: {
        findMany: orderFind,
        aggregate: jest.fn(async () => ({ _count: 2, _sum: { total: 150 } })),
        groupBy: jest.fn(async () => [
          { posSessionId: 's1', _count: 1, _sum: { total: 100 } },
          { posSessionId: null, _count: 1, _sum: { total: 50 } },
        ]),
      },
      posSession: { findMany: jest.fn(async () => [{ id: 's1', cashierId: 'u1' }]) },
      $queryRaw: jest.fn(async () => [
        { date: '2026-12-01', orders: '1', sales: '100' },
        { date: '2026-12-02', orders: '1', sales: '50' },
      ]),
      refund: { aggregate: jest.fn(async () => ({ _count: 1, _sum: { amount: 20 } })) },
    };
    const svc = new ChannelEntitiesService(attachSqlFake(prisma), undefined, undefined, attachSqlFake(prisma) as never);
    const r: any = await svc.showroomReport('w1', undefined, undefined, undefined, 'cash');
    expect(orderFind.mock.calls[0][0].where.payments).toEqual({ some: { gatewayCode: 'cash', status: 'PAID' } });
    expect(r.refunds).toBe(20); expect(r.refundCount).toBe(1);
    expect(r.orders).toBe(2); expect(r.sales).toBe(150); expect(r.avgOrder).toBe(75);
    expect(r.truncated).toBe(false);
    expect(r.byStaff).toEqual([
      { staffId: 'u1', orders: 1, sales: 100 },
      { staffId: 'unknown', orders: 1, sales: 50 },
    ]);
    expect(r.byDay).toEqual([
      { date: '2026-12-01', orders: 1, sales: 100 },
      { date: '2026-12-02', orders: 1, sales: 50 },
    ]);
    expect(r.rows[0].paymentMethods).toEqual(['cash']);
  });

  it('Slice C: totals stay exact when the row window truncates at 500', async () => {
    const rows = Array.from({ length: 500 }, (_, i) => ({
      id: `o${i}`, displayId: `${i}`, total: 10,
      createdAt: new Date('2026-12-01T10:00:00Z'),
      posSession: { cashierId: 'u1' }, payments: [{ gatewayCode: 'cash', amount: 10 }],
    }));
    const prisma: any = {
      warehouse: { findFirst: jest.fn(async () => ({ id: 'w1' })) },
      order: {
        findMany: jest.fn(async () => rows),
        // 600 orders / 6000 sales in range; the 500 returned rows only sum to 5000.
        aggregate: jest.fn(async () => ({ _count: 600, _sum: { total: 6000 } })),
        groupBy: jest.fn(async () => [{ posSessionId: 's1', _count: 600, _sum: { total: 6000 } }]),
      },
      posSession: { findMany: jest.fn(async () => [{ id: 's1', cashierId: 'u1' }]) },
      $queryRaw: jest.fn(async () => [{ date: '2026-12-01', orders: '600', sales: '6000' }]),
      refund: { aggregate: jest.fn(async () => ({ _count: 0, _sum: { amount: null } })) },
    };
    const svc = new ChannelEntitiesService(attachSqlFake(prisma), undefined, undefined, attachSqlFake(prisma) as never);
    const r: any = await svc.showroomReport('w1');
    expect(r.orders).toBe(600); expect(r.sales).toBe(6000); expect(r.avgOrder).toBe(10);
    expect(r.rows).toHaveLength(500); expect(r.truncated).toBe(true);
    expect(r.byDay).toEqual([{ date: '2026-12-01', orders: 600, sales: 6000 }]);
    expect(r.byStaff).toEqual([{ staffId: 'u1', orders: 600, sales: 6000 }]);
  });
});

describe('terminal heartbeat + day close', () => {
  it('heartbeat stamps lastSeenAt and queue', async () => {
    const prisma: any = { posTerminal: {
      findFirst: jest.fn(async () => ({ id: 't1', offlineQueueCount: 0 })),
      update: jest.fn(async (a: any) => a.data) } };
    const svc = new ChannelEntitiesService(attachSqlFake(prisma), undefined, undefined, attachSqlFake(prisma) as never);
    const r: any = await svc.terminalHeartbeat('w1', 't1', { offlineQueueCount: 3 });
    expect(r.offlineQueueCount).toBe(3); expect(r.lastSeenAt).toBeInstanceOf(Date);
  });
  it('Z report expected cash = opening + cash - refunds', async () => {
    const prisma: any = {
      warehouse: { findFirst: jest.fn(async () => ({ id: 'w1' })) },
      posSession: { findMany: jest.fn(async () => [{ id: 's1', cashierId: 'u1', terminalId: 't1', status: 'open',
        openingBalance: 1000, closingBalance: null, expectedBalance: null, openedAt: new Date(), closedAt: null }]) },
      order: { findMany: jest.fn(async () => [{ total: 500, payments: [{ gatewayCode: 'cash', amount: 500 }] }]) },
      refund: { aggregate: jest.fn(async () => ({ _count: 1, _sum: { amount: 50 } })) },
    };
    const svc = new ChannelEntitiesService(attachSqlFake(prisma), undefined, undefined, attachSqlFake(prisma) as never);
    const z: any = await svc.dayCloseReport('w1', '2026-12-04');
    expect(z.expectedCash).toBe(1450); expect(z.openSessions).toBe(1);
    expect(z.date).toBe('2026-12-04');
    // Asia/Dhaka day: 2026-12-04 00:00 Dhaka = 2026-12-03T18:00:00Z.
    const range = prisma.order.findMany.mock.calls[0][0].where.createdAt;
    expect(range.gte.toISOString()).toBe('2026-12-03T18:00:00.000Z');
    expect(range.lt.toISOString()).toBe('2026-12-04T18:00:00.000Z');
  });
});

describe('audit validation + showroom close', () => {
  it('requires WhatsApp phone and phone-call phone', async () => {
    const svc = new ChannelEntitiesService(attachSqlFake({} as any), undefined, undefined, attachSqlFake({} as any) as never);
    await expect(svc.createEntity({ channel: 'MESSAGING', platform: 'whatsapp', name: 'WA' })).rejects.toThrow('WhatsApp number is required');
    await expect(svc.createEntity({ channel: 'PHONE_CALL', name: 'Desk' })).rejects.toThrow('Phone number is required');
  });
  it('closes showroom with staff instead of deleting history', async () => {
    const update = jest.fn(async (a:any)=>({id:'w1',...a.data}));
    const prisma:any={ warehouse:{findFirst:jest.fn(async()=>({id:'w1',name:'Main'})),update},
      posSession:{count:jest.fn(async()=>0)}, posShowroomStaff:{count:jest.fn(async()=>1)}, posTerminal:{count:jest.fn(async()=>0)} };
    const svc=new ChannelEntitiesService(attachSqlFake(prisma), undefined, undefined, attachSqlFake(prisma) as never);
    await expect(svc.removeShowroom('w1')).resolves.toMatchObject({closed:true});
    expect(update).toHaveBeenCalledWith(expect.objectContaining({data:{isActive:false}}));
  });
  it('demotes an empty showroom to storage on delete', async () => {
    const update = jest.fn(async (a:any)=>({id:'w1',...a.data}));
    const prisma:any={ warehouse:{findFirst:jest.fn(async()=>({id:'w1',name:'Shop'})),update},
      posSession:{count:jest.fn(async()=>0)}, posShowroomStaff:{count:jest.fn(async()=>0)}, posTerminal:{count:jest.fn(async()=>0)} };
    const svc=new ChannelEntitiesService(attachSqlFake(prisma), undefined, undefined, attachSqlFake(prisma) as never);
    await expect(svc.removeShowroom('w1')).resolves.toMatchObject({closed:false});
    expect(update).toHaveBeenCalledWith({where:{id:'w1'},data:{type:'storage',isActive:false}});
  });
});

describe('POS openNow consistency (overview vs listShowrooms)', () => {
  const atDhaka = (h: number, m = 0) => new Date(Date.UTC(2026, 11, 4, h - 6, m)); // Asia/Dhaka = UTC+6
  it('parses 12h, one-sided meridiem, 24h and overnight hours', () => {
    expect(isOpenNowHours('9 AM - 9 PM', atDhaka(10))).toBe(true);
    expect(isOpenNowHours('9 AM - 9 PM', atDhaka(22))).toBe(false);
    expect(isOpenNowHours('9-5 PM', atDhaka(10))).toBe(true);
    expect(isOpenNowHours('1-5 PM', atDhaka(10))).toBe(false);
    expect(isOpenNowHours('1-5 PM', atDhaka(14))).toBe(true);
    expect(isOpenNowHours('09:00-21:00', atDhaka(10))).toBe(true);
    expect(isOpenNowHours('10:00-22:00', atDhaka(23))).toBe(false);
    expect(isOpenNowHours('8 PM - 2 AM', atDhaka(23))).toBe(true);
    expect(isOpenNowHours('8 PM - 2 AM', atDhaka(10))).toBe(false);
    expect(isOpenNowHours(null, atDhaka(3))).toBe(true);
    expect(isOpenNowHours('whenever', atDhaka(3))).toBe(true);
  });
  it('overview counts all showrooms like the list, openNow excludes inactive, no landing', async () => {
    const rows = [
      { id: 'w1', name: 'Open', type: 'showroom', isActive: true, hours: null, posStaff: [], posTerminals: [], posSessions: [] },
      { id: 'w2', name: 'Closed', type: 'showroom', isActive: false, hours: null, posStaff: [], posTerminals: [], posSessions: [] },
    ];
    const prisma: any = {
      store: { findMany: jest.fn(async () => [
        { id: 's1', name: 'Shop', status: 'PENDING', healthState: 'DISCONNECTED', autoSyncEnabled: true, lastError: null },
      ]) },
      warehouse: { findMany: jest.fn(async () => rows) },
      salesChannelEntity: { findMany: jest.fn(async () => []) },
      order: { groupBy: jest.fn(async () => []), aggregate: jest.fn(async () => ({ _count: 0, _sum: { total: null } })) },
      posTerminal: { findMany: jest.fn(async () => []) },
      storeSyncIssue: { groupBy: jest.fn(async () => []), findMany: jest.fn(async () => []) },
    };
    const svc = new ChannelEntitiesService(attachSqlFake(prisma), undefined, undefined, attachSqlFake(prisma) as never);
    const list: any[] = await svc.listShowrooms();
    const overview: any = await svc.overview();
    expect(overview.pos.showrooms).toBe(list.length);
    expect(overview.pos.openNow).toBe(list.filter((w) => w.isOpenNow).length);
    expect(overview.pos.openNow).toBe(1);
    expect(overview).not.toHaveProperty('landing');
    expect(overview.attention[0].title).toContain('Pending connection');
  });
});

describe('showroomReport by-day timezone (Asia/Dhaka regression)', () => {
  it('buckets by Dhaka business day, not UTC day', async () => {
    // 2026-12-01T19:30Z is 2026-12-02 01:30 in Dhaka: UTC bucketing
    // filed it under Dec 1, Dhaka bucketing under Dec 2. The raw SQL
    // must pin the naive-UTC createdAt to UTC, then read the Dhaka date
    // (analytics revenue-trend pattern) in SELECT and GROUP BY alike.
    const queryRaw = jest.fn(async () => [
      { date: '2026-12-02', orders: '1', sales: '100' },
    ]);
    const prisma: any = {
      warehouse: { findFirst: jest.fn(async () => ({ id: 'w1' })) },
      order: {
        findMany: jest.fn(async () => []),
        aggregate: jest.fn(async () => ({ _count: 1, _sum: { total: 100 } })),
        groupBy: jest.fn(async () => []),
      },
      posSession: { findMany: jest.fn(async () => []) },
      $queryRaw: queryRaw,
      refund: { aggregate: jest.fn(async () => ({ _count: 0, _sum: { amount: null } })) },
    };
    const svc = new ChannelEntitiesService(attachSqlFake(prisma), undefined, undefined, attachSqlFake(prisma) as never);
    const r: any = await svc.showroomReport('w1');
    expect(r.byDay).toEqual([{ date: '2026-12-02', orders: 1, sales: 100 }]);
    const sqlArg: any = queryRaw.mock.calls[0][0];
    const sqlText: string = (sqlArg.strings ?? []).join('?');
    const dhaka = "((o.\"createdAt\" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Dhaka')::date";
    expect(sqlText.split(dhaka).length - 1).toBe(2); // SELECT + GROUP BY
    expect(sqlText).not.toContain("DATE(o.\"createdAt\" AT TIME ZONE 'UTC')");
  });
});
