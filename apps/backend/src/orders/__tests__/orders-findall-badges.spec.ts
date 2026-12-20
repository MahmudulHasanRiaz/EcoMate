import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { BadRequestException } from '@nestjs/common';
import { OrdersService } from '../orders.service';

describe('OrdersService.findAll badges + exchangeScope filter', () => {
  let service: OrdersService;
  let prisma: any;

  const baseRow = {
    id: 'order-1',
    displayId: 'ORD-1',
    total: 1000,
    shippingAddress: null,
    timeline: [],
    dispatches: [],
    editLock: null,
  };

  beforeEach(() => {
    prisma = {
      order: {
        findMany: jest.fn(),
        count: jest.fn(),
        groupBy: jest.fn(),
      },
    };
    service = new OrdersService(attachSqlFake(prisma), ...Array(33).fill({}), attachSqlFake(prisma) as never);
    prisma.order.findMany.mockResolvedValue([]);
    prisma.order.count.mockResolvedValue(0);
    prisma.order.groupBy.mockResolvedValue([]);
  });

  it('maps _count to badge flags', async () => {
    prisma.order.findMany.mockResolvedValue([
      { ...baseRow, returnsCount: '2', exchangesCount: '1', _count: { returns: 2, exchanges: 1 } },
      { ...baseRow, id: 'order-2', returnsCount: '0', exchangesCount: '0', _count: { returns: 0, exchanges: 0 } },
    ]);
    const res: any = await service.findAll({ page: 1, perPage: 10 });
    expect(res.data[0]).toMatchObject({
      hasActiveReturn: true,
      activeReturnCount: 2,
      hasActiveExchange: true,
      activeExchangeCount: 1,
    });
    expect(res.data[1]).toMatchObject({
      hasActiveReturn: false,
      activeReturnCount: 0,
      hasActiveExchange: false,
      activeExchangeCount: 0,
    });
  });

  it('requests filtered relation counts in one query (no N+1)', async () => {
    await service.findAll({ page: 1, perPage: 10 });
    const sql = (prisma as any).__sqlCalls.map((c: any) => c.sql).join('\n');
    expect(sql).toContain('AS "returnsCount"');
    expect(sql).toContain('AS "exchangesCount"');
    expect(sql).toContain("r.status <> 'CLOSED'");
    expect(sql).toContain('xo."trashedAt" IS NULL');
  });

  it('filters kind=EXCHANGE by type=FULL via exchangeScope', async () => {
    await service.findAll({ kind: 'EXCHANGE', type: 'FULL' } as any);
    const calls = (prisma as any).__sqlCalls;
    expect(calls.some((c: any) => c.sql.includes('o."exchangeScope" =') && c.params.includes('FULL'))).toBe(true);
  });

  it('filters kind=EXCHANGE by type=PARTIAL via exchangeScope', async () => {
    await service.findAll({ kind: 'EXCHANGE', type: 'PARTIAL' } as any);
    const calls = (prisma as any).__sqlCalls;
    expect(calls.some((c: any) => c.sql.includes('o."exchangeScope" =') && c.params.includes('PARTIAL'))).toBe(true);
  });

  it('rejects unknown type values', async () => {
    await expect(
      service.findAll({ kind: 'EXCHANGE', type: 'BOGUS' } as any),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects type filter without kind=EXCHANGE', async () => {
    await expect(service.findAll({ type: 'FULL' } as any)).rejects.toThrow(
      BadRequestException,
    );
  });
});
