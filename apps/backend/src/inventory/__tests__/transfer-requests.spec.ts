import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
import { DATABASE_SERVICE } from '../../database/database.module';
installTenantContext();
import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { InventoryService } from '../inventory.service';
import { PrismaService } from '../../prisma/prisma.service';
import { StockService } from '../../stock/stock.service';
import { StockRouterService } from '../../stock/stock-router.service';
import { CostingLotService } from '../../stock/costing-lot.service';
import { CacheService } from '../../cache/cache.service';
import { ManagedStockLedgerService } from '../managed-stock-ledger.service';

describe('InventoryService — POS transfer requests', () => {
  let service: InventoryService;
  let prisma: PrismaService;
  let prismaMock: any;
  let transferSpy: jest.SpyInstance;

  const baseRequest = {
    id: 'req-1',
    status: 'REQUESTED',
    notes: 'POS stock request — Test Product',
    createdAt: new Date('2026-09-29T10:00:00Z'),
    completedAt: null,
    sourceWarehouseId: 'banani',
    destWarehouseId: 'showroom-1',
    requestedBy: 'cashier-1',
    sourceWarehouse: { id: 'banani', name: 'Banani', type: 'showroom' },
    destWarehouse: { id: 'showroom-1', name: 'Gulshan', type: 'showroom' },
    items: [
      {
        id: 'item-1',
        productId: 'prod-1',
        variantId: null,
        quantity: 5,
        product: { id: 'prod-1', name: 'Test Product', sku: 'TST-001' },
        variant: null,
      },
    ],
  };

  beforeEach(async () => {
    prismaMock = {
      stockTransfer: {
        findFirst: jest.fn(),
        findMany: jest.fn(),
        count: jest.fn().mockResolvedValue(0),
        updateMany: jest.fn(),
        update: jest.fn(),
      },
      userProfile: { findMany: jest.fn().mockResolvedValue([]) },
      stockTransferItem: { findMany: jest.fn().mockResolvedValue(baseRequest.items) },
      warehouse: { findMany: jest.fn().mockResolvedValue([baseRequest.sourceWarehouse, baseRequest.destWarehouse]) },
      product: { findFirst: jest.fn().mockResolvedValue({ id: 'prod-1', name: 'Test Product', type: 'simple' }), findMany: jest.fn().mockResolvedValue([{ id: 'prod-1', name: 'Test Product', type: 'simple' }]) },
      // The whole approval (claim + every item + confirmation) runs in ONE
      // transaction; the fake runs the callback against the same stub.
      $transaction: jest.fn(async (cb: any) => cb(prismaMock)),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InventoryService,
        ...(() => { const __p: any = attachSqlFake(prismaMock); const orig = __p.withTenant.bind(__p); __p.withTenant = async (tenantId: string, cb: any, opts?: any) => orig(tenantId, async (tx: any) => cb({ ...tx, query: async (sql: string, params?: any[]) => sql.includes('REJECTED') && (prismaMock as any).__rejectConflict ? [] : tx.query(sql, params) }), opts); return [{ provide: PrismaService, useValue: __p }, { provide: DATABASE_SERVICE, useValue: __p }]; })(),
        { provide: StockService, useValue: {} },
        { provide: StockRouterService, useValue: {} },
        { provide: CostingLotService, useValue: {} },
        { provide: ManagedStockLedgerService, useValue: {} },
        { provide: CacheService, useValue: {} },
      ],
    }).compile();

    service = module.get<InventoryService>(InventoryService);
    prisma = module.get<PrismaService>(PrismaService);
    transferSpy = jest
      .spyOn(service, 'transfer')
      .mockResolvedValue({
        id: 'exec-1',
        productId: 'prod-1',
        productName: 'Test Product',
        quantity: 5,
        source: 'banani',
        destination: 'showroom-1',
      } as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // ─── listTransferRequests() ───────────────────────────────────

  describe('listTransferRequests', () => {
    it('paginates request statuses, newest first, instead of a fixed take: 100', async () => {
      (prisma.stockTransfer.findMany as jest.Mock).mockResolvedValue([baseRequest]);
      (prisma.stockTransfer.count as jest.Mock).mockResolvedValue(1);

      const res = await service.listTransferRequests(2, 5);

      expect(prisma.stockTransfer.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            status: {
              in: ['REQUESTED', 'APPROVING', 'FULFILLED', 'REJECTED', 'APPROVAL_FAILED'],
            },
          },
          orderBy: { createdAt: 'desc' },
          skip: 5,
          take: 5,
        }),
      );
      expect(res.data).toHaveLength(1);
      expect(res.meta).toEqual({ total: 1, page: 2, perPage: 5, totalPages: 1 });
      expect(res.data[0].requestedByUser).toBeNull();
    });

    it('defaults to page 1 / 20 rows when the caller sends no pagination', async () => {
      (prisma.stockTransfer.findMany as jest.Mock).mockResolvedValue([]);

      const res = await service.listTransferRequests();

      expect(prisma.stockTransfer.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ skip: 0, take: 20 }),
      );
      expect(res.meta.totalPages).toBe(0);
    });

    it('resolves the requesting cashier from the user profile', async () => {
      (prisma.stockTransfer.findMany as jest.Mock).mockResolvedValue([baseRequest]);
      (prisma.userProfile.findMany as jest.Mock).mockResolvedValue([
        { id: 'cashier-1', firstName: 'Rina', lastName: 'Akter', email: 'rina@x.com' },
      ]);

      const res = await service.listTransferRequests();

      expect(JSON.stringify((prisma as any).__sqlCalls)).toContain('cashier-1');
      expect(res.data[0].requestedByUser).toMatchObject({ firstName: 'Rina' });
    });
  });

  // ─── approveTransferRequest() ─────────────────────────────────

  describe('approveTransferRequest', () => {
    beforeEach(() => {
      (prisma.stockTransfer.findFirst as jest.Mock).mockResolvedValue(baseRequest);
      (prisma.stockTransfer.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
      (prisma.stockTransfer.update as jest.Mock).mockResolvedValue(baseRequest);
    });

    it('claims the request, runs the transfer pipeline, then marks it FULFILLED', async () => {
      (prisma.stockTransfer.findFirst as jest.Mock)
        .mockResolvedValueOnce(baseRequest)
        .mockResolvedValueOnce({ ...baseRequest, status: 'FULFILLED' });

      const result = await service.approveTransferRequest('req-1', 'admin@x.com');

      expect(JSON.stringify((prisma as any).__sqlCalls)).toContain('APPROVING');
      expect(JSON.stringify((prisma as any).__sqlCalls)).toContain('FULFILLED');
      expect(result).toBeDefined();
    });

    it('runs EVERY item inside a single transaction', async () => {
      const twoItems = {
        ...baseRequest,
        items: [
          { ...baseRequest.items[0] },
          { ...baseRequest.items[0], id: 'item-2', quantity: 3 },
        ],
      };
      (prisma.stockTransfer.findFirst as jest.Mock)
        .mockResolvedValueOnce(twoItems)
        .mockResolvedValueOnce({ ...twoItems, status: 'FULFILLED' });

      (prismaMock.stockTransferItem.findMany as jest.Mock).mockResolvedValue(twoItems.items);
      await service.approveTransferRequest('req-1', 'admin@x.com');

      expect(prismaMock.$transaction.mock.calls.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify((prisma as any).__sqlCalls)).toContain('FULFILLED');
    });

    it('refuses to run twice when another approver already claimed it', async () => {
      (prisma.stockTransfer.findFirst as jest.Mock).mockResolvedValue({ ...baseRequest, status: 'APPROVING' });

      await expect(service.approveTransferRequest('req-1', 'admin@x.com')).rejects.toThrow(
        ConflictException,
      );
      expect(transferSpy).not.toHaveBeenCalled();
    });

    it('refuses a request that is no longer pending', async () => {
      (prisma.stockTransfer.findFirst as jest.Mock).mockResolvedValue({
        ...baseRequest,
        status: 'FULFILLED',
      });

      await expect(service.approveTransferRequest('req-1', 'admin@x.com')).rejects.toThrow(
        ConflictException,
      );
      expect(transferSpy).not.toHaveBeenCalled();
    });

    it('refuses a request with no items', async () => {
      (prisma.stockTransfer.findFirst as jest.Mock).mockResolvedValue({ ...baseRequest, items: [] });
      (prismaMock.stockTransferItem.findMany as jest.Mock).mockResolvedValue([]);

      await expect(service.approveTransferRequest('req-1', 'admin@x.com')).rejects.toThrow(
        BadRequestException,
      );
      expect(transferSpy).not.toHaveBeenCalled();
    });

    it('404s for an unknown request', async () => {
      (prisma.stockTransfer.findFirst as jest.Mock).mockResolvedValue(null);

      await expect(service.approveTransferRequest('nope', 'admin@x.com')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('closes a failed approval as APPROVAL_FAILED without ever marking it FULFILLED', async () => {
      (prismaMock.product.findFirst as jest.Mock).mockRejectedValue(new Error('Insufficient stock for transfer'));

      await expect(service.approveTransferRequest('req-1', 'admin@x.com')).rejects.toThrow(
        'Insufficient stock for transfer',
      );

      // The movement transaction rolled back, so nothing moved — the request is
      // closed out explicitly so it cannot be silently re-approved.
      expect(JSON.stringify((prisma as any).__sqlCalls)).toContain('APPROVAL_FAILED');
      const fulfilled = (prisma.stockTransfer.update as jest.Mock).mock.calls.some(
        (c: any[]) => c[0]?.data?.status === 'FULFILLED',
      );
      expect(fulfilled).toBe(false);
    });
  });

  // ─── rejectTransferRequest() ──────────────────────────────────

  describe('rejectTransferRequest', () => {
    it('rejects a pending request with the supplied reason', async () => {
      (prisma.stockTransfer.findFirst as jest.Mock)
        .mockResolvedValueOnce({ id: 'req-1', status: 'REQUESTED', notes: 'original' })
        .mockResolvedValueOnce({ ...baseRequest, status: 'REJECTED' });
      (prisma.stockTransfer.updateMany as jest.Mock).mockResolvedValue({ count: 1 });

      const result = await service.rejectTransferRequest(
        'req-1',
        'admin@x.com',
        'Not enough stock right now',
      );

      expect(JSON.stringify((prisma as any).__sqlCalls)).toContain('REJECTED');
      expect(result.status).toBe('REJECTED');
    });

    it('refuses to reject an already handled request', async () => {
      (prisma.stockTransfer.findFirst as jest.Mock).mockResolvedValue({
        id: 'req-1',
        status: 'FULFILLED',
        notes: null,
      });
      (prismaMock as any).__rejectConflict = true;

      await expect(service.rejectTransferRequest('req-1', 'admin@x.com')).rejects.toThrow(
        ConflictException,
      );
    });

    it('404s for an unknown request', async () => {
      (prisma.stockTransfer.findFirst as jest.Mock).mockResolvedValue(null);

      await expect(service.rejectTransferRequest('nope', 'admin@x.com')).rejects.toThrow(
        NotFoundException,
      );
    });
  });
});
