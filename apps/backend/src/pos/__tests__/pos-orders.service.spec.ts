import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
import { DATABASE_SERVICE } from '../../database/database.module';
installTenantContext();
import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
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
import { dhakaDateParts } from '../../common/utils/dhaka-time';

describe('PosOrdersService', () => {
  let service: PosOrdersService;
  let prisma: PrismaService;
  let mediaResolver: MediaResolverService;
  let module: TestingModule;

  const mockSession = {
    id: 'session-1',
    cashierId: 'cashier-1',
    status: 'open',
    showroomId: 'showroom-1',
    showroom: { id: 'showroom-1', name: 'Showroom' },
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
    manageStock: true,
    availabilityMode: 'MANAGED_STOCK',
    stock: 100,
    managedStockQuantity: 100,
    reservedStock: 0,
  };

  const mockVariant = {
    id: 'variant-1',
    isActive: true,
    price: 1500,
    salePrice: null,
    productId: 'prod-1',
    stock: 100,
    managedStockQuantity: 100,
    reservedStock: 0,
    prodIsActive: true,
    prodName: 'Test Product',
    prodMode: 'MANAGED_STOCK',
    prodManageStock: true,
    product: { id: 'prod-1', isActive: true, name: 'Test Product', manageStock: true, availabilityMode: 'MANAGED_STOCK' },
  };

  const mockOrder = {
    id: 'order-1',
    displayId: 'POS-250715-0001',
    total: 2000,
    subtotal: 2000,
    discount: 0,
    paymentStatus: 'PAID',
    items: [],
    payments: [],
    customer: null,
  };

  const mockStatus = {
    id: 'status-delivered',
    name: 'Delivered',
  };

  beforeEach(async () => {
    module = await Test.createTestingModule({
      providers: [
        PosOrdersService,
        ...(() => { const __p = attachSqlFake({
            $transaction: jest.fn(),
            $queryRawUnsafe: jest.fn().mockResolvedValue([]),
            posSession: {
              findFirst: jest.fn(),
              findUnique: jest.fn(),
            },
            product: {
              findMany: jest.fn(),
              findFirst: jest.fn(),
              count: jest.fn(),
            },
            productVariant: {
              findMany: jest.fn(),
            },
            combo: {
              findMany: jest.fn(),
            },
            order: {
              findFirst: jest.fn(),
              findUnique: jest.fn(),
              create: jest.fn(),
              findMany: jest.fn(),
            },
            orderStatus: {
              findFirst: jest.fn(),
            },
            orderCounter: {
              upsert: jest.fn(),
            },
            orderItem: {
              create: jest.fn(),
            },
            payment: {
              create: jest.fn(),
            },
            paymentGateway: {
              findFirst: jest.fn(),
              findUnique: jest.fn(),
            },
            trackingSnapshot: { create: jest.fn() },
            trackingOutbox: { create: jest.fn() },
          }); return [{ provide: PrismaService, useValue: __p }, { provide: DATABASE_SERVICE, useValue: __p }]; })(),
        {
          provide: StockService,
          useValue: {
            addPhysical: jest.fn().mockResolvedValue(undefined),
            reserve: jest.fn().mockResolvedValue(undefined),
            deduct: jest.fn().mockResolvedValue(undefined),
          },
        },
        {
          provide: StockRouterService,
          useValue: {
            isInventoryManagementEnabled: jest.fn().mockResolvedValue(false),
            resolve: jest.fn().mockReturnValue({ ms: 'skip', pi: 'skip' }),
          },
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn().mockReturnValue('http://localhost:3000'),
          },
        },
        {
          provide: MediaResolverService,
          useValue: {
            resolve: jest.fn().mockResolvedValue({}),
          },
        },
        {
          provide: TrackingCaptureService,
          useValue: {
            capture: jest.fn().mockResolvedValue(undefined),
          },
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
    mediaResolver = module.get<MediaResolverService>(MediaResolverService);

    (prisma.$transaction as jest.Mock).mockImplementation(
      async (cb: (tx: any) => Promise<any>) => cb(prisma),
    );

    // Default mock for orderCounter.upsert (required by generateDisplayId)
    (prisma.orderCounter.upsert as jest.Mock).mockResolvedValue({
      date: '250715',
      seq: 1,
    });
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('findProducts', () => {
    it('preserves gallery precedence and attaches media metadata for POS', async () => {
      const product = {
        id: 'prod-media',
        name: 'Media Product',
        image: '/uploads/legacy-product.jpg',
        images: ['/uploads/product-original.jpg'],
        variants: [
          {
            id: 'variant-media',
            image: null,
            images: [{ url: '/uploads/variant-original.jpg' }],
          },
        ],
      };
      const resolved = {
        '/uploads/product-original.jpg': {
          derivativeManifest: {
            small: '/uploads/derivatives/product-small.webp',
          },
          blurUrl: 'data:image/webp;base64,product',
        },
        '/uploads/variant-original.jpg': {
          derivativeManifest: {
            small: '/uploads/derivatives/variant-small.webp',
          },
          blurUrl: 'data:image/webp;base64,variant',
        },
      };

      (prisma.product.findMany as jest.Mock).mockResolvedValue([product]);
      (prisma.product.count as jest.Mock).mockResolvedValue(1);
      (mediaResolver.resolve as jest.Mock).mockResolvedValue(resolved);

      const result = await service.findProducts({});

      expect(mediaResolver.resolve).toHaveBeenCalledWith(
        expect.arrayContaining([
          '/uploads/product-original.jpg',
          '/uploads/variant-original.jpg',
        ]),
      );
      expect(result.data[0]._mediaMeta).toEqual(resolved);
    });
  });

  describe('create', () => {
    describe('session validation', () => {
      it('should reject non-existent session', async () => {
        (prisma.posSession.findFirst as jest.Mock).mockResolvedValue(null);

        await expect(
          service.create(
            { items: [{ productId: 'prod-1', quantity: 1, price: 1000 }] },
            'session-1',
            'cashier-1',
          ),
        ).rejects.toThrow(BadRequestException);

        await expect(
          service.create(
            { items: [{ productId: 'prod-1', quantity: 1, price: 1000 }] },
            'session-1',
            'cashier-1',
          ),
        ).rejects.toThrow(/not found/i);
      });

      it('should reject closed session', async () => {
        (prisma.posSession.findFirst as jest.Mock).mockResolvedValue({
          ...mockSession,
          status: 'closed',
        });

        await expect(
          service.create(
            { items: [{ productId: 'prod-1', quantity: 1, price: 1000 }] },
            'session-1',
            'cashier-1',
          ),
        ).rejects.toThrow(BadRequestException);

        await expect(
          service.create(
            { items: [{ productId: 'prod-1', quantity: 1, price: 1000 }] },
            'session-1',
            'cashier-1',
          ),
        ).rejects.toThrow(/not active/i);
      });

      it('should reject foreign session (different cashier)', async () => {
        (prisma.posSession.findFirst as jest.Mock).mockResolvedValue({
          ...mockSession,
          cashierId: 'other-cashier',
        });

        await expect(
          service.create(
            { items: [{ productId: 'prod-1', quantity: 1, price: 1000 }] },
            'session-1',
            'cashier-1',
          ),
        ).rejects.toThrow(BadRequestException);

        await expect(
          service.create(
            { items: [{ productId: 'prod-1', quantity: 1, price: 1000 }] },
            'session-1',
            'cashier-1',
          ),
        ).rejects.toThrow(/does not belong to this cashier/i);
      });
    });

    describe('price and item validation', () => {
      it('should reject forged item price (client sends different price than DB)', async () => {
        (prisma.posSession.findFirst as jest.Mock).mockResolvedValue(
          mockSession,
        );
        (prisma.product.findMany as jest.Mock).mockResolvedValue([mockProduct]);

        const dto = {
          items: [{ productId: 'prod-1', quantity: 1, price: 500 }],
        };

        await expect(
          service.create(dto, 'session-1', 'cashier-1'),
        ).rejects.toThrow(BadRequestException);

        await expect(
          service.create(dto, 'session-1', 'cashier-1'),
        ).rejects.toThrow(/price mismatch/i);
      });

      it('should reject non-existent variant', async () => {
        (prisma.posSession.findFirst as jest.Mock).mockResolvedValue(
          mockSession,
        );
        (prisma.productVariant.findMany as jest.Mock).mockResolvedValue([]);

        const dto = {
          items: [
            { variantId: 'nonexistent-variant', quantity: 1, price: 1000 },
          ],
        };

        await expect(
          service.create(dto, 'session-1', 'cashier-1'),
        ).rejects.toThrow(BadRequestException);

        await expect(
          service.create(dto, 'session-1', 'cashier-1'),
        ).rejects.toThrow(/not found/i);
      });

      it('should reject inactive variant', async () => {
        (prisma.posSession.findFirst as jest.Mock).mockResolvedValue(
          mockSession,
        );
        (prisma.productVariant.findMany as jest.Mock).mockResolvedValue([
          { ...mockVariant, isActive: false },
        ]);

        const dto = {
          items: [{ variantId: 'variant-1', quantity: 1, price: 1500 }],
        };

        await expect(
          service.create(dto, 'session-1', 'cashier-1'),
        ).rejects.toThrow(BadRequestException);

        await expect(
          service.create(dto, 'session-1', 'cashier-1'),
        ).rejects.toThrow(/inactive/i);
      });

      it('should reject inactive product', async () => {
        (prisma.posSession.findFirst as jest.Mock).mockResolvedValue(
          mockSession,
        );
        (prisma.product.findMany as jest.Mock).mockResolvedValue([
          { ...mockProduct, isActive: false },
        ]);

        const dto = {
          items: [{ productId: 'prod-1', quantity: 1, price: 1000 }],
        };

        await expect(
          service.create(dto, 'session-1', 'cashier-1'),
        ).rejects.toThrow(BadRequestException);

        await expect(
          service.create(dto, 'session-1', 'cashier-1'),
        ).rejects.toThrow(/inactive/i);
      });

      it('should reject non-existent product', async () => {
        (prisma.posSession.findFirst as jest.Mock).mockResolvedValue(
          mockSession,
        );
        (prisma.product.findMany as jest.Mock).mockResolvedValue([]);

        const dto = {
          items: [{ productId: 'nonexistent-prod', quantity: 1, price: 1000 }],
        };

        await expect(
          service.create(dto, 'session-1', 'cashier-1'),
        ).rejects.toThrow(BadRequestException);

        await expect(
          service.create(dto, 'session-1', 'cashier-1'),
        ).rejects.toThrow(/not found/i);
      });

      it('should reject negative quantity', async () => {
        (prisma.posSession.findFirst as jest.Mock).mockResolvedValue(
          mockSession,
        );
        (prisma.product.findMany as jest.Mock).mockResolvedValue([mockProduct]);

        const dto = {
          items: [{ productId: 'prod-1', quantity: -1, price: 1000 }],
        };

        await expect(
          service.create(dto, 'session-1', 'cashier-1'),
        ).rejects.toThrow(BadRequestException);

        await expect(
          service.create(dto, 'session-1', 'cashier-1'),
        ).rejects.toThrow(/invalid quantity/i);
      });

      it('should reject zero quantity', async () => {
        (prisma.posSession.findFirst as jest.Mock).mockResolvedValue(
          mockSession,
        );
        (prisma.product.findMany as jest.Mock).mockResolvedValue([mockProduct]);

        const dto = {
          items: [{ productId: 'prod-1', quantity: 0, price: 1000 }],
        };

        await expect(
          service.create(dto, 'session-1', 'cashier-1'),
        ).rejects.toThrow(BadRequestException);

        await expect(
          service.create(dto, 'session-1', 'cashier-1'),
        ).rejects.toThrow(/invalid quantity/i);
      });

      it('should reject item with no productId, variantId, or comboId', async () => {
        (prisma.posSession.findFirst as jest.Mock).mockResolvedValue(
          mockSession,
        );

        const dto = {
          items: [{ quantity: 1, price: 1000 }],
        };

        await expect(
          service.create(dto, 'session-1', 'cashier-1'),
        ).rejects.toThrow(BadRequestException);

        await expect(
          service.create(dto, 'session-1', 'cashier-1'),
        ).rejects.toThrow(/must have at least one/i);
      });

      it('should reject variant/product mismatch when item.productId differs from variant.productId', async () => {
        (prisma.posSession.findFirst as jest.Mock).mockResolvedValue(
          mockSession,
        );
        (prisma.productVariant.findMany as jest.Mock).mockResolvedValue([
          { ...mockVariant, productId: 'different-product' },
        ]);
        (prisma.product.findMany as jest.Mock).mockResolvedValue([
          mockProduct,
          { id: 'different-product', isActive: true, basePrice: 2000, salePrice: null, name: 'Other' },
        ]);

        const dto = {
          items: [{ productId: 'prod-1', variantId: 'variant-1', quantity: 1, price: 1500 }],
        };

        await expect(
          service.create(dto, 'session-1', 'cashier-1'),
        ).rejects.toThrow(/does not belong to product/i);
      });
    });

    describe('discount validation', () => {
      it('should reject percentage discount > 100', async () => {
        (prisma.posSession.findFirst as jest.Mock).mockResolvedValue(
          mockSession,
        );
        (prisma.product.findMany as jest.Mock).mockResolvedValue([mockProduct]);

        const dto = {
          items: [{ productId: 'prod-1', quantity: 1, price: 1000 }],
          discount: 150,
          discountType: 'percentage' as const,
        };

        await expect(
          service.create(dto, 'session-1', 'cashier-1'),
        ).rejects.toThrow(BadRequestException);

        await expect(
          service.create(dto, 'session-1', 'cashier-1'),
        ).rejects.toThrow(/cannot exceed 100/i);
      });

      it('should reject negative percentage discount', async () => {
        (prisma.posSession.findFirst as jest.Mock).mockResolvedValue(
          mockSession,
        );
        (prisma.product.findMany as jest.Mock).mockResolvedValue([mockProduct]);

        const dto = {
          items: [{ productId: 'prod-1', quantity: 1, price: 1000 }],
          discount: -10,
          discountType: 'percentage' as const,
        };

        await expect(
          service.create(dto, 'session-1', 'cashier-1'),
        ).rejects.toThrow(BadRequestException);

        await expect(
          service.create(dto, 'session-1', 'cashier-1'),
        ).rejects.toThrow(/cannot be negative/i);
      });

      it('should reject negative flat discount', async () => {
        (prisma.posSession.findFirst as jest.Mock).mockResolvedValue(
          mockSession,
        );
        (prisma.product.findMany as jest.Mock).mockResolvedValue([mockProduct]);

        const dto = {
          items: [{ productId: 'prod-1', quantity: 1, price: 1000 }],
          discount: -50,
          discountType: 'flat' as const,
        };

        await expect(
          service.create(dto, 'session-1', 'cashier-1'),
        ).rejects.toThrow(BadRequestException);

        await expect(
          service.create(dto, 'session-1', 'cashier-1'),
        ).rejects.toThrow(/cannot be negative/i);
      });

      it('should reject flat discount exceeding subtotal', async () => {
        (prisma.posSession.findFirst as jest.Mock).mockResolvedValue(
          mockSession,
        );
        (prisma.product.findMany as jest.Mock).mockResolvedValue([mockProduct]);

        const dto = {
          items: [{ productId: 'prod-1', quantity: 1, price: 1000 }],
          discount: 2000,
          discountType: 'flat' as const,
        };

        await expect(
          service.create(dto, 'session-1', 'cashier-1'),
        ).rejects.toThrow(BadRequestException);

        await expect(
          service.create(dto, 'session-1', 'cashier-1'),
        ).rejects.toThrow(/cannot exceed subtotal/i);
      });

      it('should reject negative item-level percentage discount', async () => {
        (prisma.posSession.findFirst as jest.Mock).mockResolvedValue(mockSession);
        (prisma.product.findMany as jest.Mock).mockResolvedValue([mockProduct]);

        const dto = {
          items: [{ productId: 'prod-1', quantity: 1, price: 1000, discount: -10, discountType: 'percentage' }],
        };

        await expect(
          service.create(dto, 'session-1', 'cashier-1'),
        ).rejects.toThrow(/cannot be negative/i);
      });

      it('should reject item-level percentage discount > 100', async () => {
        (prisma.posSession.findFirst as jest.Mock).mockResolvedValue(mockSession);
        (prisma.product.findMany as jest.Mock).mockResolvedValue([mockProduct]);

        const dto = {
          items: [{ productId: 'prod-1', quantity: 1, price: 1000, discount: 150, discountType: 'percentage' }],
        };

        await expect(
          service.create(dto, 'session-1', 'cashier-1'),
        ).rejects.toThrow(/cannot exceed 100/i);
      });

      it('should reject item-level flat discount exceeding line total', async () => {
        (prisma.posSession.findFirst as jest.Mock).mockResolvedValue(mockSession);
        (prisma.product.findMany as jest.Mock).mockResolvedValue([mockProduct]);

        const dto = {
          items: [{ productId: 'prod-1', quantity: 1, price: 1000, discount: 1500, discountType: 'flat' }],
        };

        await expect(
          service.create(dto, 'session-1', 'cashier-1'),
        ).rejects.toThrow(/cannot exceed line total/i);
      });

      it('should reject non-finite item discount', async () => {
        (prisma.posSession.findFirst as jest.Mock).mockResolvedValue(mockSession);
        (prisma.product.findMany as jest.Mock).mockResolvedValue([mockProduct]);

        const dto = {
          items: [{ productId: 'prod-1', quantity: 1, price: 1000, discount: Infinity, discountType: 'flat' }],
        };

        await expect(
          service.create(dto, 'session-1', 'cashier-1'),
        ).rejects.toThrow(/must be a finite/i);
      });
    });

    describe('payment validation', () => {
      it('should reject payment splits exceeding computed total', async () => {
        (prisma.posSession.findFirst as jest.Mock).mockResolvedValue(
          mockSession,
        );
        (prisma.product.findMany as jest.Mock).mockResolvedValue([mockProduct]);
        (prisma.orderCounter.upsert as jest.Mock).mockResolvedValue({
          date: '250715',
          seq: 1,
        });
        (prisma.orderStatus.findFirst as jest.Mock).mockResolvedValue(
          mockStatus,
        );
        (prisma.order.create as jest.Mock).mockResolvedValue(mockOrder);
        (prisma.order.findFirst as jest.Mock).mockResolvedValue(mockOrder);

        const dto = {
          items: [{ productId: 'prod-1', quantity: 1, price: 1000 }],
          payments: [
            { method: 'CASH', amount: 800 },
            { method: 'CARD', amount: 500 },
          ],
        };

        await expect(
          service.create(dto, 'session-1', 'cashier-1'),
        ).rejects.toThrow(BadRequestException);

        await expect(
          service.create(dto, 'session-1', 'cashier-1'),
        ).rejects.toThrow(/exceeds order total/i);
      });

      it('should accept payment splits summing to exactly the total', async () => {
        (prisma.posSession.findFirst as jest.Mock).mockResolvedValue(
          mockSession,
        );
        (prisma.product.findMany as jest.Mock).mockResolvedValue([mockProduct]);
        (prisma.orderCounter.upsert as jest.Mock).mockResolvedValue({
          date: '250715',
          seq: 1,
        });
        (prisma.orderStatus.findFirst as jest.Mock).mockResolvedValue(
          mockStatus,
        );
        (prisma.order.create as jest.Mock).mockResolvedValue(mockOrder);
        (prisma.order.findFirst as jest.Mock).mockResolvedValue(mockOrder);

        const dto = {
          items: [{ productId: 'prod-1', quantity: 1, price: 1000 }],
          payments: [
            { method: 'CASH', amount: 600 },
            { method: 'CARD', amount: 400 },
          ],
        };

        const result = await service.create(dto, 'session-1', 'cashier-1');
        expect(result).toBeDefined();
      });

      it('should reject payment splits summing to less than total (exact required for PAID)', async () => {
        (prisma.posSession.findFirst as jest.Mock).mockResolvedValue(
          mockSession,
        );
        (prisma.product.findMany as jest.Mock).mockResolvedValue([mockProduct]);
        (prisma.orderCounter.upsert as jest.Mock).mockResolvedValue({
          date: '250715',
          seq: 1,
        });
        (prisma.orderStatus.findFirst as jest.Mock).mockResolvedValue(
          mockStatus,
        );
        (prisma.order.create as jest.Mock).mockResolvedValue(mockOrder);
        (prisma.order.findFirst as jest.Mock).mockResolvedValue(mockOrder);

        const dto = {
          items: [{ productId: 'prod-1', quantity: 2, price: 1000 }],
          payments: [{ method: 'CASH', amount: 1500 }],
        };

        await expect(
          service.create(dto, 'session-1', 'cashier-1'),
        ).rejects.toThrow(BadRequestException);
      });
    });

    describe('successful creation', () => {
      function setupSuccessMocks() {
        (prisma.posSession.findFirst as jest.Mock).mockResolvedValue(
          mockSession,
        );
        (prisma.product.findMany as jest.Mock).mockResolvedValue([mockProduct]);
        (prisma.productVariant.findMany as jest.Mock).mockResolvedValue([]);
        (prisma.combo.findMany as jest.Mock).mockResolvedValue([]);
        (prisma.orderCounter.upsert as jest.Mock).mockResolvedValue({
          date: '250715',
          seq: 1,
        });
        (prisma.orderStatus.findFirst as jest.Mock).mockResolvedValue(
          mockStatus,
        );
        (prisma.order.create as jest.Mock).mockResolvedValue(mockOrder);
        (prisma.order.findFirst as jest.Mock).mockResolvedValue(mockOrder);
      }

      it('should use server-computed total (DB authoritative)', async () => {
        setupSuccessMocks();

        const dto = {
          items: [{ productId: 'prod-1', quantity: 2, price: 1000 }],
        };

        await service.create(dto, 'session-1', 'cashier-1');

        expect(prisma.order.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              subtotal: 2000,
              total: 2000,
            }),
          }),
        );
      });

      it('should preserve legitimate percentage discount', async () => {
        setupSuccessMocks();

        const dto = {
          items: [{ productId: 'prod-1', quantity: 2, price: 1000 }],
          discount: 10,
          discountType: 'percentage' as const,
          payments: [{ method: 'CASH', amount: 1800 }],
        };

        const result = await service.create(dto, 'session-1', 'cashier-1');

        expect(prisma.order.create).toHaveBeenCalled();
        expect(result).toBeDefined();
      });

      it('should preserve legitimate flat discount', async () => {
        setupSuccessMocks();

        const dto = {
          items: [{ productId: 'prod-1', quantity: 2, price: 1000 }],
          discount: 500,
          discountType: 'flat' as const,
          payments: [{ method: 'CASH', amount: 1500 }],
        };

        const result = await service.create(dto, 'session-1', 'cashier-1');

        expect(prisma.order.create).toHaveBeenCalled();
        expect(result).toBeDefined();
      });

      it('rejects a 100% discount from a plain cashier (full-discount guard)', async () => {
        setupSuccessMocks();
        const dto = {
          items: [{ productId: 'prod-1', quantity: 1, price: 1000 }],
          discount: 100,
          discountType: 'percentage' as const,
          payments: [],
        };
        await expect(
          service.create(dto, 'session-1', 'cashier-1', undefined, {
            role: 'cashier',
            permissions: ['manage_pos_sessions'],
          }),
        ).rejects.toThrow(ForbiddenException);
      });

      it('rejects a flat discount equal to the subtotal from a plain cashier', async () => {
        setupSuccessMocks();
        const dto = {
          items: [{ productId: 'prod-1', quantity: 2, price: 1000 }],
          discount: 2000,
          discountType: 'flat' as const,
          payments: [],
        };
        await expect(
          service.create(dto, 'session-1', 'cashier-1', undefined, {
            role: 'cashier',
            permissions: ['manage_pos_sessions'],
          }),
        ).rejects.toThrow(ForbiddenException);
      });

      it('allows a 100% discount for an admin', async () => {
        setupSuccessMocks();
        const dto = {
          items: [{ productId: 'prod-1', quantity: 1, price: 1000 }],
          discount: 100,
          discountType: 'percentage' as const,
          payments: [],
        };
        const result = await service.create(
          dto,
          'session-1',
          'cashier-1',
          undefined,
          { role: 'admin', permissions: [] },
        );
        expect(result).toBeDefined();
      });

      it('allows a 100% discount with the apply_discounts grant', async () => {
        setupSuccessMocks();
        const dto = {
          items: [{ productId: 'prod-1', quantity: 1, price: 1000 }],
          discount: 100,
          discountType: 'percentage' as const,
          payments: [],
        };
        const result = await service.create(
          dto,
          'session-1',
          'cashier-1',
          undefined,
          { role: 'employee', permissions: ['manage_pos_sessions', 'apply_discounts'] },
        );
        expect(result).toBeDefined();
      });

      it('should succeed with multiple valid payment splits', async () => {
        setupSuccessMocks();

        const dto = {
          items: [{ productId: 'prod-1', quantity: 2, price: 1000 }],
          payments: [
            { method: 'CASH', amount: 1000 },
            { method: 'CARD', amount: 500 },
            { method: 'MOBILE', amount: 500 },
          ],
        };

        const result = await service.create(dto, 'session-1', 'cashier-1');

        expect(prisma.order.create).toHaveBeenCalled();
        expect(prisma.payment.create).toHaveBeenCalledTimes(3);
        expect(result).toBeDefined();
      });

      it('should default to CASH payment when no payments provided', async () => {
        setupSuccessMocks();

        const dto = {
          items: [{ productId: 'prod-1', quantity: 2, price: 1000 }],
        };

        const result = await service.create(dto, 'session-1', 'cashier-1');

        expect(prisma.payment.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              gatewayCode: 'CASH',
              amount: 2000,
            }),
          }),
        );
        expect(result).toBeDefined();
      });

      it('stamps the configured account on POS payments (legacy CASH resolves case-insensitively)', async () => {
        setupSuccessMocks();
        (prisma.paymentGateway.findFirst as jest.Mock).mockResolvedValue(null);
        (prisma.paymentGateway.findFirst as jest.Mock).mockResolvedValue({
          accountId: 'acc-cash',
        });

        await service.create(
          {
            items: [{ productId: 'prod-1', quantity: 2, price: 1000 }],
            payments: [{ method: 'CASH', amount: 2000 }],
          } as any,
          'session-1',
          'cashier-1',
        );

        expect(prisma.payment.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              gatewayCode: 'CASH',
              accountId: 'acc-cash',
            }),
          }),
        );
      });

      it('captures an offline Purchase snapshot for counter sales (physical_store)', async () => {
        setupSuccessMocks();
        (prisma.order.findFirst as jest.Mock).mockResolvedValue({
          id: 'order-1',
          total: 2000,
          createdAt: new Date('2025-01-15'),
          salesChannel: 'WALK_IN',
          trackingSessionId: null,
          guestPhone: undefined,
          customer: null,
          items: [
            {
              id: 'item-1',
              productId: 'prod-1',
              quantity: 2,
              price: 1000,
              product: {
                id: 'prod-1',
                name: 'Test Product',
                category: { name: 'Snacks' },
              },
            },
          ],
        });

        const dto = {
          items: [{ productId: 'prod-1', quantity: 2, price: 1000 }],
        };
        await service.create(dto, 'session-1', 'cashier-1');

        // Capture leaf is SQL now: snapshot + outbox inserts in-tx.
        expect((prisma as any).trackingSnapshot.create).toHaveBeenCalledTimes(1);
        const snap = (prisma as any).trackingSnapshot.create.mock.calls[0][0].data;
        expect(snap.eventId).toMatch(/^purchase_/);
        expect(snap.eventType).toBe('Purchase');
        expect(snap.actionSource).toBe('physical_store');
        expect(snap.payload).toEqual(
          expect.objectContaining({
            value: 2000,
            currency: 'BDT',
            content_ids: ['prod-1'],
            content_name: 'Test Product',
            num_items: 2,
            contents: [{ id: 'prod-1', quantity: 2, item_price: 1000 }],
          }),
        );
        expect((prisma as any).trackingOutbox.create).toHaveBeenCalledTimes(1);
      });

      it('should handle sale price (use salePrice when set)', async () => {
        setupSuccessMocks();
        // Override product mock with salePrice
        (prisma.product.findMany as jest.Mock).mockResolvedValue([
          { ...mockProduct, salePrice: 800, basePrice: 1000 },
        ]);

        const dto = {
          items: [{ productId: 'prod-1', quantity: 1, price: 800 }],
        };

        const result = await service.create(dto, 'session-1', 'cashier-1');
        expect(result).toBeDefined();
      });

      it('should reject client price matching basePrice when salePrice is set', async () => {
        (prisma.posSession.findFirst as jest.Mock).mockResolvedValue(
          mockSession,
        );
        (prisma.product.findMany as jest.Mock).mockResolvedValue([
          { ...mockProduct, salePrice: 800, basePrice: 1000 },
        ]);

        const dto = {
          items: [{ productId: 'prod-1', quantity: 1, price: 1000 }],
        };

        await expect(
          service.create(dto, 'session-1', 'cashier-1'),
        ).rejects.toThrow(/price mismatch/i);
      });
    });
  });

  describe('getOrderForReceipt', () => {
    it('returns the POS order with product/variant names for reprinting', async () => {
      const receiptOrder = {
        id: 'order-1',
        displayId: 'POS-250715-0001',
        source: 'POS',
        subtotal: 2000,
        discount: 0,
        total: 2000,
        customerFirstName: 'Rahim',
        customerPhone: '01712345678',
        items: [
          {
            id: 'item-1',
            productId: 'prod-1',
            variantId: 'variant-1',
            quantity: 2,
            price: 1000,
            product: { name: 'Test Product', sku: 'TP-001' },
            variant: {
              sku: 'TP-001-RED',
              attributeValues: [
                { attributeValue: { value: 'Red' } },
              ],
            },
            combo: null,
          },
        ],
        payments: [{ gatewayCode: 'CASH', amount: 2000 }],
        status: { name: 'Delivered' },
      };
      (prisma.order.findFirst as jest.Mock).mockResolvedValue(receiptOrder);

      const result = await service.getOrderForReceipt('order-1');

      expect(prisma.order.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'order-1', source: 'POS', trashedAt: null },
        }),
      );
      expect(result).toMatchObject({
        id: 'order-1',
        displayId: 'POS-250715-0001',
        customerFirstName: 'Rahim',
        customerPhone: '01712345678',
      });
      expect(result.items[0].product).toMatchObject({ name: 'Test Product' });
      expect(result.items[0].variant).toMatchObject({ sku: 'TP-001-RED' });
      expect(result.payments[0]).toMatchObject({ gatewayCode: 'CASH' });
    });

    it('throws NotFoundException for unknown order ids', async () => {
      (prisma.order.findFirst as jest.Mock).mockResolvedValue(null);

      await expect(service.getOrderForReceipt('missing')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('throws NotFoundException for trashed or non-POS orders', async () => {
      // findFirst filters `source: 'POS'` and `trashedAt: null` in the
      // WHERE clause, so a trashed/e-commerce order never matches.
      (prisma.order.findFirst as jest.Mock).mockResolvedValue(null);

      await expect(service.getOrderForReceipt('ecom-order-1')).rejects.toThrow(
        /not found/i,
      );
      expect(prisma.order.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ source: 'POS', trashedAt: null }),
        }),
      );
    });

    it('scopes the lookup to the caller session showroom (no cross-showroom reads)', async () => {
      (prisma.order.findFirst as jest.Mock).mockResolvedValue(null);

      await expect(
        service.getOrderForReceipt('other-showroom-order', 'showroom-1'),
      ).rejects.toThrow(NotFoundException);

      expect(prisma.order.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: 'other-showroom-order',
            source: 'POS',
            trashedAt: null,
            showroomId: 'showroom-1',
          }),
        }),
      );
    });
  });

  describe('displayId minting (counter split P1.4)', () => {
    it("mints POS numbers from the 'POS' family, never the shared order sequence", async () => {
      const { year, month, day } = dhakaDateParts();
      const dateStr = `${String(year).slice(2)}${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}`;
      (prisma.posSession.findFirst as jest.Mock).mockResolvedValue(mockSession);
      (prisma.product.findMany as jest.Mock).mockResolvedValue([mockProduct]);
      (prisma.productVariant.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.combo.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.orderStatus.findFirst as jest.Mock).mockResolvedValue(mockStatus);
      (prisma.order.create as jest.Mock).mockResolvedValue({ ...mockOrder, displayId: `POS-${dateStr}-0001` });
      (prisma.order.findFirst as jest.Mock).mockResolvedValue({ ...mockOrder, displayId: `POS-${dateStr}-0001` });
      (prisma.orderCounter.upsert as jest.Mock).mockResolvedValue({ date: dateStr, seq: 1 });

      const result = await service.create(
        { items: [{ productId: 'prod-1', quantity: 1, price: 1000 }] },
        'session-1',
        'cashier-1',
      );

      expect(prisma.orderCounter.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { tenantId_date_family: expect.objectContaining({ date: dateStr, family: 'POS' }) },
        }),
      );
      expect(result.displayId).toBe(`POS-${dateStr}-0001`);
    });
  });
});
