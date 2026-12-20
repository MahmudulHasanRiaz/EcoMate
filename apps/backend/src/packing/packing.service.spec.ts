import { attachSqlFake, installTenantContext } from '../testing/sql-fake';
import { DATABASE_SERVICE } from '../database/database.module';
installTenantContext();
import { Test, TestingModule } from '@nestjs/testing';
import {
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { PackingService, PACKING_QUEUE_PAGE_SIZE } from './packing.service';
import { PrismaService } from '../prisma/prisma.service';
import { OrdersService } from '../orders/orders.service';

describe('PackingService', () => {
  let service: PackingService;
  let prisma: PrismaService;
  let ordersService: OrdersService;

  // Stand-in for the interactive transaction client handed to
  // `$transaction(cb)`. Methods are (re)wired to the top-level prisma mocks in
  // beforeEach so assertions can target either.
  const mockTx = {
    $queryRaw: jest.fn(),
    order: {
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    packingLock: {
      deleteMany: jest.fn(),
    },
    packingEvent: {
      create: jest.fn(),
    },
  };

  const mockPrisma = {
    $transaction: jest.fn(),
    orderStatus: { findFirst: jest.fn() },
    order: {
      findMany: jest.fn(),
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      count: jest.fn(),
      aggregate: jest.fn(),
    },
    packingLock: {
      findFirst: jest.fn(),
      upsert: jest.fn(),
      delete: jest.fn(),
      deleteMany: jest.fn(),
      findMany: jest.fn(),
    },
    packingEvent: {
      findMany: jest.fn(),
      count: jest.fn(),
      create: jest.fn(),
    },
    systemSetting: { findFirst: jest.fn(), upsert: jest.fn() },
    userProfile: { findFirst: jest.fn() },
  };

  beforeEach(async () => {
    // Supports both the array form and the interactive-callback form.
    mockPrisma.$transaction.mockImplementation(async (arg) => {
      if (typeof arg === 'function') return arg(mockTx);
      return Promise.all(arg);
    });
    // The interactive transaction client used by markDone / markHold.
    mockTx.order.update = mockPrisma.order.update;
    mockTx.order.updateMany = mockPrisma.order.updateMany;
    mockTx.packingLock.deleteMany = mockPrisma.packingLock.deleteMany;
    mockTx.packingEvent.create = mockPrisma.packingEvent.create;
    mockTx.$queryRaw.mockResolvedValue([{ id: 'order-1', statusId: 'status-confirmed' }]);
    // No scan events by default: markDone/markHold proceed exactly as
    // before (the admin legacy flow never calls /scan).
    mockPrisma.packingEvent.findMany.mockResolvedValue([]);
    mockPrisma.packingEvent.create.mockResolvedValue({ id: 'event-1' });

    const statusMap: Record<string, { id: string; name: string }> = {
      Confirmed: { id: 'status-confirmed', name: 'Confirmed' },
      'Packing Hold': { id: 'status-hold', name: 'Packing Hold' },
      Packed: { id: 'status-packed', name: 'Packed' },
    };
    mockPrisma.orderStatus.findFirst.mockImplementation(async (args) => {
      const name = args.where.name;
      return statusMap[name] || null;
    });

    // Default for the queue's `total` count. Tests that care about truncation
    // override it; everything else just needs it to resolve to a number.
    mockPrisma.order.count.mockResolvedValue(0);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PackingService,
        ...(() => { const __p = attachSqlFake(mockPrisma); return [{ provide: PrismaService, useValue: __p }, { provide: DATABASE_SERVICE, useValue: __p }]; })(),
        {
          provide: OrdersService,
          useValue: { updateStatus: jest.fn().mockResolvedValue(undefined) },
        },
      ],
    }).compile();

    service = module.get<PackingService>(PackingService);
    prisma = module.get<PrismaService>(PrismaService);
    ordersService = module.get<OrdersService>(OrdersService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('getQueue', () => {
    const confirmedStatus = { id: 'status-confirmed', name: 'Confirmed' };

    it('should return empty array when no confirmed orders', async () => {
      (prisma.order.findMany as jest.Mock).mockResolvedValue([]);

      const result = await service.getQueue();

      expect(result).toEqual({ orders: [], photoCatalog: {}, total: 0 });
      expect(prisma.order.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            statusId: { in: ['status-confirmed', 'status-hold'] },
          }),
          // Bounded page: the whole backlog used to ship on every 15s poll.
          take: PACKING_QUEUE_PAGE_SIZE,
          orderBy: { createdAt: 'asc' },
        }),
      );
    });

    it('should prune expired locks so abandoned orders are not locked forever', async () => {
      (prisma.packingLock.deleteMany as jest.Mock).mockResolvedValue({ count: 2 });
      (prisma.order.findMany as jest.Mock).mockResolvedValue([]);

      await service.getQueue();

      expect(prisma.packingLock.deleteMany).toHaveBeenCalledWith({
        where: { expiresAt: { not: null, lt: expect.any(Date) } },
      });
    });

    it('should still serve the queue when pruning fails', async () => {
      (prisma.packingLock.deleteMany as jest.Mock).mockRejectedValue(
        new Error('lock table unavailable'),
      );
      (prisma.order.findMany as jest.Mock).mockResolvedValue([]);

      await expect(service.getQueue()).resolves.toEqual({
        orders: [],
        photoCatalog: {},
        total: 0,
      });
    });

    it('should return the total match count so the client can detect truncation', async () => {
      (prisma.order.findMany as jest.Mock).mockResolvedValue([]);
      // The page is capped, but more orders than the cap match the filter.
      (prisma.order.count as jest.Mock).mockResolvedValue(250);

      const result = await service.getQueue();

      // Without this the packer cannot tell "queue empty" from "more orders
      // exist beyond the loaded page", and orders past the cap are stranded.
      expect(result.total).toBe(250);
      expect(result.orders).toHaveLength(0);
      expect(prisma.order.count).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            statusId: { in: ['status-confirmed', 'status-hold'] },
          }),
        }),
      );
    });

    it('should count with the same search filter as the page', async () => {
      (prisma.order.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.order.count as jest.Mock).mockResolvedValue(1);

      await service.getQueue('ORD-123');

      const searchWhere = {
        OR: [
          { displayId: { contains: 'ORD-123', mode: 'insensitive' } },
          { guestName: { contains: 'ORD-123', mode: 'insensitive' } },
          { guestPhone: { contains: 'ORD-123', mode: 'insensitive' } },
        ],
      };
      expect(prisma.order.count).toHaveBeenCalledWith({
        where: expect.objectContaining(searchWhere),
      });
      expect(prisma.order.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining(searchWhere) }),
      );
    });

    it('should return the shared catalog once at the top level, not per order', async () => {
      const orderWithProduct = (id: string, productId: string, name: string) => ({
        id,
        displayId: `ORD-${id}`,
        customer: null,
        guestName: null,
        guestPhone: null,
        createdAt: new Date('2025-01-15T00:00:00.000Z'),
        packingLock: null,
        status: { id: 'status-confirmed', name: 'Confirmed', color: 'blue' },
        items: [
          {
            id: `item-${id}`,
            productId,
            variantId: null,
            quantity: 1,
            product: {
              id: productId,
              name,
              images: [`/${productId}.jpg`],
              variants: [],
            },
            variant: null,
          },
        ],
      });
      (prisma.packingLock.deleteMany as jest.Mock).mockResolvedValue({ count: 0 });
      (prisma.order.findMany as jest.Mock).mockResolvedValue([
        orderWithProduct('1', 'p1', 'Alpha'),
        orderWithProduct('2', 'p2', 'Beta'),
      ]);

      const result = await service.getQueue();

      expect(Object.keys(result.photoCatalog)).toEqual(['p1', 'p2']);
      expect((result.orders[0] as Record<string, unknown>).photoCatalog).toBeUndefined();
      expect((result.orders[1] as Record<string, unknown>).photoCatalog).toBeUndefined();
    });

    it('should throw NotFoundException when Confirmed status not found', async () => {
      (prisma.orderStatus.findFirst as jest.Mock).mockResolvedValue(null);

      await expect(service.getQueue()).rejects.toThrow(NotFoundException);
      expect(prisma.order.findMany).not.toHaveBeenCalled();
    });

    it('should filter by search in displayId, guestName, guestPhone', async () => {
      (prisma.order.findMany as jest.Mock).mockResolvedValue([]);

      await service.getQueue('ORD-123');

      expect(prisma.order.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            statusId: { in: ['status-confirmed', 'status-hold'] },
            OR: [
              { displayId: { contains: 'ORD-123', mode: 'insensitive' } },
              { guestName: { contains: 'ORD-123', mode: 'insensitive' } },
              { guestPhone: { contains: 'ORD-123', mode: 'insensitive' } },
            ],
          }),
        }),
      );
    });

    it('should map orders to queue items with customer info', async () => {
      const mockOrder = {
        id: 'order-1',
        displayId: 'ORD-001',
        customerId: 'cust-1',
        customerFirstName: 'John',
        customerLastName: 'Doe',
        customerPhone: '555-0100',
        guestName: null,
        guestPhone: null,
        createdAt: new Date('2025-01-15'),
        customer: { id: 'cust-1', name: 'STALE PROFILE', phone: 'STALE' },
        items: [
          {
            id: 'item-1',
            productId: 'prod-1',
            variantId: 'var-1',
            quantity: 2,
            variant: {
              id: 'var-1',
              productId: 'prod-1',
              sku: 'SKU-001',
              product: { id: 'prod-1', name: 'Product A', images: ['/img.jpg'] },
              attributeValues: [
                { variantId: 'var-1', attributeValue: { value: 'Red' } },
                { variantId: 'var-1', attributeValue: { value: 'M' } },
              ],
            },
          },
        ],
        packingLock: null,
        status: { id: 'status-confirmed', name: 'Confirmed', color: 'blue' },
      };
      (prisma.order.findMany as jest.Mock).mockResolvedValue([mockOrder]);

      const result = await service.getQueue();

      expect(result.orders).toHaveLength(1);
      expect(result.orders[0]).toEqual({
        id: 'order-1',
        displayId: 'ORD-001',
        customer: { id: 'cust-1', name: 'John Doe', phone: '555-0100' },
        items: [
          {
            id: 'item-1',
            productId: 'prod-1',
            variantId: 'var-1',
            productName: 'Product A',
            isManual: false,
            manualName: null,
            variantName: 'Red / M',
            sku: 'SKU-001',
            quantity: 2,
            image: '/img.jpg',
            fallbackImage: '/img.jpg',
          },
        ],
        totalItems: 2,
        packingLock: null,
        statusName: 'Confirmed',
        statusColor: 'blue',
        createdAt: mockOrder.createdAt,
      });
      // The catalog is shared across the page and returned once at the top
      // level, not attached to every order.
      expect((result.orders[0] as Record<string, unknown>).photoCatalog).toBeUndefined();
    });

    it('should resolve name and image for a simple product item (no variant) via the item product relation', async () => {
      const mockOrder = {
        id: 'order-3',
        displayId: 'ORD-003',
        guestName: null,
        guestPhone: null,
        createdAt: new Date('2025-01-15'),
        customer: null,
        items: [
          {
            id: 'item-3',
            productId: 'prod-1',
            variantId: null,
            quantity: 1,
            variant: null,
            product: {
              id: 'prod-1',
              name: 'Simple Product',
              images: ['/simple-1.jpg', '/simple-2.jpg'],
              variants: [],
            },
          },
        ],
        packingLock: null,
        status: { id: 'status-confirmed', name: 'Confirmed', color: 'blue' },
      };
      (prisma.order.findMany as jest.Mock).mockResolvedValue([mockOrder]);

      const result = await service.getQueue();

      expect(result.orders[0].items[0]).toEqual({
        id: 'item-3',
        productId: 'prod-1',
        variantId: null,
        productName: 'Simple Product',
        isManual: false,
        manualName: null,
        variantName: '',
        sku: '',
        quantity: 1,
        image: '/simple-1.jpg',
        fallbackImage: '/simple-1.jpg',
      });
      expect(result.photoCatalog['prod-1']).toEqual({
        images: ['/simple-1.jpg', '/simple-2.jpg'],
        variants: [],
      });
    });

    it('should show the manual name for a manual order line (WS-C — never "Unknown")', async () => {
      const mockOrder = {
        id: 'order-4',
        displayId: 'ORD-004',
        guestName: null,
        guestPhone: null,
        createdAt: new Date('2025-01-15'),
        customer: null,
        items: [
          {
            id: 'item-4',
            productId: null,
            variantId: null,
            quantity: 2,
            variant: null,
            product: null,
            isManual: true,
            manualName: 'Gift wrapping',
          },
        ],
        packingLock: null,
        status: { id: 'status-confirmed', name: 'Confirmed', color: 'blue' },
      };
      (prisma.order.findMany as jest.Mock).mockResolvedValue([mockOrder]);

      const result = await service.getQueue();

      expect(result.orders[0].items[0].productName).toBe('Gift wrapping');
      expect(result.orders[0].items[0].isManual).toBe(true);
      expect(result.orders[0].items[0].manualName).toBe('Gift wrapping');
    });

    it('should use guest name when no customer', async () => {
      const mockOrder = {
        id: 'order-2',
        displayId: 'ORD-002',
        guestName: 'Jane Guest',
        guestPhone: '555-0200',
        createdAt: new Date('2025-01-15'),
        customer: null,
        items: [],
        packingLock: null,
        status: { id: 'status-confirmed', name: 'Confirmed', color: 'blue' },
      };
      (prisma.order.findMany as jest.Mock).mockResolvedValue([mockOrder]);

      const result = await service.getQueue();

      expect(result.orders[0].customer).toEqual({
        name: 'Jane Guest',
        phone: '555-0200',
      });
    });

    it('maps queue customer from snapshot fields, ignoring the stale profile (D-A)', async () => {
      const mockOrder = {
        id: 'order-snap-1',
        displayId: 'ORD-SNAP-1',
        customerId: 'cust-1',
        customerFirstName: 'MR',
        customerLastName: 'Joy',
        customerPhone: '01712345678',
        guestName: null,
        guestPhone: null,
        createdAt: new Date('2025-01-15'),
        customer: { id: 'cust-1', name: 'STALE PROFILE', phone: 'STALE' },
        items: [],
        packingLock: null,
        status: { id: 'status-confirmed', name: 'Confirmed', color: 'blue' },
      };
      (prisma.order.findMany as jest.Mock).mockResolvedValue([mockOrder]);

      const result = await service.getQueue();

      expect(result.orders[0].customer).toEqual({
        id: 'cust-1',
        name: 'MR Joy',
        phone: '01712345678',
      });
    });

    it('should set customer to null when no customer and no guest', async () => {
      const mockOrder = {
        id: 'order-3',
        displayId: 'ORD-003',
        guestName: null,
        guestPhone: null,
        createdAt: new Date('2025-01-15'),
        customer: null,
        items: [],
        packingLock: null,
        status: { id: 'status-confirmed', name: 'Confirmed', color: 'blue' },
      };
      (prisma.order.findMany as jest.Mock).mockResolvedValue([mockOrder]);

      const result = await service.getQueue();

      expect(result.orders[0].customer).toBeNull();
    });

    it('should return null image when product has no images', async () => {
      const mockOrder = {
        id: 'order-4',
        displayId: 'ORD-004',
        guestName: null,
        guestPhone: null,
        createdAt: new Date('2025-01-15'),
        customer: { id: 'cust-1', name: 'John Doe', phone: '555-0100' },
        items: [
          {
            id: 'item-2',
            quantity: 1,
            variant: {
              sku: 'SKU-002',
              product: { name: 'Product B', images: null },
            },
          },
        ],
        packingLock: null,
        status: { id: 'status-confirmed', name: 'Confirmed', color: 'blue' },
      };
      (prisma.order.findMany as jest.Mock).mockResolvedValue([mockOrder]);

      const result = await service.getQueue();

      expect(result.orders[0].items[0].image).toBeNull();
    });

    it('should fall back to parent product image when variant has no image (size-only variation)', async () => {
      const mockOrder = {
        id: 'order-4b',
        displayId: 'ORD-004B',
        guestName: null,
        guestPhone: null,
        createdAt: new Date('2025-01-15'),
        customer: { id: 'cust-1', name: 'John Doe', phone: '555-0100' },
        items: [
          {
            id: 'item-2b',
            productId: 'prod-2b',
            variantId: 'var-2b',
            quantity: 1,
            variant: {
              id: 'var-2b',
              productId: 'prod-2b',
              sku: 'SKU-002B',
              image: null,
              product: { id: 'prod-2b', name: 'Product B', images: ['/parent.jpg'] },
              attributeValues: [
                { variantId: 'var-2b', attributeValue: { value: 'L' } },
              ],
            },
          },
        ],
        packingLock: null,
        status: { id: 'status-confirmed', name: 'Confirmed', color: 'blue' },
      };
      (prisma.order.findMany as jest.Mock).mockResolvedValue([mockOrder]);

      const result = await service.getQueue();

      expect(result.orders[0].items[0]).toMatchObject({
        image: '/parent.jpg',
        fallbackImage: '/parent.jpg',
      });
    });

    it('should resolve object-form product images and variant images array', async () => {
      const mockOrder = {
        id: 'order-4c',
        displayId: 'ORD-004C',
        guestName: null,
        guestPhone: null,
        createdAt: new Date('2025-01-15'),
        customer: { id: 'cust-1', name: 'John Doe', phone: '555-0100' },
        items: [
          {
            id: 'item-2c',
            productId: 'prod-2c',
            variantId: 'var-2c',
            quantity: 1,
            variant: {
              id: 'var-2c',
              productId: 'prod-2c',
              sku: 'SKU-002C',
              image: null,
              images: [],
              product: {
                id: 'prod-2c',
                name: 'Product C',
                images: [{ url: '/object-form.jpg' }, '/ignored-second.jpg'],
              },
            },
          },
        ],
        packingLock: null,
        status: { id: 'status-confirmed', name: 'Confirmed', color: 'blue' },
      };
      (prisma.order.findMany as jest.Mock).mockResolvedValue([mockOrder]);

      const result = await service.getQueue();

      expect(result.orders[0].items[0].image).toBe('/object-form.jpg');
    });

    it('should include packing lock info when present', async () => {
      const mockOrder = {
        id: 'order-5',
        displayId: 'ORD-005',
        guestName: null,
        guestPhone: null,
        createdAt: new Date('2025-01-15'),
        customer: { id: 'cust-1', name: 'John Doe', phone: '555-0100' },
        items: [],
        packingLock: {
          packerId: 'packer-1',
          packer: { id: 'packer-1', firstName: 'Alice', lastName: 'Smith' },
          startedAt: new Date('2025-01-15T10:00:00Z'),
          expiresAt: new Date('2025-01-15T10:30:00Z'),
        },
        status: { id: 'status-confirmed', name: 'Confirmed', color: 'blue' },
      };
      (prisma.order.findMany as jest.Mock).mockResolvedValue([mockOrder]);

      const result = await service.getQueue();

      expect(result.orders[0].packingLock).toEqual({
        packerId: 'packer-1',
        packerName: 'Alice Smith',
        startedAt: mockOrder.packingLock.startedAt,
        expiresAt: mockOrder.packingLock.expiresAt,
      });
    });
  });

  describe('openOrder', () => {
    const confirmedStatus = { name: 'Confirmed' };
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000);

    it('should upsert lock for confirmed order', async () => {
      const mockOrder = {
        id: 'order-1',
        status: confirmedStatus,
        packingLock: null,
      };
      const mockLock = {
        id: 'lock-1',
        orderId: 'order-1',
        packerId: 'packer-1',
        expiresAt,
      };
      (prisma.order.findFirst as jest.Mock).mockResolvedValue(mockOrder);
      (prisma.packingLock.upsert as jest.Mock).mockResolvedValue(mockLock);

      const result = await service.openOrder('order-1', 'packer-1');

      expect(result).toEqual({
        ...mockLock,
        id: expect.any(String),
        expiresAt: expect.any(Date),
        startedAt: expect.any(Date),
        tenantId: expect.any(String),
      });
      expect(prisma.packingLock.upsert).toHaveBeenCalledWith({
        where: { orderId: 'order-1' },
        update: expect.objectContaining({
          packerId: 'packer-1',
          startedAt: expect.any(Date),
          expiresAt: expect.any(Date),
        }),
        create: expect.objectContaining({
          id: expect.any(String),
          orderId: 'order-1',
          packerId: 'packer-1',
          startedAt: expect.any(Date),
          expiresAt: expect.any(Date),
        }),
      });
    });

    it('should still return the lock when the OPENED event write fails', async () => {
      const mockOrder = {
        id: 'order-1',
        status: confirmedStatus,
        packingLock: null,
      };
      const mockLock = {
        id: 'lock-1',
        orderId: 'order-1',
        packerId: 'packer-1',
        expiresAt,
      };
      (prisma.order.findFirst as jest.Mock).mockResolvedValue(mockOrder);
      (prisma.packingLock.upsert as jest.Mock).mockResolvedValue(mockLock);
      (prisma.packingEvent.create as jest.Mock).mockRejectedValue(
        new Error('event table unavailable'),
      );

      const result = await service.openOrder('order-1', 'packer-1');

      // Best-effort audit: the lock is the operation, the event is not.
      expect(result).toEqual({
        ...mockLock,
        id: expect.any(String),
        expiresAt: expect.any(Date),
        startedAt: expect.any(Date),
        tenantId: expect.any(String),
      });
    });

    it('should throw NotFoundException when order not found', async () => {
      (prisma.order.findFirst as jest.Mock).mockResolvedValue(null);

      await expect(
        service.openOrder('nonexistent', 'packer-1'),
      ).rejects.toThrow(NotFoundException);
      expect(prisma.packingLock.upsert).not.toHaveBeenCalled();
    });

    it('should throw BadRequestException when order is not confirmed or on packing hold', async () => {
      const mockOrder = {
        id: 'order-1',
        status: { name: 'Pending' },
        packingLock: null,
      };
      (prisma.order.findFirst as jest.Mock).mockResolvedValue(mockOrder);

      await expect(service.openOrder('order-1', 'packer-1')).rejects.toThrow(
        BadRequestException,
      );
      expect(prisma.packingLock.upsert).not.toHaveBeenCalled();
    });

    it('should upsert lock for packing hold order', async () => {
      const mockOrder = {
        id: 'order-1',
        status: { name: 'Packing Hold' },
        packingLock: null,
      };
      const mockLock = {
        id: 'lock-1',
        orderId: 'order-1',
        packerId: 'packer-1',
        expiresAt,
      };
      (prisma.order.findFirst as jest.Mock).mockResolvedValue(mockOrder);
      (prisma.packingLock.upsert as jest.Mock).mockResolvedValue(mockLock);

      const result = await service.openOrder('order-1', 'packer-1');

      expect(result).toEqual({
        ...mockLock,
        id: expect.any(String),
        expiresAt: expect.any(Date),
        startedAt: expect.any(Date),
        tenantId: expect.any(String),
      });
      expect(prisma.packingLock.upsert).toHaveBeenCalled();
    });

    it('should throw ConflictException when locked by another packer (not expired)', async () => {
      const futureDate = new Date(Date.now() + 10 * 60 * 1000);
      const mockOrder = {
        id: 'order-1',
        status: confirmedStatus,
        packingLock: { packerId: 'packer-2', expiresAt: futureDate },
      };
      (prisma.order.findFirst as jest.Mock).mockResolvedValue(mockOrder);

      await expect(service.openOrder('order-1', 'packer-1')).rejects.toThrow(
        ConflictException,
      );
      expect(prisma.packingLock.upsert).not.toHaveBeenCalled();
    });

    it('should allow opening when lock expired', async () => {
      const pastDate = new Date(Date.now() - 10 * 60 * 1000);
      const mockOrder = {
        id: 'order-1',
        status: confirmedStatus,
        packingLock: { packerId: 'packer-2', expiresAt: pastDate },
      };
      const mockLock = {
        id: 'lock-1',
        orderId: 'order-1',
        packerId: 'packer-1',
        expiresAt,
      };
      (prisma.order.findFirst as jest.Mock).mockResolvedValue(mockOrder);
      (prisma.packingLock.upsert as jest.Mock).mockResolvedValue(mockLock);

      const result = await service.openOrder('order-1', 'packer-1');

      expect(result).toEqual({
        ...mockLock,
        id: expect.any(String),
        expiresAt: expect.any(Date),
        startedAt: expect.any(Date),
        tenantId: expect.any(String),
      });
      expect(prisma.packingLock.upsert).toHaveBeenCalled();
    });

    it('should allow opening when same packer re-opens', async () => {
      const futureDate = new Date(Date.now() + 10 * 60 * 1000);
      const mockOrder = {
        id: 'order-1',
        status: confirmedStatus,
        packingLock: { packerId: 'packer-1', expiresAt: futureDate },
      };
      const mockLock = {
        id: 'lock-1',
        orderId: 'order-1',
        packerId: 'packer-1',
        expiresAt,
      };
      (prisma.order.findFirst as jest.Mock).mockResolvedValue(mockOrder);
      (prisma.packingLock.upsert as jest.Mock).mockResolvedValue(mockLock);

      const result = await service.openOrder('order-1', 'packer-1');

      expect(result).toEqual({
        ...mockLock,
        id: expect.any(String),
        expiresAt: expect.any(Date),
        startedAt: expect.any(Date),
        tenantId: expect.any(String),
      });
      expect(prisma.packingLock.upsert).toHaveBeenCalled();
    });

    it('should handle lock with null expiresAt', async () => {
      const mockOrder = {
        id: 'order-1',
        status: confirmedStatus,
        packingLock: { packerId: 'packer-2', expiresAt: null },
      };
      (prisma.order.findFirst as jest.Mock).mockResolvedValue(mockOrder);

      await expect(service.openOrder('order-1', 'packer-1')).rejects.toThrow(
        ConflictException,
      );
    });
  });

  describe('scanOrder', () => {
    const scanOrder = {
      id: 'order-1',
      status: { name: 'Confirmed' },
      items: [
        {
          id: 'item-1',
          quantity: 2,
          product: { name: 'Product A' },
          variant: { sku: 'SKU-001', product: { name: 'Product A' } },
        },
        {
          id: 'item-2',
          quantity: 1,
          product: { name: 'Product B' },
          variant: { sku: 'SKU-002', product: { name: 'Product B' } },
        },
      ],
    };

    const stubLockAndOrder = (lockPacker = 'packer-1') => {
      (prisma.packingLock.findFirst as jest.Mock).mockResolvedValue({
        orderId: 'order-1',
        packerId: lockPacker,
      });
      (prisma.order.findFirst as jest.Mock).mockResolvedValue(scanOrder);
    };

    it('should verify one unit on a case-insensitive SKU match', async () => {
      stubLockAndOrder();

      const result = await service.scanOrder('order-1', 'packer-1', 'sku-001');

      expect(result).toEqual({
        matched: true,
        itemId: 'item-1',
        productName: 'Product A',
        verifiedQty: 1,
        requiredQty: 2,
        allVerified: false,
      });
      expect(prisma.packingEvent.create).toHaveBeenCalledWith({
        data: {
          id: expect.any(String),
          orderId: 'order-1',
          packerId: 'packer-1',
          type: 'SCAN_VERIFIED',
          itemId: 'item-1',
          sku: 'sku-001',
        },
      });
    });

    it('should report allVerified when the last line completes', async () => {
      stubLockAndOrder();
      // item-1 has 1 of 2 verified, item-2 is fully verified already.
      (prisma.packingEvent.findMany as jest.Mock).mockResolvedValue([
        { itemId: 'item-1' },
        { itemId: 'item-2' },
      ]);

      const result = await service.scanOrder('order-1', 'packer-1', 'SKU-001');

      expect(result).toEqual({
        matched: true,
        itemId: 'item-1',
        productName: 'Product A',
        verifiedQty: 2,
        requiredQty: 2,
        allVerified: true,
      });
    });

    it('should return matched false (200, not an error) for a wrong SKU and record nothing', async () => {
      stubLockAndOrder();

      const result = await service.scanOrder('order-1', 'packer-1', 'SKU-XXX');

      expect(result).toEqual({ matched: false, code: 'SKU-XXX' });
      expect(prisma.packingEvent.create).not.toHaveBeenCalled();
    });

    it('should silently ignore an order reference (camera leak from the order step)', async () => {
      stubLockAndOrder();

      const result = await service.scanOrder(
        'order-1',
        'packer-1',
        'ORD-261129-0001',
      );

      expect(result).toEqual({ matched: false, code: 'ORD-261129-0001' });
      expect(prisma.packingEvent.create).not.toHaveBeenCalled();
    });

    it('should silently ignore a storefront order URL', async () => {
      stubLockAndOrder();

      const result = await service.scanOrder(
        'order-1',
        'packer-1',
        'https://www.avelto.bd/orders/ORD-261129-0001',
      );

      expect(result).toEqual({
        matched: false,
        code: 'https://www.avelto.bd/orders/ORD-261129-0001',
      });
      expect(prisma.packingEvent.create).not.toHaveBeenCalled();
    });

    it('should not write a new event when the item is already fully verified', async () => {
      stubLockAndOrder();
      (prisma.packingEvent.findMany as jest.Mock).mockResolvedValue([
        { itemId: 'item-1' },
        { itemId: 'item-1' },
      ]);

      const result = await service.scanOrder('order-1', 'packer-1', 'SKU-001');

      expect(result).toEqual({
        matched: true,
        alreadyComplete: true,
        itemId: 'item-1',
        verifiedQty: 2,
        requiredQty: 2,
      });
      expect(prisma.packingEvent.create).not.toHaveBeenCalled();
    });

    it('should throw BadRequestException when no lock exists', async () => {
      (prisma.packingLock.findFirst as jest.Mock).mockResolvedValue(null);

      await expect(
        service.scanOrder('order-1', 'packer-1', 'SKU-001'),
      ).rejects.toThrow(BadRequestException);
    });

    it('should throw ConflictException when locked by another packer', async () => {
      stubLockAndOrder('packer-2');

      await expect(
        service.scanOrder('order-1', 'packer-1', 'SKU-001'),
      ).rejects.toThrow(ConflictException);
    });

    it('should throw BadRequestException when the order is no longer packable', async () => {
      (prisma.packingLock.findFirst as jest.Mock).mockResolvedValue({
        orderId: 'order-1',
        packerId: 'packer-1',
      });
      (prisma.order.findFirst as jest.Mock).mockResolvedValue({
        ...scanOrder,
        status: { name: 'Packed' },
      });

      await expect(
        service.scanOrder('order-1', 'packer-1', 'SKU-001'),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('markDone', () => {
    const packedStatus = { id: 'status-packed', name: 'Packed' };

    // Stubs the lock, the resolved statuses and a Confirmed order status, which
    // every markDone path needs before it reaches the transaction.
    const stubHappyPath = () => {
      (prisma.packingLock.findFirst as jest.Mock).mockResolvedValue({
        orderId: 'order-1',
        packerId: 'packer-1',
      });
      (prisma.userProfile.findFirst as jest.Mock).mockResolvedValue({
        firstName: 'Mahmudul',
        lastName: 'Riaz',
      });
      (prisma.order.findFirst as jest.Mock).mockResolvedValue({
        id: 'order-1',
        statusId: 'status-confirmed',
      });
      (prisma.packingLock.deleteMany as jest.Mock).mockResolvedValue({ count: 1 });
    };

    it('should update order to Packed and delete lock', async () => {
      stubHappyPath();

      const result = await service.markDone(
        'order-1',
        'packer-1',
        'strict_scan',
      );

      expect(result).toEqual({ success: true, orderId: 'order-1' });
      expect(ordersService.updateStatus).toHaveBeenCalled();
      expect(mockTx.packingLock.deleteMany).toHaveBeenCalledWith({
        where: { orderId: 'order-1' },
      });
    });

    it('should throw BadRequestException when no lock exists', async () => {
      (prisma.packingLock.findFirst as jest.Mock).mockResolvedValue(null);

      await expect(
        service.markDone('order-1', 'packer-1', 'strict_scan'),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.order.update).not.toHaveBeenCalled();
      expect(prisma.packingLock.delete).not.toHaveBeenCalled();
    });

    it('should throw ConflictException when locked by different packer', async () => {
      (prisma.packingLock.findFirst as jest.Mock).mockResolvedValue({
        orderId: 'order-1',
        packerId: 'packer-2',
      });

      await expect(
        service.markDone('order-1', 'packer-1', 'strict_scan'),
      ).rejects.toThrow(ConflictException);
      expect(prisma.order.update).not.toHaveBeenCalled();
      expect(prisma.packingLock.delete).not.toHaveBeenCalled();
    });

    it('should throw NotFoundException when Packed status not found', async () => {
      (prisma.packingLock.findFirst as jest.Mock).mockResolvedValue({
        orderId: 'order-1',
        packerId: 'packer-1',
      });
      (prisma.orderStatus.findFirst as jest.Mock).mockImplementation(() =>
        Promise.resolve(null),
      );

      await expect(
        service.markDone('order-1', 'packer-1', 'strict_scan'),
      ).rejects.toThrow(NotFoundException);
      expect(prisma.packingLock.delete).not.toHaveBeenCalled();
    });

    it('should pass the packing note to updateStatus', async () => {
      stubHappyPath();

      await service.markDone('order-1', 'packer-1', 'strict_scan');

      expect(ordersService.updateStatus).toHaveBeenCalledWith(
        'order-1',
        {
          statusId: packedStatus.id,
          note: 'Order packed successfully. Verification mode: strict_scan.',
        },
        'packer-1',
        expect.any(String),
        undefined,
      );
    });

    it('should reject when the order is no longer Confirmed or Packing Hold', async () => {
      stubHappyPath();
      // Status moved on between queue fetch and completion.
      (prisma.order.findFirst as jest.Mock).mockResolvedValue({
        id: 'order-1',
        statusId: 'status-packed',
      });

      await expect(
        service.markDone('order-1', 'packer-1', 'strict_scan'),
      ).rejects.toThrow(BadRequestException);
      expect(ordersService.updateStatus).not.toHaveBeenCalled();
    });

    it('should not leave a stale lock when the status change fails', async () => {
      stubHappyPath();
      (ordersService.updateStatus as jest.Mock).mockRejectedValue(
        new Error('db exploded'),
      );

      await expect(
        service.markDone('order-1', 'packer-1', 'strict_scan'),
      ).rejects.toThrow('db exploded');
      // The lock release is part of the same transaction, so a failure aborts
      // both — an already-Packed order can never keep blocking other packers.
      expect(mockTx.packingLock.deleteMany).not.toHaveBeenCalled();
    });

    it('should write a PACKED event with the verification mode in the same transaction', async () => {
      stubHappyPath();

      await service.markDone('order-1', 'packer-1', 'strict_scan');

      expect(mockTx.packingEvent.create).toHaveBeenCalledWith({
        data: {
          id: expect.any(String),
          orderId: 'order-1',
          packerId: 'packer-1',
          type: 'PACKED',
          verificationMode: 'strict_scan',
        },
      });
    });

    it('should reject when scan events exist but not all items are scanned', async () => {
      stubHappyPath();
      // assertStillPackable reads the status first, getScanVerification
      // reads the items second.
      (prisma.order.findFirst as jest.Mock)
        .mockResolvedValueOnce({ id: 'order-1', statusId: 'status-confirmed' })
        .mockResolvedValueOnce({
          id: 'order-1',
          items: [{ id: 'item-1', quantity: 2 }],
        });
      (prisma.packingEvent.findMany as jest.Mock).mockResolvedValue([
        { itemId: 'item-1' },
      ]);

      await expect(
        service.markDone('order-1', 'packer-1', 'strict_scan'),
      ).rejects.toThrow('Not all items scanned');
      expect(ordersService.updateStatus).not.toHaveBeenCalled();
    });

    it('should proceed when scan events exist and every item is fully scanned', async () => {
      stubHappyPath();
      (prisma.order.findFirst as jest.Mock)
        .mockResolvedValueOnce({ id: 'order-1', statusId: 'status-confirmed' })
        .mockResolvedValueOnce({
          id: 'order-1',
          items: [{ id: 'item-1', quantity: 2 }],
        });
      (prisma.packingEvent.findMany as jest.Mock).mockResolvedValue([
        { itemId: 'item-1' },
        { itemId: 'item-1' },
      ]);

      const result = await service.markDone(
        'order-1',
        'packer-1',
        'strict_scan',
      );

      expect(result).toEqual({ success: true, orderId: 'order-1' });
      expect(ordersService.updateStatus).toHaveBeenCalled();
    });
  });

  describe('markHold', () => {
    const holdStatus = { id: 'status-hold', name: 'Packing Hold' };

    const stubHappyPath = () => {
      (prisma.packingLock.findFirst as jest.Mock).mockResolvedValue({
        orderId: 'order-1',
        packerId: 'packer-1',
      });
      (prisma.userProfile.findFirst as jest.Mock).mockResolvedValue({
        firstName: 'Mahmudul',
        lastName: 'Riaz',
      });
      (prisma.order.findFirst as jest.Mock).mockResolvedValue({
        id: 'order-1',
        statusId: 'status-confirmed',
      });
      (prisma.packingLock.deleteMany as jest.Mock).mockResolvedValue({ count: 1 });
    };

    it('should update order to Packing Hold, delete lock', async () => {
      stubHappyPath();

      const result = await service.markHold(
        'order-1',
        'packer-1',
        'Missing item',
      );

      expect(result).toEqual({
        success: true,
        orderId: 'order-1',
        reason: 'Missing item',
        notes: undefined,
      });
      expect(mockTx.packingLock.deleteMany).toHaveBeenCalledWith({
        where: { orderId: 'order-1' },
      });
    });

    it('should throw BadRequestException when no lock exists', async () => {
      (prisma.packingLock.findFirst as jest.Mock).mockResolvedValue(null);

      await expect(
        service.markHold('order-1', 'packer-1', 'Missing item'),
      ).rejects.toThrow(BadRequestException);
    });

    it('should throw ConflictException when locked by different packer', async () => {
      (prisma.packingLock.findFirst as jest.Mock).mockResolvedValue({
        orderId: 'order-1',
        packerId: 'packer-2',
      });

      await expect(
        service.markHold('order-1', 'packer-1', 'Missing item'),
      ).rejects.toThrow(ConflictException);
    });

    it('should throw NotFoundException when Packing Hold status not found', async () => {
      (prisma.packingLock.findFirst as jest.Mock).mockResolvedValue({
        orderId: 'order-1',
        packerId: 'packer-1',
      });
      (prisma.orderStatus.findFirst as jest.Mock).mockResolvedValue(null);

      await expect(
        service.markHold('order-1', 'packer-1', 'Missing item'),
      ).rejects.toThrow(NotFoundException);
    });

    it('should return the reason and notes', async () => {
      stubHappyPath();

      const result = await service.markHold(
        'order-1',
        'packer-1',
        'Missing item',
        'Some notes',
      );

      expect(result.reason).toBe('Missing item');
      expect(result.notes).toBe('Some notes');
    });

    it('should set officeNotes when notes provided', async () => {
      stubHappyPath();

      await service.markHold('order-1', 'packer-1', 'Missing item', 'Some notes');

      expect(prisma.order.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ officeNotes: 'Some notes' }),
        }),
      );
    });

    it('should write a HELD event with the reason, notes and holder in the same transaction', async () => {
      stubHappyPath();

      await service.markHold(
        'order-1',
        'packer-1',
        'Product Missing',
        'One unit short',
      );

      expect(mockTx.packingEvent.create).toHaveBeenCalledWith({
        data: {
          id: expect.any(String),
          orderId: 'order-1',
          packerId: 'packer-1',
          type: 'HELD',
          reason: 'Product Missing',
          notes: 'One unit short',
        },
      });
    });

    it('should reject an already-Packed order instead of dragging it backwards', async () => {
      stubHappyPath();
      // Packed → Packing Hold is a legal transition, so without the guard a
      // stale lock could pull a finished order back into the packing flow.
      (prisma.order.findFirst as jest.Mock).mockResolvedValue({
        id: 'order-1',
        statusId: 'status-packed',
      });

      await expect(
        service.markHold('order-1', 'packer-1', 'Missing item'),
      ).rejects.toThrow(BadRequestException);
      expect(ordersService.updateStatus).not.toHaveBeenCalled();
    });
  });

  describe('releaseLock', () => {
    it('should delete lock if packer holds the lock', async () => {
      const mockLock = { orderId: 'order-1', packerId: 'packer-1' };
      (prisma.packingLock.findFirst as jest.Mock).mockResolvedValue(mockLock);
      (prisma.packingLock.delete as jest.Mock).mockResolvedValue(mockLock);

      const result = await service.releaseLock('order-1', 'packer-1');

      expect(result).toEqual({ success: true });
      expect(prisma.packingLock.deleteMany).toHaveBeenCalledWith({
        where: { orderId: 'order-1' },
      });
    });

    it('should return success immediately if no lock exists', async () => {
      (prisma.packingLock.findFirst as jest.Mock).mockResolvedValue(null);

      const result = await service.releaseLock('order-1', 'packer-1');

      expect(result).toEqual({ success: true });
      expect(prisma.packingLock.delete).not.toHaveBeenCalled();
    });

    it('should throw ConflictException if lock is held by different packer', async () => {
      const mockLock = { orderId: 'order-1', packerId: 'packer-2' };
      (prisma.packingLock.findFirst as jest.Mock).mockResolvedValue(mockLock);

      await expect(service.releaseLock('order-1', 'packer-1')).rejects.toThrow(
        ConflictException,
      );
      expect(prisma.packingLock.delete).not.toHaveBeenCalled();
    });
  });

  describe('checkOrderStatus', () => {
    it('should return exists false if order not found', async () => {
      (prisma.order.findFirst as jest.Mock).mockResolvedValue(null);

      const result = await service.checkOrderStatus('ORD-NOT-FOUND');

      expect(result).toEqual({ exists: false });
    });

    it('should return details if order exists', async () => {
      const mockOrder = {
        id: 'order-123',
        displayId: 'ORD-260705-0002',
        status: { name: 'Shipped' },
      };
      (prisma.order.findFirst as jest.Mock).mockResolvedValue(mockOrder);

      const result = await service.checkOrderStatus('ORD-260705-0002');

      expect(result).toEqual({
        exists: true,
        id: 'order-123',
        displayId: 'ORD-260705-0002',
        status: 'Shipped',
      });
    });
  });

  describe('getStats', () => {
    const packedStatus = { id: 'status-packed', name: 'Packed' };
    const holdStatus = { id: 'status-hold', name: 'Packing Hold' };
    const confirmedStatus = { id: 'status-confirmed', name: 'Confirmed' };

    it('should return counts for a specific packer', async () => {
      (prisma.orderStatus.findFirst as jest.Mock).mockResolvedValueOnce(
        packedStatus,
      );
      (prisma.orderStatus.findFirst as jest.Mock).mockResolvedValueOnce(
        holdStatus,
      );
      (prisma.orderStatus.findFirst as jest.Mock).mockResolvedValueOnce(
        confirmedStatus,
      );
      (prisma.order.aggregate as jest.Mock).mockResolvedValue({
        packed: 5,
        held: 2,
        pending: 10,
      });

      const result = await service.getStats('packer-1');

      expect(result).toEqual({ packed: 5, held: 2, pending: 10 });
      // One FILTER-count aggregate: packed/held scoped to today,
      // pending to Confirmed, all scoped to the packer (P1-7).
      expect(prisma.order.aggregate).toHaveBeenCalledWith({
        where: expect.objectContaining({
          assignedToId: 'packer-1',
          trashedAt: null,
          statusId: {
            in: [packedStatus.id, holdStatus.id, confirmedStatus.id],
          },
          updatedAt: { gte: expect.anything() },
        }),
      });
    });

    it('should return counts for all packers when no packerId', async () => {
      (prisma.orderStatus.findFirst as jest.Mock).mockResolvedValueOnce(
        packedStatus,
      );
      (prisma.orderStatus.findFirst as jest.Mock).mockResolvedValueOnce(
        holdStatus,
      );
      (prisma.orderStatus.findFirst as jest.Mock).mockResolvedValueOnce(
        confirmedStatus,
      );
      (prisma.order.aggregate as jest.Mock).mockResolvedValue({
        packed: 10,
        held: 3,
        pending: 20,
      });

      const result = await service.getStats();

      expect(result).toEqual({ packed: 10, held: 3, pending: 20 });
      expect(prisma.order.aggregate).toHaveBeenCalledWith({
        where: expect.objectContaining({
          trashedAt: null,
          statusId: {
            in: [packedStatus.id, holdStatus.id, confirmedStatus.id],
          },
          updatedAt: { gte: expect.anything() },
        }),
      });
    });

    it('should throw NotFoundException when Packed status missing', async () => {
      (prisma.orderStatus.findFirst as jest.Mock).mockResolvedValueOnce(null);

      await expect(service.getStats()).rejects.toThrow(NotFoundException);
    });

    it('should throw NotFoundException when Hold status missing', async () => {
      (prisma.orderStatus.findFirst as jest.Mock).mockResolvedValueOnce(
        packedStatus,
      );
      (prisma.orderStatus.findFirst as jest.Mock).mockResolvedValueOnce(null);

      await expect(service.getStats()).rejects.toThrow(NotFoundException);
    });

    it('should throw NotFoundException when Confirmed status missing', async () => {
      (prisma.orderStatus.findFirst as jest.Mock).mockResolvedValueOnce(
        packedStatus,
      );
      (prisma.orderStatus.findFirst as jest.Mock).mockResolvedValueOnce(
        holdStatus,
      );
      (prisma.orderStatus.findFirst as jest.Mock).mockResolvedValueOnce(null);

      await expect(service.getStats()).rejects.toThrow(NotFoundException);
    });
  });

  describe('getHistory', () => {
    const packedStatus = { id: 'status-packed', name: 'Packed' };
    const holdStatus = { id: 'status-hold', name: 'Packing Hold' };

    it('should return last 50 packed/held orders for a specific packer', async () => {
      (prisma.orderStatus.findFirst as jest.Mock).mockResolvedValueOnce(
        packedStatus,
      );
      (prisma.orderStatus.findFirst as jest.Mock).mockResolvedValueOnce(
        holdStatus,
      );
      const mockOrders = [
        {
          id: 'order-1',
          displayId: 'ORD-001',
          updatedAt: new Date('2025-01-16'),
          assignedToId: 'packer-1',
          status: { name: 'Packed', color: 'green' },
          assignee: { id: 'packer-1', firstName: 'Alice', lastName: 'Smith' },
        },
        {
          // Not assigned to the packer — included via their HELD event.
          id: 'order-2',
          displayId: 'ORD-002',
          updatedAt: new Date('2025-01-15'),
          assignedToId: null,
          status: { name: 'Packing Hold', color: 'yellow' },
          assignee: null,
        },
      ];
      (prisma.order.findMany as jest.Mock).mockResolvedValue(mockOrders);
      (prisma.packingEvent.findMany as jest.Mock).mockResolvedValue([
        { orderId: 'order-2', packerId: 'packer-1', type: 'HELD' },
      ]);

      const result = await service.getHistory('packer-1');

      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({
        id: 'order-1',
        displayId: 'ORD-001',
        statusName: 'Packed',
        statusColor: 'green',
        packerName: 'Alice Smith',
        updatedAt: mockOrders[0].updatedAt,
      });
      expect(result[1]).toEqual({
        id: 'order-2',
        displayId: 'ORD-002',
        statusName: 'Packing Hold',
        statusColor: 'yellow',
        packerName: 'N/A',
        updatedAt: mockOrders[1].updatedAt,
      });
      // The packer filter is applied in code (assignedToId OR latest
      // HELD/PACKED event), so the query itself is unfiltered.
      expect(prisma.order.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            statusId: { in: [packedStatus.id, holdStatus.id] },
          }),
          take: 50,
          orderBy: { updatedAt: 'desc' },
        }),
      );
      expect(prisma.order.findMany).toHaveBeenCalledWith(
        expect.not.objectContaining({
          where: expect.objectContaining({ assignedToId: expect.anything() }),
        }),
      );
    });

    it('should exclude a hold whose latest HELD/PACKED event is by another packer', async () => {
      (prisma.orderStatus.findFirst as jest.Mock).mockResolvedValueOnce(
        packedStatus,
      );
      (prisma.orderStatus.findFirst as jest.Mock).mockResolvedValueOnce(
        holdStatus,
      );
      (prisma.order.findMany as jest.Mock).mockResolvedValue([
        {
          id: 'order-9',
          displayId: 'ORD-009',
          updatedAt: new Date('2025-01-16'),
          assignedToId: null,
          status: { name: 'Packing Hold', color: 'yellow' },
          assignee: null,
        },
      ]);
      // Held by packer-1 first, then re-packed by packer-2 — the latest
      // event wins, so the hold is packer-2's, not packer-1's.
      (prisma.packingEvent.findMany as jest.Mock).mockResolvedValue([
        { orderId: 'order-9', packerId: 'packer-2', type: 'PACKED' },
        { orderId: 'order-9', packerId: 'packer-1', type: 'HELD' },
      ]);

      const result = await service.getHistory('packer-1');

      expect(result).toEqual([]);
    });

    it('should include a hold by me even when the order is assigned to someone else', async () => {
      (prisma.orderStatus.findFirst as jest.Mock).mockResolvedValueOnce(
        packedStatus,
      );
      (prisma.orderStatus.findFirst as jest.Mock).mockResolvedValueOnce(
        holdStatus,
      );
      const mockOrder = {
        id: 'order-8',
        displayId: 'ORD-008',
        updatedAt: new Date('2025-01-16'),
        assignedToId: 'packer-2',
        status: { name: 'Packing Hold', color: 'yellow' },
        assignee: { firstName: 'Bob', lastName: 'Jones' },
      };
      (prisma.order.findMany as jest.Mock).mockResolvedValue([mockOrder]);
      (prisma.packingEvent.findMany as jest.Mock).mockResolvedValue([
        { orderId: 'order-8', packerId: 'packer-1', type: 'HELD' },
      ]);

      const result = await service.getHistory('packer-1');

      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('order-8');
    });

    it('should return history for all packers when no packerId', async () => {
      (prisma.orderStatus.findFirst as jest.Mock).mockResolvedValueOnce(
        packedStatus,
      );
      (prisma.orderStatus.findFirst as jest.Mock).mockResolvedValueOnce(
        holdStatus,
      );
      (prisma.order.findMany as jest.Mock).mockResolvedValue([]);

      const result = await service.getHistory();

      expect(result).toEqual([]);
      expect(prisma.order.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            statusId: { in: [packedStatus.id, holdStatus.id] },
          }),
        }),
      );
    });

    it('should handle null assignee gracefully', async () => {
      (prisma.orderStatus.findFirst as jest.Mock).mockResolvedValueOnce(
        packedStatus,
      );
      (prisma.orderStatus.findFirst as jest.Mock).mockResolvedValueOnce(
        holdStatus,
      );
      const mockOrders = [
        {
          id: 'order-1',
          displayId: 'ORD-001',
          updatedAt: new Date('2025-01-16'),
          status: { name: 'Packed', color: 'green' },
          assignee: null,
        },
      ];
      (prisma.order.findMany as jest.Mock).mockResolvedValue(mockOrders);

      const result = await service.getHistory();

      expect(result[0].packerName).toBe('N/A');
    });
  });

  describe('getActiveLocks', () => {
    it('should return list of active locks with isExpired flags', async () => {
      const futureDate = new Date(Date.now() + 30 * 60 * 1000);
      const pastDate = new Date(Date.now() - 10 * 60 * 1000);
      const mockLocks = [
        {
          id: 'lock-1',
          orderId: 'order-1',
          order: { id: 'order-1', displayId: 'ORD-001' },
          packer: { id: 'packer-1', firstName: 'Alice', lastName: 'Smith' },
          startedAt: new Date('2025-01-15T10:00:00Z'),
          expiresAt: futureDate,
        },
        {
          id: 'lock-2',
          orderId: 'order-2',
          order: { id: 'order-2', displayId: 'ORD-002' },
          packer: { id: 'packer-2', firstName: 'Bob', lastName: 'Jones' },
          startedAt: new Date('2025-01-15T09:00:00Z'),
          expiresAt: pastDate,
        },
      ];
      (prisma.packingLock.findMany as jest.Mock).mockResolvedValue(mockLocks);

      const result = await service.getActiveLocks();

      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({
        id: 'lock-1',
        orderId: 'order-1',
        displayId: 'ORD-001',
        packerName: 'Alice Smith',
        startedAt: mockLocks[0].startedAt,
        expiresAt: futureDate,
        isExpired: false,
      });
      expect(result[1]).toEqual({
        id: 'lock-2',
        orderId: 'order-2',
        displayId: 'ORD-002',
        packerName: 'Bob Jones',
        startedAt: mockLocks[1].startedAt,
        expiresAt: pastDate,
        isExpired: true,
      });
    });

    it('should return empty array when no locks', async () => {
      (prisma.packingLock.findMany as jest.Mock).mockResolvedValue([]);

      const result = await service.getActiveLocks();

      expect(result).toEqual([]);
    });
  });

  describe('getOrderDetail', () => {
    const detailOrder = {
      id: 'order-outside-page',
      displayId: 'ORD-999',
      customer: null,
      guestName: 'Jane Guest',
      guestPhone: '555-0200',
      createdAt: new Date('2025-01-15'),
      packingLock: null,
      status: { id: 'status-confirmed', name: 'Confirmed', color: 'blue' },
      items: [
        {
          id: 'item-1',
          productId: 'prod-1',
          variantId: null,
          quantity: 2,
          product: {
            id: 'prod-1',
            name: 'Simple Product',
            images: ['/simple-1.jpg'],
            variants: [],
          },
          variant: null,
        },
      ],
    };

    it('returns full items for an order beyond the capped queue page', async () => {
      (prisma.order.findFirst as jest.Mock).mockResolvedValue(detailOrder);

      const result = await service.getOrderDetail('order-outside-page');

      expect(result).not.toBeNull();
      expect(result!.orders).toHaveLength(1);
      // The whole point: a real item list, not an empty shell.
      expect(result!.orders[0].items[0]).toMatchObject({
        productName: 'Simple Product',
        quantity: 2,
      });
      expect(result!.photoCatalog['prod-1']).toBeDefined();
      expect(result!.orders[0].customer).toEqual({
        name: 'Jane Guest',
        phone: '555-0200',
      });
    });

    it('returns null for an order that is not in a packable status', async () => {
      (prisma.order.findFirst as jest.Mock).mockResolvedValue(null);

      await expect(service.getOrderDetail('nope')).resolves.toBeNull();
      expect(prisma.order.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: 'nope',
            trashedAt: null,
            statusId: { in: ['status-confirmed', 'status-hold'] },
          }),
        }),
      );
    });
  });

  describe('checkOrderStatus', () => {
    it('includes the order id so the client can load an out-of-page order', async () => {
      (prisma.order.findFirst as jest.Mock).mockResolvedValue({
        id: 'order-999',
        displayId: 'ORD-999',
        status: { name: 'Confirmed' },
      });

      const result = await service.checkOrderStatus('ORD-999');

      // Without `id` the workspace cannot fetch the order it just validated and
      // used to report a Confirmed order as "not ready for packing".
      expect(result).toEqual({
        exists: true,
        id: 'order-999',
        displayId: 'ORD-999',
        status: 'Confirmed',
      });
    });
  });
});
