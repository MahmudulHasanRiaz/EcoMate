import { REQUIRES_FEATURE_KEY } from '@ecomate/feature-flags';
import { ImportController } from '../import.controller';

describe('ImportController', () => {
  it('gates product import and order import separately (no admin_import)', () => {
    expect(
      Reflect.getMetadata(REQUIRES_FEATURE_KEY, ImportController),
    ).toBeUndefined();
    expect(
      Reflect.getMetadata(
        REQUIRES_FEATURE_KEY,
        ImportController.prototype.importProducts,
      ),
    ).toBe('admin_import_products');
    expect(
      Reflect.getMetadata(
        REQUIRES_FEATURE_KEY,
        ImportController.prototype.importOrders,
      ),
    ).toBe('admin_order_import');
  });
});
