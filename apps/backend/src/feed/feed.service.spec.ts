import { attachSqlFake, installTenantContext } from '../testing/sql-fake';
import { DATABASE_SERVICE } from '../database/database.module';
installTenantContext();
import { Test, TestingModule } from '@nestjs/testing';
import {
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { FeedService } from './feed.service';
import { PrismaService } from '../prisma/prisma.service';
import { FeatureFlagsService } from '@ecomate/feature-flags';

describe('FeedService', () => {
  let service: FeedService;
  let prisma: any;
  let featureFlags: any;

  const mockConfig = {
    id: 'cfg-1',
    tenantId: 'default',
    platform: 'meta',
    secureToken: 'abc123def456',
    isActive: true,
    excludeOutOfStock: false,
    minPriceFilter: null,
    lastFetchedAt: null,
    createdAt: new Date('2025-01-01'),
    updatedAt: new Date('2025-01-01'),
  };

  const mockPrisma = {
    isRestoreWriteBlocked: jest.fn().mockResolvedValue(false),
    productFeedConfig: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    productFeedLog: {
      create: jest.fn(),
      findMany: jest.fn(),
    },
    product: {
      findMany: jest.fn(),
    },
    physicalInventory: {
      findMany: jest.fn(),
      groupBy: jest.fn().mockResolvedValue([]),
    },
    systemSetting: {
      findFirst: jest.fn().mockResolvedValue({ value: 'Test Store' }),
    },
  };

  const mockFeatureFlags = {
    canUse: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    // Grant base + per-platform feed micros unless a test narrows it.
    mockFeatureFlags.canUse.mockReturnValue(true);
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        FeedService,
        ...(() => { const __p = attachSqlFake(mockPrisma); return [{ provide: PrismaService, useValue: __p }, { provide: DATABASE_SERVICE, useValue: __p }]; })(),
        { provide: FeatureFlagsService, useValue: mockFeatureFlags },
      ],
    }).compile();

    service = module.get(FeedService);
    prisma = module.get(PrismaService);
    featureFlags = module.get(FeatureFlagsService);
  });

  describe('validateToken', () => {
    it('should return config when valid token + active config + plan-enabled', async () => {
      mockPrisma.productFeedConfig.findFirst.mockResolvedValue(mockConfig);
      mockFeatureFlags.canUse.mockReturnValue(true);

      const result = await service.validateToken('valid-token', 'meta');

      expect(result.config).toBeDefined();
      expect(result.config.id).toBe('cfg-1');
      expect(result.tenantId).toBe('default');
      expect(mockPrisma.productFeedConfig.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ secureToken: 'valid-token', platform: 'meta', isActive: true }),
        }),
      );
    });

    it('should throw NotFoundException when token invalid', async () => {
      mockPrisma.productFeedConfig.findFirst.mockResolvedValue(null);

      await expect(service.validateToken('bad-token', 'meta')).rejects.toThrow(
        NotFoundException,
      );
      await expect(service.validateToken('bad-token', 'meta')).rejects.toThrow(
        'Feed not found',
      );
    });

    it('should throw NotFoundException when config inactive', async () => {
      mockPrisma.productFeedConfig.findFirst.mockResolvedValue(null);

      await expect(
        service.validateToken('valid-token', 'meta'),
      ).rejects.toThrow(NotFoundException);
    });

    it('should throw ForbiddenException when feature not included in the current plan', async () => {
      mockPrisma.productFeedConfig.findFirst.mockResolvedValue(mockConfig);
      mockFeatureFlags.canUse.mockReturnValue(false);

      await expect(
        service.validateToken('valid-token', 'meta'),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        service.validateToken('valid-token', 'meta'),
      ).rejects.toThrow('Feature is not included in the current plan');
    });
  });

  describe('listConfigs', () => {
    it('should return all feed configs ordered by platform', async () => {
      mockPrisma.productFeedConfig.findMany.mockResolvedValue([mockConfig]);

      const result = await service.listConfigs();

      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('cfg-1');
      expect(mockPrisma.productFeedConfig.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ orderBy: { platform: 'asc' } }),
      );
    });

    it('should return empty array when no configs exist', async () => {
      mockPrisma.productFeedConfig.findMany.mockResolvedValue([]);

      const result = await service.listConfigs();

      expect(result).toHaveLength(0);
    });
  });

  describe('createConfig', () => {
    it('should create config with random 64-char hex token', async () => {
      mockPrisma.productFeedConfig.findFirst.mockResolvedValue(null);
      mockPrisma.productFeedConfig.create.mockResolvedValue({
        ...mockConfig,
        secureToken: 'a'.repeat(64),
      });

      const result = await service.createConfig({ platform: 'google' });

      expect(result.secureToken).toBe('a'.repeat(64));
      expect(mockPrisma.productFeedConfig.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            platform: 'google',
            secureToken: expect.stringMatching(/^[a-f0-9]{64}$/),
          }),
        }),
      );
    });

    it('should throw BadRequestException if config for platform already exists', async () => {
      mockPrisma.productFeedConfig.findFirst.mockResolvedValue(mockConfig);

      await expect(service.createConfig({ platform: 'meta' })).rejects.toThrow(
        BadRequestException,
      );
      await expect(service.createConfig({ platform: 'meta' })).rejects.toThrow(
        'already exists',
      );
    });
  });

  describe('updateConfig', () => {
    it('should update config fields', async () => {
      const updated = { ...mockConfig, isActive: false };
      mockPrisma.productFeedConfig.update.mockResolvedValue(updated);

      const result = await service.updateConfig('cfg-1', { isActive: false });

      expect(result.isActive).toBe(false);
      expect(mockPrisma.productFeedConfig.update).toHaveBeenCalledWith({
        where: { id: 'cfg-1' },
        data: { isActive: false },
      });
    });

    it('should update multiple fields at once', async () => {
      const updated = {
        ...mockConfig,
        excludeOutOfStock: true,
        minPriceFilter: 500,
      };
      mockPrisma.productFeedConfig.update.mockResolvedValue(updated);

      const result = await service.updateConfig('cfg-1', {
        excludeOutOfStock: true,
        minPriceFilter: 500,
      });

      expect(result.excludeOutOfStock).toBe(true);
      expect(Number(result.minPriceFilter)).toBe(500);
      expect(mockPrisma.productFeedConfig.update).toHaveBeenCalledWith({
        where: { id: 'cfg-1' },
        data: { excludeOutOfStock: true, minPriceFilter: '500' },
      });
    });
  });

  describe('regenerateToken', () => {
    it('should generate new 64-char hex token and update', async () => {
      const updated = { ...mockConfig, secureToken: 'new-token-64-chars' };
      mockPrisma.productFeedConfig.update.mockResolvedValue(updated);

      const result = await service.regenerateToken('cfg-1');

      expect(result.secureToken).toMatch(/^[a-f0-9]{64}$/);
      expect(mockPrisma.productFeedConfig.update).toHaveBeenCalledWith({
        where: { id: 'cfg-1' },
        data: { secureToken: expect.stringMatching(/^[a-f0-9]{64}$/) },
      });
    });
  });

  describe('enrichProductsWithStock', () => {
    it('should set _availableStock=null for ALWAYS_IN_STOCK products', async () => {
      mockPrisma.physicalInventory.groupBy.mockResolvedValue([]);
      const products = [{
        id: 'p1',
        availabilityMode: 'ALWAYS_IN_STOCK',
        type: 'simple',
        managedStockQuantity: 0,
        reservedStock: 0,
        variants: [],
      }];

      await (service as any).enrichProductsWithStock(products);

      expect(products[0]._availableStock).toBeNull();
    });

    it('should set _availableStock=0 for ALWAYS_OUT_OF_STOCK', async () => {
      mockPrisma.physicalInventory.groupBy.mockResolvedValue([]);
      const products = [{
        id: 'p1',
        availabilityMode: 'ALWAYS_OUT_OF_STOCK',
        type: 'simple',
        managedStockQuantity: 100,
        reservedStock: 0,
        variants: [],
      }];

      await (service as any).enrichProductsWithStock(products);

      expect(products[0]._availableStock).toBe(0);
    });

    it('should compute MANAGED_STOCK as qty minus reserved', async () => {
      mockPrisma.physicalInventory.groupBy.mockResolvedValue([]);
      const products = [{
        id: 'p1',
        availabilityMode: 'MANAGED_STOCK',
        type: 'simple',
        managedStockQuantity: 50,
        reservedStock: 10,
        variants: [],
      }];

      await (service as any).enrichProductsWithStock(products);

      expect(products[0]._availableStock).toBe(40);
      // Managed mode must not pay a physical-inventory query at all.
      expect(mockPrisma.physicalInventory.groupBy).not.toHaveBeenCalled();
    });

    it('should handle variable products by summing variant stock', async () => {
      mockPrisma.physicalInventory.groupBy.mockResolvedValue([]);
      const products = [{
        id: 'p1',
        availabilityMode: 'MANAGED_STOCK',
        type: 'variable',
        managedStockQuantity: 0,
        reservedStock: 0,
        variants: [
          { id: 'v1', managedStockQuantity: 10, reservedStock: 2 },
          { id: 'v2', managedStockQuantity: 5, reservedStock: 0 },
        ],
      }];

      await (service as any).enrichProductsWithStock(products);

      expect(products[0]._availableStock).toBe(13); // Σ per-variant available: (10-2) + (5-0) — variant reservations count (the old 15 subtracted only the product-level reserve and double-counted v1's 2 reserved units)
      expect(products[0].variants[0]._availableStock).toBe(8); // 10-2
      expect(products[0].variants[1]._availableStock).toBe(5); // 5-0
    });

    it('should use PhysicalInventory for INVENTORY_CONTROLLED mode', async () => {
      mockPrisma.physicalInventory.groupBy.mockResolvedValue([
        { productId: 'p1', variantId: null, quantity: 30, reservedQuantity: 5, qty: '30', reserved: '5', totalQty: 30, totalReserved: 5, _sum: { quantity: 30, reservedQuantity: 5 } },
      ]);
      const products = [{
        id: 'p1',
        availabilityMode: 'INVENTORY_CONTROLLED',
        type: 'simple',
        managedStockQuantity: 0,
        reservedStock: 0,
        variants: [],
      }];

      await (service as any).enrichProductsWithStock(products);

      expect(products[0]._availableStock).toBe(25); // 30-5
    });
  });

  describe('generateFeed', () => {
    it('should log real IP and user-agent on feed access', async () => {
      mockPrisma.productFeedConfig.findFirst.mockResolvedValue(mockConfig);
      mockFeatureFlags.canUse.mockReturnValue(true);
      mockPrisma.product.findMany.mockResolvedValue([]);
      mockPrisma.physicalInventory.groupBy.mockResolvedValue([]);
      mockPrisma.productFeedLog.create.mockResolvedValue({});
      mockPrisma.productFeedConfig.update.mockResolvedValue(mockConfig);

      const mockReply = {
        raw: {
          setHeader: jest.fn(),
          write: jest.fn(),
          end: jest.fn(),
          on: jest.fn(),
          once: jest.fn(),
          emit: jest.fn(),
          removeListener: jest.fn(),
        },
      };

      await service.generateFeed(
        'abc', 'meta', mockReply, '203.0.113.42', 'TestBot/1.0',
      );

      expect(mockPrisma.productFeedLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            ipAddress: '203.0.113.42',
            userAgent: 'TestBot/1.0',
          }),
        }),
      );
    });
  });

  describe('mapToItemXml — production catalog identifier chain', () => {
    // Mirrors the production Meta Commerce Manager evidence for
    // "Classic Brown Winter Comfort Boot (CWB-1)": the variant item's
    // Content ID equals the variant SKU (CWB-1-44), and availability must
    // reflect actual inventory (out of stock when managedStockQuantity=0).
    it('emits variant.sku as g:id (Content ID parity with production catalog)', () => {
      const xml = (service as any).mapToItemXml({
        id: 'CWB-1-44',
        title: 'Classic Brown Winter Comfort Boot (CWB-1) - CWB-1-44',
        price: 3500,
        availability: 'out of stock',
        link: 'https://example.com/products/classic-brown-winter-comfort-boot-cwb-1?variant=42915600',
        imageLink: 'https://example.com/uploads/3d0afd49.jpg',
      }, 'meta');

      expect(xml).toContain('<g:id>CWB-1-44</g:id>');
      expect(xml).toContain('<g:availability>out of stock</g:availability>');
      expect(xml).toContain('<g:image_link>https://example.com/uploads/3d0afd49.jpg</g:image_link>');
      expect(xml).toContain('<g:link>https://example.com/products/classic-brown-winter-comfort-boot-cwb-1?variant=42915600</g:link>');
    });

    it('emits product.sku as g:id for simple products (no UUID leaking)', () => {
      const xml = (service as any).mapToItemXml({
        id: 'CWB-1',
        title: 'Classic Brown Winter Comfort Boot (CWB-1)',
        price: 3500,
        availability: 'in stock',
        link: 'https://example.com/products/classic-brown-winter-comfort-boot-cwb-1',
        imageLink: 'https://example.com/uploads/primary.jpg',
      }, 'meta');

      expect(xml).toContain('<g:id>CWB-1</g:id>');
      expect(xml).not.toMatch(/<g:id>[0-9a-f]{8}-/);
    });

    it('keeps out-of-stock when the variant has zero available stock', () => {
      const xml = (service as any).mapToItemXml({
        id: 'CWB-1-44',
        title: 'x',
        price: 3500,
        availability: 'out of stock',
        link: 'https://example.com/p',
        imageLink: 'https://example.com/i.jpg',
      }, 'meta');

      expect(xml).toContain('<g:availability>out of stock</g:availability>');
    });
  });

  describe('getLogs', () => {
    const mockLog = {
      id: 'log-1',
      tenantId: 'default',
      platform: 'meta',
      ipAddress: '0.0.0.0',
      userAgent: 'feed-generator',
      statusCode: 200,
      durationMs: 150,
      fetchedAt: new Date('2025-01-02'),
    };

    it('should return logs ordered by fetchedAt desc, limited to 100', async () => {
      mockPrisma.productFeedLog.findMany.mockResolvedValue([mockLog]);

      const result = await service.getLogs();

      expect(result).toHaveLength(1);
      expect(mockPrisma.productFeedLog.findMany).toHaveBeenCalledWith(expect.objectContaining({        where: {},
        orderBy: { fetchedAt: 'desc' },
        take: 100,}));
    });

    it('should filter by platform when provided', async () => {
      mockPrisma.productFeedLog.findMany.mockResolvedValue([mockLog]);

      const result = await service.getLogs('meta');

      expect(result).toHaveLength(1);
      expect(mockPrisma.productFeedLog.findMany).toHaveBeenCalledWith(expect.objectContaining({        where: { platform: 'meta' },
        orderBy: { fetchedAt: 'desc' },
        take: 100,}));
    });

    it('should return empty array when no logs exist', async () => {
      mockPrisma.productFeedLog.findMany.mockResolvedValue([]);

      const result = await service.getLogs();

      expect(result).toHaveLength(0);
    });
  });

  describe('per-platform feed micros (packaging slice C)', () => {
    const onlyMeta = (key: string) =>
      key === 'admin_product_feeds' || key === 'feed_meta';

    it('public generation is denied for a platform without its micro', async () => {
      mockPrisma.productFeedConfig.findFirst.mockResolvedValue({
        ...mockConfig,
        platform: 'tiktok',
      });
      mockFeatureFlags.canUse.mockImplementation(onlyMeta);
      await expect(service.validateToken('tok', 'tiktok')).rejects.toThrow(
        /feed_tiktok/,
      );
      mockPrisma.productFeedConfig.findFirst.mockResolvedValue(mockConfig);
      await expect(service.validateToken('tok', 'meta')).resolves.toBeDefined();
    });

    it('create/activate/regenerate/preview are denied per platform; deactivate stays allowed', async () => {
      mockFeatureFlags.canUse.mockImplementation(onlyMeta);
      await expect(service.createConfig({ platform: 'google' })).rejects.toThrow(
        /feed_google/,
      );
      mockPrisma.productFeedConfig.findFirst.mockResolvedValue({
        ...mockConfig,
        platform: 'google',
      });
      await expect(
        service.updateConfig('cfg-1', { isActive: true }),
      ).rejects.toThrow(/feed_google/);
      await expect(service.regenerateToken('cfg-1')).rejects.toThrow(
        /feed_google/,
      );
      await expect(service.previewFeed('cfg-1')).rejects.toThrow(/feed_google/);
      mockPrisma.productFeedConfig.update.mockResolvedValue({
        ...mockConfig,
        platform: 'google',
        isActive: false,
      });
      await expect(
        service.updateConfig('cfg-1', { isActive: false }),
      ).resolves.toMatchObject({ isActive: false });
    });
  });
});
