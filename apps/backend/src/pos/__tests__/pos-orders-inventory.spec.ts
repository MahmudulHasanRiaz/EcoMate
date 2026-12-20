import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
import { DATABASE_SERVICE } from '../../database/database.module';
installTenantContext();
import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { PosOrdersService } from '../pos-orders.service';
import { PrismaService } from '../../prisma/prisma.service';
import { StockService } from '../../stock/stock.service';
import { StockRouterService } from '../../stock/stock-router.service';
import { ConfigService } from '@nestjs/config';
import { MediaResolverService } from '../../media/media-resolver.service';
import { TrackingCaptureService } from '../../tracking/tracking-capture.service';
import { TrackingSettingsService } from '../../tracking/tracking-settings.service';
import { CommissionsService } from '../../commissions/commissions.service';
import { CustomerAddressService } from '../../customers/customer-address.service';
import { SalesChannelService } from '../../sales-channel/sales-channel.service';

describe('PosOrdersService — Inventory-Aware Extensions', () => {
  let service: PosOrdersService;
  let prisma: PrismaService;
  let stock: StockService;
  let stockRouter: StockRouterService;
  let module: TestingModule;

  const mockSession = {
    id: 'session-1',
    cashierId: 'cashier-1',
    status: 'open',
    showroomId: 'showroom-1',
    showroom: { id: 'showroom-1', name: 'Gulshan' },
    openingBalance: 0,
    closingBalance: null,
    expectedBalance: null,
    notes: null,
    openedAt: new Date(),
    closedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const mockProduct = {
    id: 'prod-1',
    isActive: true,
    name: 'Test Product',
    basePrice: 1000,
    salePrice: null,
    managedStockQuantity: 10,
    reservedStock: 0,
    type: 'simple',
    images: [],
    sku: 'TST-001',
    variants: [],
  };

  const mockVariantProduct = {
    ...mockProduct,
    id: 'prod-2',
    type: 'variable',
    variants: [
      {
        id: 'variant-1',
        sku: 'TST-001-RED',
        managedStockQuantity: 5,
        reservedStock: 0,
        isActive: true,
        price: 1200,
        salePrice: null,
        stock: 5,
        attributeValues: [],
      },
      {
        id: 'variant-2',
        sku: 'TST-001-BLUE',
        managedStockQuantity: 3,
        reservedStock: 0,
        isActive: true,
        price: 1200,
        salePrice: null,
        stock: 3,
        attributeValues: [],
      },
    ],
  };

  beforeEach(async () => {
    module = await Test.createTestingModule({
      providers: [
        PosOrdersService,
        ...(() => { const __p = attachSqlFake({
            $transaction: jest.fn(),
            posSession: { findFirst: jest.fn() },
            product: { findMany: jest.fn(), findFirst: jest.fn(), count: jest.fn() },
            productVariant: { findMany: jest.fn(), findFirst: jest.fn() },
            combo: { findMany: jest.fn() },
            order: { findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn() },
            orderStatus: { findFirst: jest.fn() },
            orderCounter: { upsert: jest.fn() },
            orderItem: {
              create: jest.fn().mockResolvedValue({ id: 'item-1' }),
              update: jest.fn().mockResolvedValue({}),
            },
            orderStockCycle: {
              create: jest.fn().mockResolvedValue({ id: 'cycle-1' }),
            },
            orderItemComboComponent: {
              create: jest.fn().mockResolvedValue({ id: 'snap-1' }),
            },
            physicalReservation: {
              create: jest.fn().mockResolvedValue({ id: 'res-1' }),
            },
            physicalReservationAllocation: {
              create: jest.fn().mockResolvedValue({}),
            },
            comboComponentPhysicalReservation: {
              create: jest.fn().mockResolvedValue({ id: 'cres-1' }),
            },
            comboComponentPhysicalReservationAllocation: {
              create: jest.fn().mockResolvedValue({}),
            },
            payment: { create: jest.fn() },
            physicalInventory: {
              findMany: jest.fn().mockResolvedValue([]),
              // Transfer requests validate the exact variant's stock.
              findFirst: jest
                .fn()
                .mockResolvedValue({ id: 'pi-1', quantity: 100, reservedQuantity: 0 }),
            },
            stockTransfer: { create: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
            stockTransferItem: { create: jest.fn(), createMany: jest.fn() },
            systemSetting: { findFirst: jest.fn() },
            category: { findMany: jest.fn() },
            $queryRawUnsafe: jest.fn().mockResolvedValue([]),
          }); return [{ provide: PrismaService, useValue: __p }, { provide: DATABASE_SERVICE, useValue: __p }]; })(),
        {
          provide: StockService,
          useValue: {
            checkPhysicalAvailability: jest.fn(),
            getAvailableStock: jest.fn(),
            addPhysical: jest.fn().mockResolvedValue(undefined),
            reserve: jest.fn().mockResolvedValue(undefined),
            deduct: jest.fn().mockResolvedValue(undefined),
          },
        },
        {
          provide: StockRouterService,
          useValue: {
            isInventoryManagementEnabled: jest.fn(),
            resolve: jest.fn().mockReturnValue({ ms: 'skip', pi: 'skip' }),
          },
        },
        {
          provide: ConfigService,
          useValue: { get: jest.fn().mockReturnValue('http://localhost:3000') },
        },
        {
          provide: MediaResolverService,
          useValue: { resolve: jest.fn().mockResolvedValue({}) },
        },
        {
          provide: TrackingCaptureService,
          useValue: { capture: jest.fn().mockResolvedValue(undefined) },
        },
        {
          provide: TrackingSettingsService,
          useValue: {
            buildConfigSnapshot: jest.fn().mockResolvedValue({
              enabledProviders: ['meta'],
              normalizerVersion: 1,
              currency: 'BDT',
            }),
          },
        },
        {
          provide: CommissionsService,
          useValue: { processOrderCommissions: jest.fn().mockResolvedValue(0) },
        },
        {
          provide: CustomerAddressService,
          useValue: { syncFromOrder: jest.fn().mockResolvedValue(0) },
        },
        {
          provide: SalesChannelService,
          useValue: {
            resolve: jest.fn().mockResolvedValue({
              channel: null, channelEntity: null, sourceSlug: null,
              acquisitionType: null, warnings: [],
            }),
          },
        },
      ],
    }).compile();

    service = module.get<PosOrdersService>(PosOrdersService);
    prisma = module.get<PrismaService>(PrismaService);
    stock = module.get<StockService>(StockService);
    stockRouter = module.get<StockRouterService>(StockRouterService);

    (prisma.$transaction as jest.Mock).mockImplementation(
      async (cb: (tx: any) => Promise<any>) => cb(prisma),
    );
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  // ─── validateStock() ─────────────────────────────────────────

  describe('validateStock', () => {
    it('returns allAvailable=true when IM OFF and managed stock has enough', async () => {
      (stockRouter.isInventoryManagementEnabled as jest.Mock).mockResolvedValue(false);
      (stock.getAvailableStock as jest.Mock).mockResolvedValue({ stock: 10, reserved: 0, available: 10 });

      const result = await service.validateStock(
        { items: [{ productId: 'prod-1', quantity: 3 }] },
        'showroom-1',
      );

      expect(result.allAvailable).toBe(true);
      expect(result.items).toHaveLength(1);
      expect(result.items[0].available).toBe(true);
    });

    it('returns allAvailable=false when IM OFF and managed stock is insufficient', async () => {
      (stockRouter.isInventoryManagementEnabled as jest.Mock).mockResolvedValue(false);
      (stock.getAvailableStock as jest.Mock).mockResolvedValue({ stock: 2, reserved: 0, available: 2 });

      const result = await service.validateStock(
        { items: [{ productId: 'prod-1', quantity: 5 }] },
        'showroom-1',
      );

      expect(result.allAvailable).toBe(false);
      expect(result.items[0].available).toBe(false);
    });

    it('returns allAvailable=true when IM ON and physical stock has enough', async () => {
      (stockRouter.isInventoryManagementEnabled as jest.Mock).mockResolvedValue(true);
      (stock.checkPhysicalAvailability as jest.Mock).mockResolvedValue({
        currentStock: 15,
        reserved: 2,
        availableStock: 13,
      });

      const result = await service.validateStock(
        { items: [{ productId: 'prod-1', quantity: 5 }] },
        'showroom-1',
      );

      expect(result.allAvailable).toBe(true);
      expect(result.items[0].available).toBe(true);
    });

    it('includes alternatives when stock is insufficient in current showroom', async () => {
      (stockRouter.isInventoryManagementEnabled as jest.Mock).mockResolvedValue(true);
      (stock.checkPhysicalAvailability as jest.Mock).mockResolvedValue({
        currentStock: 1,
        reserved: 0,
        availableStock: 1,
      });
      (prisma.physicalInventory.findMany as jest.Mock).mockResolvedValue([
        {
          quantity: 12,
          reservedQuantity: 0,
          warehouse: { id: 'banani', name: 'Banani', type: 'showroom' },
        },
        {
          quantity: 5,
          reservedQuantity: 0,
          warehouse: { id: 'warehouse', name: 'Main WH', type: 'main' },
        },
      ]);

      const result = await service.validateStock(
        { items: [{ productId: 'prod-1', quantity: 3 }] },
        'showroom-1',
      );

      expect(result.allAvailable).toBe(false);
      expect(result.items[0].available).toBe(false);
      expect(result.items[0].alternatives).toHaveLength(2);
      expect(result.items[0].alternatives[0].warehouseName).toBe('Banani');
      expect(result.items[0].alternatives[0].available).toBe(12);
    });

    it('handles empty items array', async () => {
      const result = await service.validateStock({ items: [] }, 'showroom-1');
      expect(result.allAvailable).toBe(true);
      expect(result.items).toHaveLength(0);
    });
  });

  // ─── getProductAvailability() ─────────────────────────────────

  describe('getProductAvailability', () => {
    it('returns current showroom stock + network when IM ON', async () => {
      (stockRouter.isInventoryManagementEnabled as jest.Mock).mockResolvedValue(true);
      // WS4: the physical/network answer is for INVENTORY_CONTROLLED
      // products; the mode is read from the product row first.
      (prisma.product.findFirst as jest.Mock).mockResolvedValue({
        availabilityMode: 'INVENTORY_CONTROLLED',
      });
      (stock.checkPhysicalAvailability as jest.Mock).mockResolvedValue({
        currentStock: 5,
        reserved: 1,
        availableStock: 4,
      });
      (prisma.physicalInventory.findMany as jest.Mock).mockResolvedValue([
        {
          quantity: 10,
          reservedQuantity: 0,
          warehouse: { id: 'banani', name: 'Banani', type: 'showroom' },
        },
      ]);

      const result = await service.getProductAvailability('prod-1', 'showroom-1');

      expect(result.currentShowroom.available).toBe(4);
      expect(result.network).toHaveLength(1);
      expect(result.network[0].warehouseName).toBe('Banani');
    });

    it('returns global managed stock when IM OFF', async () => {
      (stockRouter.isInventoryManagementEnabled as jest.Mock).mockResolvedValue(false);
      (stock.getAvailableStock as jest.Mock).mockResolvedValue({ stock: 20, reserved: 3, available: 17 });

      const result = await service.getProductAvailability('prod-1', 'showroom-1');

      expect(result.currentShowroom.available).toBe(17);
    });
  });

  // ─── getSessionShowroom() ─────────────────────────────────────

  describe('getSessionShowroom', () => {
    it('returns showroomId for valid session', async () => {
      (prisma.posSession.findFirst as jest.Mock).mockResolvedValue({ showroomId: 'showroom-1' });

      const result = await service.getSessionShowroom('session-1');
      expect(result.showroomId).toBe('showroom-1');
    });

    it('throws for missing session', async () => {
      (prisma.posSession.findFirst as jest.Mock).mockResolvedValue(null);

      await expect(service.getSessionShowroom('invalid-session'))
        .rejects.toThrow(BadRequestException);
    });
  });

  // ─── findProducts() with showroomId ───────────────────────────

  describe('findProducts with showroomId', () => {
    it('adds _showroomStock and _showroomAvailable when showroomId provided (IM ON)', async () => {
      (stockRouter.isInventoryManagementEnabled as jest.Mock).mockResolvedValue(true);
      // WS4 mode rule: showroom PHYSICAL figures answer only for an
      // INVENTORY_CONTROLLED product (a MANAGED_STOCK product reports its
      // managed counters — see the IM OFF test below).
      (prisma.product.findMany as jest.Mock).mockResolvedValue([
        { ...mockProduct, availabilityMode: 'INVENTORY_CONTROLLED' },
      ]);
      (prisma.product.count as jest.Mock).mockResolvedValue(1);
      (prisma.physicalInventory.findMany as jest.Mock).mockResolvedValue([
        { productId: 'prod-1', variantId: null, quantity: 8, reservedQuantity: 1 },
      ]);

      const result = await service.findProducts({ showroomId: 'showroom-1' });

      expect(result.data[0]._showroomStock).toBe(8);
      expect(result.data[0]._showroomAvailable).toBe(7);
    });

    it('uses managedStockQuantity when IM OFF', async () => {
      (stockRouter.isInventoryManagementEnabled as jest.Mock).mockResolvedValue(false);
      (prisma.product.findMany as jest.Mock).mockResolvedValue([{ ...mockProduct }]);
      (prisma.product.count as jest.Mock).mockResolvedValue(1);

      const result = await service.findProducts({ showroomId: 'showroom-1' });

      expect(result.data[0]._showroomStock).toBe(10);
      expect(result.data[0]._showroomAvailable).toBe(10);
    });

    it('preserves existing behavior when showroomId not provided', async () => {
      (prisma.product.findMany as jest.Mock).mockResolvedValue([
        { ...mockProduct, availabilityMode: 'INVENTORY_CONTROLLED', manageStock: true },
      ]);
      (prisma as any).systemSetting.findFirst.mockResolvedValue({ value: 'true' });
      (prisma.product.count as jest.Mock).mockResolvedValue(1);

      const result = await service.findProducts({});

      expect(result.data[0]._showroomStock).toBeUndefined();
      expect(result.data[0]._showroomAvailable).toBeUndefined();
    });

    it('computes _showroomStock for variable product variants', async () => {
      (stockRouter.isInventoryManagementEnabled as jest.Mock).mockResolvedValue(true);
      (prisma.product.findMany as jest.Mock).mockResolvedValue([
        { ...mockVariantProduct, availabilityMode: 'INVENTORY_CONTROLLED' },
      ]);
      (prisma.product.count as jest.Mock).mockResolvedValue(1);
      // variant-level physical records
      (prisma.physicalInventory.findMany as jest.Mock).mockResolvedValue([
        { productId: 'prod-2', variantId: 'variant-1', quantity: 4, reservedQuantity: 1 },
        { productId: 'prod-2', variantId: 'variant-2', quantity: 2, reservedQuantity: 0 },
      ]);

      const result = await service.findProducts({ showroomId: 'showroom-1' });

      expect(result.data[0].variants[0]._showroomStock).toBe(4);
      expect(result.data[0].variants[0]._showroomAvailable).toBe(3);
      expect(result.data[0].variants[1]._showroomStock).toBe(2);
      expect(result.data[0].variants[1]._showroomAvailable).toBe(2);
    });

    it('reports inventoryManagement so POS knows which stock model is live', async () => {
      (prisma.product.findMany as jest.Mock).mockResolvedValue([{ ...mockProduct }]);
      (prisma.product.count as jest.Mock).mockResolvedValue(1);

      (stockRouter.isInventoryManagementEnabled as jest.Mock).mockResolvedValue(true);
      expect((await service.findProducts({ showroomId: 'showroom-1' })).inventoryManagement).toBe(true);

      (stockRouter.isInventoryManagementEnabled as jest.Mock).mockResolvedValue(false);
      expect((await service.findProducts({ showroomId: 'showroom-1' })).inventoryManagement).toBe(false);
    });

    it('fetches showroom and network stock exactly once per page (no N+1)', async () => {
      (stockRouter.isInventoryManagementEnabled as jest.Mock).mockResolvedValue(true);
      (prisma.product.findMany as jest.Mock).mockResolvedValue([
        { ...mockProduct },
        { ...mockProduct, id: 'prod-3', sku: 'TST-002' },
        { ...mockProduct, id: 'prod-4', sku: 'TST-003' },
      ]);
      (prisma.product.count as jest.Mock).mockResolvedValue(3);
      (prisma.physicalInventory.findMany as jest.Mock).mockResolvedValue([]);

      await service.findProducts({ showroomId: 'showroom-1' });

      expect(prisma.physicalInventory.findMany).toHaveBeenCalledTimes(2);
    });

    it('sums variant managed stock into _networkAvailable when IM OFF', async () => {
      (stockRouter.isInventoryManagementEnabled as jest.Mock).mockResolvedValue(false);
      (prisma.product.findMany as jest.Mock).mockResolvedValue([{ ...mockVariantProduct }]);
      (prisma.product.count as jest.Mock).mockResolvedValue(1);

      const result = await service.findProducts({ showroomId: 'showroom-1' });

      // The parent row is not the sum of its variants — network-wide stock
      // must come from the variants themselves, like the showroom figures.
      expect(result.data[0]._networkAvailable).toBe(8);
      expect(result.data[0]._showroomAvailable).toBe(8);
      expect(result.data[0].variants[1]._networkAvailable).toBe(3);
    });
  });

  // ─── initiateTransfer() ───────────────────────────────────────

  describe('initiateTransfer', () => {
    beforeEach(() => {
      (stock.checkPhysicalAvailability as jest.Mock).mockResolvedValue({
        availableStock: 10,
        currentStock: 10,
        reserved: 0,
        available: true,
      });
      (prisma.product.findFirst as jest.Mock).mockResolvedValue({ name: 'Test Product' });
      (prisma.stockTransfer.create as jest.Mock).mockResolvedValue({ id: 'trf-1' });
      (prisma.physicalInventory.findFirst as jest.Mock).mockResolvedValue({
        quantity: 100,
        reservedQuantity: 0,
      });
    });

    // A transfer is SKU-precise: each variant is its own SKU with its own
    // inventory rows. Validating the quantity against the PRODUCT total would
    // let a request move stock that belongs to a sibling variant.
    it('rejects a quantity the exact variant cannot cover, even if the product total can', async () => {
      (prisma.product.findFirst as jest.Mock).mockResolvedValue({
        name: 'Thobe',
        type: 'variable',
      });
      // The variant itself only has 3 available…
      (prisma.physicalInventory.findFirst as jest.Mock).mockResolvedValue({
        quantity: 3,
        reservedQuantity: 0,
      });

      await expect(
        service.initiateTransfer(
          {
            // …but 23 is what the whole product has across every variant.
            items: [
              {
                productId: 'prod-1',
                variantId: 'var-size-40',
                sourceWarehouseId: 'godown-1',
                quantity: 23,
              },
            ],
          },
          'cashier-1',
          'showroom-1',
        ),
      ).rejects.toThrow(/Insufficient stock for this variant/i);
    });

    it('allows a quantity the exact variant can cover', async () => {
      (prisma.product.findFirst as jest.Mock).mockResolvedValue({
        name: 'Thobe',
        type: 'variable',
      });
      (prisma.physicalInventory.findFirst as jest.Mock).mockResolvedValue({
        quantity: 9,
        reservedQuantity: 0,
      });

      await service.initiateTransfer(
        {
          items: [
            {
              productId: 'prod-1',
              variantId: 'var-size-40',
              sourceWarehouseId: 'godown-1',
              quantity: 4,
            },
          ],
        },
        'cashier-1',
        'showroom-1',
      );

      expect(prisma.physicalInventory.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ variantId: 'var-size-40' }),
        }),
      );
      expect(prisma.stockTransfer.create).toHaveBeenCalled();
    });

    it('creates stock transfer with REQUESTED status and correct destWarehouseId', async () => {
      const result = await service.initiateTransfer(
        {
          items: [{ productId: 'prod-1', sourceWarehouseId: 'banani', quantity: 5 }],
          orderId: 'order-1',
        },
        'cashier-1',
        'showroom-1',
      );

      expect(prisma.stockTransfer.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            sourceWarehouseId: 'banani',
            destWarehouseId: 'showroom-1',
            status: 'REQUESTED',
            orderId: 'order-1',
            requestedBy: 'cashier-1',
          }),
        }),
      );
      expect(result.transfers).toHaveLength(1);
      expect(result.count).toBe(1);
    });

    it('persists the requested product and quantity as transfer items', async () => {
      await service.initiateTransfer(
        {
          items: [
            { productId: 'prod-1', sourceWarehouseId: 'banani', quantity: 5 },
            { productId: 'prod-2', variantId: 'variant-1', sourceWarehouseId: 'banani', quantity: 2 },
          ],
        },
        'cashier-1',
        'showroom-1',
      );

      expect(prisma.stockTransfer.create).toHaveBeenCalledTimes(1);
      const itemRows = (prisma as any).stockTransferItem.create.mock.calls.map((c: any[]) => c[0].data);
      expect(itemRows).toEqual([
        expect.objectContaining({ productId: 'prod-1', variantId: null, quantity: 5 }),
        expect.objectContaining({ productId: 'prod-2', variantId: 'variant-1', quantity: 2 }),
      ]);
    });

    it('creates one header per source warehouse', async () => {
      (prisma.stockTransfer.create as jest.Mock)
        .mockResolvedValueOnce({ id: 'trf-a' })
        .mockResolvedValueOnce({ id: 'trf-b' });

      const result = await service.initiateTransfer(
        {
          items: [
            { productId: 'prod-1', sourceWarehouseId: 'banani', quantity: 5 },
            { productId: 'prod-1', sourceWarehouseId: 'uttara', quantity: 3 },
          ],
        },
        'cashier-1',
        'showroom-1',
      );

      expect(prisma.stockTransfer.create).toHaveBeenCalledTimes(2);
      const sources = (prisma.stockTransfer.create as jest.Mock).mock.calls.map(
        (c: any[]) => c[0].data.sourceWarehouseId,
      );
      expect(sources.sort()).toEqual(['banani', 'uttara']);
      expect(result.count).toBe(2);
      expect(result.transfers.map((t) => t.id).sort()).toEqual(['trf-a', 'trf-b']);
    });

    it('reuses an identical pending request instead of duplicating it', async () => {
      (prisma.stockTransfer.findMany as jest.Mock).mockResolvedValue([
        {
          id: 'pending-1',
          status: 'REQUESTED',
          sourceWarehouseId: 'banani',
          destWarehouseId: 'showroom-1',
          items: [{ productId: 'prod-1', variantId: null, quantity: 5 }],
        },
      ]);

      const result = await service.initiateTransfer(
        { items: [{ productId: 'prod-1', sourceWarehouseId: 'banani', quantity: 5 }] },
        'cashier-1',
        'showroom-1',
      );

      expect(prisma.stockTransfer.create).not.toHaveBeenCalled();
      expect(result.count).toBe(1);
      expect(result.transfers[0]).toMatchObject({
        id: 'pending-1',
        status: 'REQUESTED',
        sourceWarehouseId: 'banani',
        quantity: 5,
      });
    });

    it('creates a new header only for items without a matching pending request', async () => {
      (prisma.stockTransfer.findMany as jest.Mock).mockResolvedValue([
        {
          id: 'pending-1',
          status: 'REQUESTED',
          sourceWarehouseId: 'banani',
          destWarehouseId: 'showroom-1',
          items: [{ productId: 'prod-1', variantId: null, quantity: 5 }],
        },
      ]);
      (prisma.stockTransfer.create as jest.Mock).mockResolvedValue({ id: 'trf-new' });

      const result = await service.initiateTransfer(
        {
          items: [
            { productId: 'prod-1', sourceWarehouseId: 'banani', quantity: 5 },
            { productId: 'prod-2', sourceWarehouseId: 'banani', quantity: 3 },
          ],
        },
        'cashier-1',
        'showroom-1',
      );

      expect(prisma.stockTransfer.create).toHaveBeenCalledTimes(1);
      const itemRows = (prisma as any).stockTransferItem.create.mock.calls.map((c: any[]) => c[0].data);
      expect(itemRows).toEqual([
        expect.objectContaining({ productId: 'prod-2', variantId: null, quantity: 3 }),
      ]);
      expect(result.count).toBe(2);
      expect(result.transfers.map((t) => t.id).sort()).toEqual(['pending-1', 'trf-new']);
    });

    it('rejects a source that cannot cover the quantity, without creating anything', async () => {
      (prisma.physicalInventory.findFirst as jest.Mock).mockResolvedValue({
        id: 'pi-1', quantity: 2, reservedQuantity: 0,
      });

      await expect(
        service.initiateTransfer(
          { items: [{ productId: 'prod-1', sourceWarehouseId: 'banani', quantity: 5 }] },
          'cashier-1',
          'showroom-1',
        ),
      ).rejects.toThrow(BadRequestException);

      expect(prisma.stockTransfer.create).not.toHaveBeenCalled();
    });

    it('does not create the first header when a LATER source fails validation', async () => {
      (prisma.physicalInventory.findFirst as jest.Mock)
        .mockResolvedValueOnce({ id: 'pi-1', quantity: 10, reservedQuantity: 0 })
        .mockResolvedValueOnce({ id: 'pi-2', quantity: 0, reservedQuantity: 0 });

      await expect(
        service.initiateTransfer(
          {
            items: [
              { productId: 'prod-1', sourceWarehouseId: 'banani', quantity: 5 },
              { productId: 'prod-1', sourceWarehouseId: 'uttara', quantity: 5 },
            ],
          },
          'cashier-1',
          'showroom-1',
        ),
      ).rejects.toThrow(BadRequestException);

      expect(prisma.stockTransfer.create).not.toHaveBeenCalled();
    });

    it('refuses the current showroom as a source', async () => {
      await expect(
        service.initiateTransfer(
          { items: [{ productId: 'prod-1', sourceWarehouseId: 'showroom-1', quantity: 1 }] },
          'cashier-1',
          'showroom-1',
        ),
      ).rejects.toThrow('Source location must differ from the current showroom');

      expect(prisma.stockTransfer.create).not.toHaveBeenCalled();
    });

    it('refuses an empty item list', async () => {
      await expect(
        service.initiateTransfer({ items: [] }, 'cashier-1', 'showroom-1'),
      ).rejects.toThrow('Transfer request requires at least one item');
    });

    it('refuses a variable product request that does not name a variant', async () => {
      (prisma.product.findFirst as jest.Mock).mockResolvedValue({
        type: 'variable',
        name: 'Test Variable Products',
      });

      await expect(
        service.initiateTransfer(
          { items: [{ productId: 'prod-1', sourceWarehouseId: 'banani', quantity: 5 }] },
          'cashier-1',
          'showroom-1',
        ),
      ).rejects.toThrow('is a variable product — choose the variant to transfer');

      expect(prisma.stockTransfer.create).not.toHaveBeenCalled();
      expect(stock.checkPhysicalAvailability).not.toHaveBeenCalled();
    });

    it('accepts a variable product once the variant is named', async () => {
      (prisma.product.findFirst as jest.Mock).mockResolvedValue({
        type: 'variable',
        name: 'Test Variable Products',
      });

      const result = await service.initiateTransfer(
        {
          items: [
            {
              productId: 'prod-1',
              variantId: 'variant-1',
              sourceWarehouseId: 'banani',
              quantity: 5,
            },
          ],
        },
        'cashier-1',
        'showroom-1',
      );

      expect(result.count).toBe(1);
      const itemRows = (prisma as any).stockTransferItem.create.mock.calls.map((c: any[]) => c[0].data);
      expect(itemRows).toEqual([
        expect.objectContaining({ productId: 'prod-1', variantId: 'variant-1', quantity: 5 }),
      ]);
    });
  });

  // ─── create() with sourceWarehouseId (cross-warehouse) ────────

  describe('create with cross-warehouse items', () => {
    function setupMocks() {
      (prisma.posSession.findFirst as jest.Mock).mockResolvedValue(mockSession);
      (prisma.product.findMany as jest.Mock).mockResolvedValue([
        { ...mockProduct, availabilityMode: 'INVENTORY_CONTROLLED', manageStock: true },
      ]);
      (prisma as any).systemSetting.findFirst.mockResolvedValue({ value: 'true' });
      (prisma.physicalInventory.findMany as jest.Mock).mockResolvedValue([
        { id: 'pi-1', productId: 'prod-1', variantId: null, warehouseId: 'banani', quantity: 100, reservedQuantity: 0 },
        { id: 'pi-1', productId: 'prod-1', variantId: null, warehouseId: 'showroom-1', quantity: 100, reservedQuantity: 0 },
      ]);
      (prisma.product.findFirst as jest.Mock).mockResolvedValue({
        id: 'prod-1',
        availabilityMode: 'INVENTORY_CONTROLLED',
        manageStock: true,
      });
      (stockRouter.resolve as jest.Mock).mockReturnValue({ ms: 'skip', pi: 'fulfill' });
      (prisma.productVariant.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.combo.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.orderCounter.upsert as jest.Mock).mockResolvedValue({ date: '250715', seq: 1 });
      (prisma.orderStatus.findFirst as jest.Mock).mockResolvedValue({ id: 'status-1', name: 'Delivered' });
      (prisma.order.create as jest.Mock).mockResolvedValue({
        id: 'order-1', displayId: 'POS-250715-0001', total: 1000,
        subtotal: 1000, discount: 0, paymentStatus: 'PAID',
        items: [], payments: [], customer: null,
      });
      (prisma.order.findFirst as jest.Mock).mockResolvedValue({
        id: 'order-1', displayId: 'POS-250715-0001', total: 1000,
        items: [], payments: [], customer: null,
      });
    }

    it('deducts cross-warehouse items from their SOURCE warehouse (WS4: never silently skipped)', async () => {
      (stockRouter.isInventoryManagementEnabled as jest.Mock).mockResolvedValue(true);
      setupMocks();

      await service.create(
        {
          items: [{
            productId: 'prod-1',
            quantity: 2,
            price: 1000,
            sourceWarehouseId: 'banani',
          }],
        },
        'session-1',
        'cashier-1',
      );

      // The old behaviour silently skipped deduction for cross-warehouse
      // lines (inventory leaked). WS4: the line deducts from its OWN
      // source warehouse, or the sale fails loud.
      expect(prisma.physicalReservation.create).toHaveBeenCalledTimes(1);
      expect(prisma.physicalReservation.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            productId: 'prod-1',
            warehouseId: 'banani',
            quantity: 2,
            status: 'CONSUMED',
          }),
        }),
      );
    });

    it('deducts stock normally for current-showroom items (source == current)', async () => {
      (stockRouter.isInventoryManagementEnabled as jest.Mock).mockResolvedValue(true);
      setupMocks();

      await service.create(
        {
          items: [{
            productId: 'prod-1',
            quantity: 2,
            price: 1000,
            sourceWarehouseId: 'showroom-1',
          }],
        },
        'session-1',
        'cashier-1',
      );

      expect(prisma.physicalReservation.create).toHaveBeenCalled();
      // Audit #7 bookkeeping: the deduction is recorded as a CONSUMED
      // physical reservation on an ACTIVE cycle so a later cancel/return
      // can restore it (previously POS deductions restored nothing).
      expect(prisma.physicalReservation.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            orderId: expect.any(String),
            orderItemId: expect.any(String),
            cycleId: expect.any(String),
            quantity: 2,
            status: 'CONSUMED',
          }),
        }),
      );
      expect(prisma.physicalReservationAllocation.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            reservationId: expect.any(String),
            physicalInventoryId: 'pi-1',
            quantity: 2,
          }),
        }),
      );
    });

    it('deducts stock normally when sourceWarehouseId is null (default)', async () => {
      (stockRouter.isInventoryManagementEnabled as jest.Mock).mockResolvedValue(true);
      setupMocks();

      await service.create(
        {
          items: [{ productId: 'prod-1', quantity: 1, price: 1000 }],
        },
        'session-1',
        'cashier-1',
      );

      expect(prisma.physicalReservation.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ warehouseId: 'showroom-1' }),
        }),
      );
    });
  });
});