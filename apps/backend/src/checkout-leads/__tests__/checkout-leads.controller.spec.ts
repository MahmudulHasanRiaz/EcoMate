import { REQUIRES_FEATURE_KEY } from '@ecomate/feature-flags';
import { CheckoutLeadsController } from '../checkout-leads.controller';

describe('CheckoutLeadsController', () => {
  const adminMethods = [
    'findAll',
    'summary',
    'findOne',
    'updateStatus',
    'assign',
    'convert',
    'bulkAssign',
    'bulkStatus',
  ];

  const publicMethods = ['upsert'];

  describe('admin methods', () => {
    it.each(adminMethods)(
      'adds RequiresFeature(admin_checkout_leads) on %s',
      (method) => {
        const meta = Reflect.getMetadata(
          REQUIRES_FEATURE_KEY,
          CheckoutLeadsController.prototype[method],
        );
        expect(meta).toBe('admin_checkout_leads');
      },
    );
  });

  it('upsert forwards attribution/device to the service (landing parity)', async () => {
    const svc = { upsert: jest.fn().mockResolvedValue({ id: 'lead-1' }) };
    const controller = new CheckoutLeadsController(svc as any);
    const attribution = { utmSource: 'facebook', fbclid: 'abc' };
    const device = { deviceType: 'mobile', timezone: 'Asia/Dhaka' };
    await controller.upsert({
      phone: '01712345678',
      attribution,
      device,
    } as any);
    expect(svc.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ attribution, device }),
    );
  });

  describe('public methods', () => {
    it.each(publicMethods)('does not add RequiresFeature on %s', (method) => {
      const meta = Reflect.getMetadata(
        REQUIRES_FEATURE_KEY,
        CheckoutLeadsController.prototype[method],
      );
      expect(meta).toBeUndefined();
    });
  });
});
