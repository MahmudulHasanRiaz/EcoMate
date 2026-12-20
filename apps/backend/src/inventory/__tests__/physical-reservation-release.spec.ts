import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
import { DATABASE_SERVICE } from '../../database/database.module';
installTenantContext();
import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { PhysicalInventoryController } from '../physical-inventory.controller';
import { StockService } from '../../stock/stock.service';
import { PrismaService } from '../../prisma/prisma.service';
import { CacheService } from '../../cache/cache.service';
import { InventoryEnabledGuard } from '../../stock/inventory-enabled.guard';

/**
 * DELETE /inventory/physical/reservations/:id must stamp the ACTING user on
 * every release leg (2026-11-03): the managed legs hard-coded 'system' and
 * the physical leg stamped nobody, so a manual release was untraceable.
 */
describe('PhysicalInventoryController — reservation release actor', () => {
  let controller: PhysicalInventoryController;
  let stockService: {
    getPhysicalRecord: jest.Mock;
    releasePhysical: jest.Mock;
    operate: jest.Mock;
  };
  let prisma: any;

  const user = { email: 'staff@ecomate.com' };

  beforeEach(async () => {
    stockService = {
      getPhysicalRecord: jest.fn().mockResolvedValue(null),
      releasePhysical: jest.fn().mockResolvedValue(undefined),
      operate: jest.fn().mockResolvedValue(undefined),
    };
    prisma = {
      physicalInventory: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      product: {
        findFirst: jest.fn().mockResolvedValue({ id: 'p-1', type: 'simple', manageStock: true, availabilityMode: 'MANAGED_STOCK', stock: 20, managedStockQuantity: 20, reservedStock: 5 }),
        findMany: jest.fn().mockResolvedValue([{ id: 'p-1', type: 'simple', manageStock: true, availabilityMode: 'MANAGED_STOCK', stock: 20, managedStockQuantity: 20, reservedStock: 5 }]),
        update: jest.fn().mockResolvedValue({}),
      },
      productVariant: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]), update: jest.fn().mockResolvedValue({}) },
      warehouse: { findFirst: jest.fn().mockResolvedValue({ id: 'wh-1', name: 'Main' }) },
      orderItem: {
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue({}),
      },
      orderItemComboComponent: {
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue({}),
      },
      // Run the callback against the same stub so tx.* resolves.
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [PhysicalInventoryController],
      providers: [
        { provide: StockService, useValue: stockService },
        ...(() => { const __p = attachSqlFake(prisma); return [{ provide: PrismaService, useValue: __p }, { provide: DATABASE_SERVICE, useValue: __p }]; })(),
        { provide: CacheService, useValue: { invalidateByPrefix: jest.fn() } },
        { provide: InventoryEnabledGuard, useValue: { canActivate: () => true } },
      ],
    })
      .overrideGuard(InventoryEnabledGuard)
      .useValue({ canActivate: () => true })
      .compile();
    controller = module.get(PhysicalInventoryController);
  });

  it('stamps the acting user on the physical release leg', async () => {
    prisma.physicalInventory.findFirst.mockResolvedValue({
      id: 'rec-1', productId: 'p-1', variantId: null,
      warehouseId: 'wh-1', quantity: 10, reservedQuantity: 4,
    });
    prisma.physicalInventory.findMany.mockResolvedValue([{
      id: 'rec-1', productId: 'p-1', variantId: null,
      warehouseId: 'wh-1', quantity: 10, reservedQuantity: 4,
    }]);

    await controller.releaseReservation('rec-1', user);

    expect(prisma.__sqlCalls.some((c: any) => c.params.includes('staff@ecomate.com'))).toBe(true);
  });

  it('stamps the acting user on the managed OrderItem release leg', async () => {
    prisma.orderItem.findFirst.mockResolvedValue({
      id: 'oi-1',
      productId: 'p-1',
      variantId: null,
      quantity: 2,
      managedStockReserved: true,
      displayId: 'ORD-1', order: { displayId: 'ORD-1' },
    });

    await controller.releaseReservation('oi-1', user);

    expect(prisma.__sqlCalls.some((c: any) => c.params.includes('staff@ecomate.com') && c.params.includes('CANCEL_RELEASE'))).toBe(true);
  });

  it('stamps the acting user on the combo-component release leg', async () => {
    prisma.orderItemComboComponent.findFirst.mockResolvedValue({
      id: 'cc-1',
      productId: 'p-1',
      variantId: null,
      totalQuantity: 3,
      managedStockReserved: true,
      displayId: 'ORD-2', orderItem: { order: { displayId: 'ORD-2' } },
    });

    await controller.releaseReservation('cc-1', user);

    expect(prisma.__sqlCalls.some((c: any) => c.params.includes('staff@ecomate.com') && c.params.includes('CANCEL_RELEASE'))).toBe(true);
  });

  it('still 404s when no reservation exists in any leg', async () => {
    await expect(controller.releaseReservation('nope', user)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(stockService.releasePhysical).not.toHaveBeenCalled();
    expect(stockService.operate).not.toHaveBeenCalled();
  });
});
