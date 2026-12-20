import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
import { DATABASE_SERVICE } from '../../database/database.module';
installTenantContext();
import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { PhysicalInventoryController } from '../physical-inventory.controller';
import { StockService } from '../../stock/stock.service';
import { PrismaService } from '../../prisma/prisma.service';
import { InventoryEnabledGuard } from '../../stock/inventory-enabled.guard';
import { CacheService } from '../../cache/cache.service';

const PRODUCT = 'prod-1';
const VARIANT = 'var-1';
const SHOWROOM = 'wh-showroom';

describe('PhysicalInventoryController — destructive adjustment guard', () => {
  let controller: PhysicalInventoryController;
  let prisma: {
    physicalInventory: { findMany: jest.Mock; findFirst: jest.Mock };
    product: { findFirst: jest.Mock };
    productVariant: { findFirst: jest.Mock };
    $queryRaw: jest.Mock;
    $transaction: jest.Mock;
  };
  let addPhysical: jest.Mock;

  const build = async (currentQty: number, reserved = 0) => {
    const piRow = { id: 'pi-1', productId: PRODUCT, variantId: VARIANT, warehouseId: SHOWROOM, quantity: currentQty, reservedQuantity: reserved };
    prisma.physicalInventory.findMany.mockResolvedValue([piRow]);
    prisma.physicalInventory.findFirst.mockResolvedValue(piRow);
    const module: TestingModule = await Test.createTestingModule({
      controllers: [PhysicalInventoryController],
      providers: [
        { provide: StockService, useValue: { addPhysical, deductCostingLotsForAdjustment: jest.fn(), createCostingLotForAdjustment: jest.fn() } },
        ...(() => { const __p = attachSqlFake(prisma); return [{ provide: PrismaService, useValue: __p }, { provide: DATABASE_SERVICE, useValue: __p }]; })(),
        { provide: CacheService, useValue: { del: jest.fn(), get: jest.fn(), set: jest.fn(), invalidateByPrefix: jest.fn() } },
        { provide: InventoryEnabledGuard, useValue: { canActivate: () => true } },
      ],
    })
      .overrideGuard(InventoryEnabledGuard)
      .useValue({ canActivate: () => true })
      .compile();
    controller = module.get(PhysicalInventoryController);
  };

  const user = { email: 'admin@ecomate.com' };

  beforeEach(() => {
    addPhysical = jest.fn().mockResolvedValue(undefined);
    prisma = {
      physicalInventory: { findMany: jest.fn(), findFirst: jest.fn(), update: jest.fn().mockResolvedValue({}), updateMany: jest.fn().mockResolvedValue({ count: 1 }), create: jest.fn().mockResolvedValue({}) },
      product: { findFirst: jest.fn().mockResolvedValue({ id: PRODUCT, type: 'variable', manageStock: true, availabilityMode: 'MANAGED_STOCK', stock: 100, reservedStock: 0 }), findMany: jest.fn().mockResolvedValue([{ id: PRODUCT, type: 'variable', manageStock: true, availabilityMode: 'MANAGED_STOCK', stock: 100, reservedStock: 0 }]), update: jest.fn().mockResolvedValue({}) },
      productVariant: { findFirst: jest.fn().mockResolvedValue({ id: VARIANT, productId: PRODUCT, stock: 100, reservedStock: 0 }), findMany: jest.fn().mockResolvedValue([{ id: VARIANT, productId: PRODUCT, stock: 100, reservedStock: 0 }]), update: jest.fn().mockResolvedValue({}) },
      warehouse: { findFirst: jest.fn().mockResolvedValue({ id: SHOWROOM, name: 'Showroom' }) },
      // Guard + write share one transaction; the fake runs the callback
      // against the same stub so both see identical state.
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
  });

  it('rejects a positive adjustment without unit cost as a 400, not a 404', async () => {
    await build(100);
    const err = await controller
      .adjust(
        {
          productId: PRODUCT,
          variantId: VARIANT,
          warehouseId: SHOWROOM,
          quantity: 5,
          reason: 'restock',
        } as any,
        user,
      )
      .then(() => null)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err).not.toBeInstanceOf(NotFoundException);
    expect((err as BadRequestException).message).toMatch(/unit cost/i);
    expect(addPhysical).not.toHaveBeenCalled();
  });

  it('blocks a single adjustment that would wipe >=90% of a location (46 of 46)', async () => {
    await build(46);
    await expect(
      controller.adjust(
        {
          productId: PRODUCT,
          variantId: VARIANT,
          warehouseId: SHOWROOM,
          quantity: -46,
          reason: 'restore',
        } as any,
        user,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(addPhysical).not.toHaveBeenCalled();
  });

  it('blocks a bulk adjust that would wipe a location without confirmation', async () => {
    await build(46);
    await expect(
      controller.bulkAdjust(
        {
          warehouseId: SHOWROOM,
          reason: 'restore',
          items: [{ productId: PRODUCT, variantId: VARIANT, quantity: -46 }],
        } as any,
        user,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(addPhysical).not.toHaveBeenCalled();
  });

  it('carries a stable DESTRUCTIVE_ADJUSTMENT code with the existing message unchanged', async () => {
    await build(46);
    // Nest passes an object response through as the HTTP body verbatim
    // (BaseExceptionFilter), so `code` lands at err.response.data.code.
    const err = await controller
      .adjust(
        {
          productId: PRODUCT,
          variantId: VARIANT,
          warehouseId: SHOWROOM,
          quantity: -46,
          reason: 'restore',
        } as any,
        user,
      )
      .then(() => null)
      .catch((e: unknown) => e as BadRequestException);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).getResponse()).toEqual({
      code: 'DESTRUCTIVE_ADJUSTMENT',
      message:
        'This adjustment would remove 46 of 46 available ' +
          'at this location (100%). ' +
          'Re-submit with confirmDestructive=true if this is intentional.',
    });
    expect(addPhysical).not.toHaveBeenCalled();
  });

  it('carries the code on the no-available-stock branch too', async () => {
    await build(10, 10);
    const err = await controller
      .adjust(
        {
          productId: PRODUCT,
          variantId: VARIANT,
          warehouseId: SHOWROOM,
          quantity: -1,
          reason: 'restore',
        } as any,
        user,
      )
      .then(() => null)
      .catch((e: unknown) => e as BadRequestException);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).getResponse()).toEqual({
      code: 'DESTRUCTIVE_ADJUSTMENT',
      message:
        'This adjustment would remove 1 from a location with no ' +
          'available stock (10 on hand, 10 reserved). ' +
          'Re-submit with confirmDestructive=true if this is intentional.',
    });
    expect(addPhysical).not.toHaveBeenCalled();
  });

  it('allows the same wipe when the caller explicitly confirms it', async () => {
    await build(46);
    await expect(
      controller.adjust(
        {
          productId: PRODUCT,
          variantId: VARIANT,
          warehouseId: SHOWROOM,
          quantity: -46,
          reason: 'damaged goods written off',
          confirmDestructive: true,
        } as any,
        user,
      ),
    ).resolves.toBeDefined();
    expect((prisma as any).__sqlCalls.some((c: any) => /UPDATE|INSERT/.test(c.sql))).toBe(true);
  });

  it('allows normal partial deductions and additions untouched', async () => {
    await build(100);
    await controller.adjust(
      {
        productId: PRODUCT,
        variantId: VARIANT,
        warehouseId: SHOWROOM,
        quantity: -5,
        reason: 'damaged',
      } as any,
      user,
    );
    expect((prisma as any).__sqlCalls.some((c: any) => /UPDATE|INSERT/.test(c.sql))).toBe(true);
  });

  it('treats reserved stock as unavailable when measuring the wipe', async () => {
    await build(100, 95); // 5 available, 95 reserved
    await expect(
      controller.adjust(
        {
          productId: PRODUCT,
          variantId: VARIANT,
          warehouseId: SHOWROOM,
          quantity: -5,
          reason: 'restore',
        } as any,
        user,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(addPhysical).not.toHaveBeenCalled();
  });

  it('blocks any removal when nothing is available (reserved >= on-hand)', async () => {
    await build(10, 10); // 0 available — a removal here is still a wipe
    await expect(
      controller.adjust(
        {
          productId: PRODUCT,
          variantId: VARIANT,
          warehouseId: SHOWROOM,
          quantity: -1,
          reason: 'restore',
        } as any,
        user,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(addPhysical).not.toHaveBeenCalled();
  });

  it('allows the reserved-only removal when explicitly confirmed', async () => {
    await build(10, 10);
    await expect(
      controller.adjust(
        {
          productId: PRODUCT,
          variantId: VARIANT,
          warehouseId: SHOWROOM,
          quantity: -1,
          reason: 'audit correction',
          confirmDestructive: true,
        } as any,
        user,
      ),
    ).resolves.toBeDefined();
    expect((prisma as any).__sqlCalls.some((c: any) => /UPDATE|INSERT/.test(c.sql))).toBe(true);
  });

  it('checks availability under a row lock inside the same transaction as the write', async () => {
    await build(100);
    await controller.adjust(
      {
        productId: PRODUCT,
        variantId: VARIANT,
        warehouseId: SHOWROOM,
        quantity: -10,
        reason: 'damaged',
      } as any,
      user,
    );
    // The guard's read happens inside $transaction and is preceded by a
    // FOR UPDATE lock on the location's rows (closes the TOCTOU window).
    expect((prisma as any).__sqlCalls.some((c: any) => /FOR UPDATE/i.test(c.sql))).toBe(true);
    expect((prisma as any).__sqlCalls.some((c: any) => /UPDATE|INSERT/.test(c.sql))).toBe(true);
  });
});
