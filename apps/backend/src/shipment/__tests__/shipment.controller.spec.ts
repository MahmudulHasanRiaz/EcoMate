import { REQUIRES_FEATURE_KEY } from '@ecomate/feature-flags';
import { ShipmentController } from '../shipment.controller';

describe('ShipmentController', () => {
  it('is not feature-gated (shipments are core)', () => {
    const featureKey = Reflect.getMetadata(
      REQUIRES_FEATURE_KEY,
      ShipmentController,
    );
    expect(featureKey).toBeUndefined();
  });
});
