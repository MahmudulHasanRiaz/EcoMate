import { FEATURE_KEY, REQUIRES_FEATURE_KEY } from '@ecomate/feature-flags';
import { InventoryController } from '../inventory.controller';

describe('InventoryController', () => {
  it('has RequiresFeature(admin_inventory) metadata', () => {
    const featureKey = Reflect.getMetadata(
      REQUIRES_FEATURE_KEY,
      InventoryController,
    );
    expect(featureKey).toBe('admin_inventory');
  });

  it.each(['valuation', 'managedStockValue'])(
    '%s requires admin_inventory_valuation (with admin_inventory dependency)',
    (method) => {
      const handler = (InventoryController.prototype as any)[method];
      expect(Reflect.getMetadata(REQUIRES_FEATURE_KEY, handler)).toBe(
        'admin_inventory_valuation',
      );
      expect(Reflect.getMetadata(FEATURE_KEY, handler)).toEqual({
        feature: 'admin_inventory_valuation',
        dependencies: ['admin_inventory'],
      });
    },
  );

  describe('list pagination guard (unbounded perPage)', () => {
    const service = {
      logs: jest.fn(),
      listTransfers: jest.fn(),
      stockOverview: jest.fn(),
      getLedger: jest.fn(),
    };
    const controller = new InventoryController(
      service as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    beforeEach(() => jest.clearAllMocks());

    it('caps perPage at 100 on transfers', async () => {
      await controller.transfers(undefined, '100000');
      expect(service.listTransfers).toHaveBeenCalledWith(1, 100, undefined, undefined);
    });

    it('caps perPage at 100 on logs and stock-overview', async () => {
      await controller.logs(undefined, '5000');
      expect(service.logs).toHaveBeenCalledWith(1, 100, undefined, undefined, undefined, undefined);

      await controller.stockOverview(undefined, '5000', undefined, undefined, undefined, 'x', 'y');
      expect(service.stockOverview).toHaveBeenCalledWith(
        expect.objectContaining({ page: 1, perPage: 100 }),
      );
    });

    it('falls back to defaults on garbage input instead of passing NaN through', async () => {
      await controller.transfers('not-a-number', 'abc');
      expect(service.listTransfers).toHaveBeenCalledWith(1, 20, undefined, undefined);
    });

    it('keeps normal page sizes untouched', async () => {
      await controller.transfers('3', '50');
      expect(service.listTransfers).toHaveBeenCalledWith(3, 50, undefined, undefined);
    });

    it('caps ledger perPage at 100 (it used to skip the clamp entirely)', async () => {
      await controller.getLedger({ perPage: 100000 } as any);
      expect(service.getLedger).toHaveBeenCalledWith(
        expect.objectContaining({ perPage: 100 }),
      );
    });

    it('keeps the ledger default page size at 50 and normal sizes untouched', async () => {
      await controller.getLedger({} as any);
      expect(service.getLedger).toHaveBeenCalledWith(
        expect.objectContaining({ perPage: 50 }),
      );

      await controller.getLedger({ perPage: 25 } as any);
      expect(service.getLedger).toHaveBeenCalledWith(
        expect.objectContaining({ perPage: 25 }),
      );
    });
  });
});

describe('Advanced Inventory gating', () => {
  const { PhysicalInventoryController } = require('../physical-inventory.controller');
  it('physical controller requires admin_advanced_inventory (+admin_inventory)', () => {
    expect(Reflect.getMetadata(REQUIRES_FEATURE_KEY, PhysicalInventoryController)).toBe('admin_advanced_inventory');
    expect(Reflect.getMetadata(FEATURE_KEY, PhysicalInventoryController)).toEqual({
      feature: 'admin_advanced_inventory', dependencies: ['admin_inventory'],
    });
  });
  it.each(['physicalReplenishment','transfers','productLookup','transfer','transferRequests','approveTransferRequest','rejectTransferRequest','reconcile','reconcileApply','reconcileFixAll','q8Settle'])(
    '%s requires admin_advanced_inventory', (method) => {
      const handler = (InventoryController.prototype as any)[method];
      expect(Reflect.getMetadata(REQUIRES_FEATURE_KEY, handler)).toBe('admin_advanced_inventory');
    });
  it.each(['lowStock','logs','stockOverview','adjust','bulkAdjust','getLedger'])(
    '%s stays managed-stock base (no handler feature override)', (method) => {
      const handler = (InventoryController.prototype as any)[method];
      expect(Reflect.getMetadata(REQUIRES_FEATURE_KEY, handler)).toBeUndefined();
    });
});
