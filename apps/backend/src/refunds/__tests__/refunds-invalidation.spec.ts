import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
import { DATABASE_SERVICE } from '../../database/database.module';
installTenantContext();
/**
 * P2 §6 — analytics freshness: refund mutations drop `analytics:*`.
 *
 * Refunds feed the reversal line, the informational total and settlement;
 * the @Optional cache keeps unit tests provider-free (no-op path).
 */
import { Test, TestingModule } from '@nestjs/testing';
import { RefundsService } from '../refunds.service';
import { PrismaService } from '../../prisma/prisma.service';
import { CacheService } from '../../cache/cache.service';
import { CancelReturnStockService } from '../../stock/cancel-return-stock.service';

describe('RefundsService analytics invalidation', () => {
  let service: RefundsService;
  const txMocks: any = {
    refund: {
      update: jest.fn(),
      aggregate: jest.fn(),
      create: jest.fn(),
    },
    payment: {
      // Prisma returns the created row; the service reads its id to anchor the
      // Phase 2 journal mirror on it.
      create: jest
        .fn()
        .mockImplementation(async ({ data }: any) => ({ id: 'pay-refund-1', ...data })),
    },
    orderStatus: { findFirst: jest.fn() },
    order: { findFirst: jest.fn(), update: jest.fn() },
  };
  const mockPrisma: any = {
    $transaction: jest.fn(async (fn: any) => fn(txMocks)),
    refund: {
      findFirst: jest.fn(),
      create: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }),
    },
    orderStatus: { findFirst: jest.fn() },
    order: { findFirst: jest.fn(), update: jest.fn() },
    // Refund ceiling is the PAID amount, not the order total.
    payment: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 1000 } }),
      findFirst: jest.fn().mockResolvedValue({ id: 'p1' }),
    },
    dispatch: { findFirst: jest.fn().mockResolvedValue(null) },
    paymentGateway: {
      findFirst: jest.fn().mockResolvedValue({ id: 'gw-1', code: 'bkash', accountId: null }),
      findMany: jest.fn().mockResolvedValue([{ id: 'gw-1', code: 'bkash', accountId: null }]),
    },
  };
  const mockCache: any = {
    invalidateByPrefix: jest.fn().mockResolvedValue(undefined),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RefundsService,
        ...(() => { const __p = attachSqlFake(mockPrisma); return [{ provide: PrismaService, useValue: __p }, { provide: DATABASE_SERVICE, useValue: __p }]; })(),
        { provide: CacheService, useValue: mockCache },
        {
          provide: CancelReturnStockService,
          useValue: { releaseForCancellation: jest.fn() },
        },
      ],
    }).compile();
    service = module.get(RefundsService);
  });

  it('drops analytics:* after create', async () => {
    mockPrisma.order.findFirst.mockResolvedValue({
      id: 'o1',
      total: 1000,
      kind: 'SALE',
    });
    mockPrisma.refund.create.mockImplementation(async (args: any) => ({
      id: 'r1',
      status: 'pending',
      ...args.data,
    }));
    // create() writes Refund + negative ledger row inside one $transaction.
    txMocks.refund.create.mockImplementation(async (args: any) => ({
      id: 'r1',
      status: 'pending',
      ...args.data,
    }));

    await service.create({
      orderId: 'o1',
      amount: 100,
      method: 'bkash',
      reason: 'Customer request',
    } as any);

    expect(mockCache.invalidateByPrefix).toHaveBeenCalledWith('analytics:');
  });

  it('drops analytics:* after updateStatus to completed', async () => {
    mockPrisma.refund.findFirst.mockResolvedValue({
      id: 'r1',
      orderId: 'o1',
      status: 'approved',
      amount: 100,
      method: 'bkash',
      notes: null,
    });
    txMocks.refund.update.mockImplementation(async (args: any) => ({
      id: 'r1',
      order: { id: 'o1', displayId: 'ORD-1' },
      ...args.data,
    }));
    txMocks.order.findFirst.mockResolvedValue({ total: 1000 });
    txMocks.refund.aggregate.mockResolvedValue({ _sum: { amount: 100 } });
    txMocks.order.update.mockResolvedValue({});

    await service.updateStatus(
      'r1',
      { status: 'completed' } as any,
      'staff-1',
    );

    expect(mockCache.invalidateByPrefix).toHaveBeenCalledWith('analytics:');
  });
});
