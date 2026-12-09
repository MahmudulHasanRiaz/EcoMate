import { FEATURE_KEY, REQUIRES_FEATURE_KEY } from '@ecomate/feature-flags';
import { REQUIRES_LIMIT_KEY } from '../../entitlements/requires-limit.decorator';
import { WarehousesController } from '../warehouses.controller';

const WRITE_METHODS = [
  'create',
  'update',
  'remove',
  'createBinLocation',
  'updateBinLocation',
  'deleteBinLocation',
  'createZone',
  'updateZone',
  'deleteZone',
  'createRack',
  'updateRack',
  'deleteRack',
  'createShelf',
  'updateShelf',
  'deleteShelf',
] as const;

const READ_METHODS = [
  'findAll',
  'findAllBinLocations',
  'findOne',
  'listBinLocations',
  'listZones',
  'listRacks',
  'listShelves',
] as const;

function handler(method: string) {
  return (WarehousesController.prototype as any)[method];
}

describe('WarehousesController feature + limit gates', () => {
  it.each(WRITE_METHODS)(
    '%s requires admin_warehouses (with admin_inventory dependency)',
    (method) => {
      expect(Reflect.getMetadata(REQUIRES_FEATURE_KEY, handler(method))).toBe(
        'admin_warehouses',
      );
      expect(Reflect.getMetadata(FEATURE_KEY, handler(method))).toEqual({
        feature: 'admin_warehouses',
        dependencies: ['admin_inventory'],
      });
    },
  );

  it.each(READ_METHODS)(
    '%s stays ungated (operational read for POS/packing/orders)',
    (method) => {
      expect(
        Reflect.getMetadata(REQUIRES_FEATURE_KEY, handler(method)),
      ).toBeUndefined();
      expect(
        Reflect.getMetadata(REQUIRES_LIMIT_KEY, handler(method)),
      ).toBeUndefined();
    },
  );

  it('create carries the warehouses count limit', () => {
    expect(Reflect.getMetadata(REQUIRES_LIMIT_KEY, handler('create'))).toEqual(
      { key: 'warehouses', amount: 1 },
    );
  });

  it.each(WRITE_METHODS.filter((m) => m !== 'create'))(
    '%s carries no count limit (only creation is capped)',
    (method) => {
      expect(
        Reflect.getMetadata(REQUIRES_LIMIT_KEY, handler(method)),
      ).toBeUndefined();
    },
  );
});
