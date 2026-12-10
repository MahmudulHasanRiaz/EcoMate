import { FEATURE_KEY } from '@ecomate/feature-flags';
import { REQUIRES_LIMIT_KEY } from '../../entitlements/requires-limit.decorator';
import { PosOrdersController } from '../../pos/pos-orders.controller';
import { SessionsController } from '../../pos/sessions.controller';
import { PosAnalyticsController } from '../../pos-analytics/pos-analytics.controller';
import { DispatchController } from '../../dispatch/dispatch.controller';
import { ReviewsController } from '../../reviews/reviews.controller';
import { OrdersController } from '../../orders/orders.controller';
import { HrSelfServiceController } from '../../hr-self-service/hr-self-service.controller';
import { LandingPagesController } from '../../landing-pages/landing-pages.controller';
import { BkashPgwController } from '../../gateways/bkash-pgw.controller';

/**
 * Backend feature-gate fixes: surfaces that were reachable without the
 * plan entitlement now carry @RequiresFeature (class or handler).
 * Handler metadata overrides class metadata in FeatureGuard, so
 * handler-level gates must re-state their parent as a dependency.
 */
function classFeature(controller: any) {
  return Reflect.getMetadata(FEATURE_KEY, controller) as
    | { feature: string; dependencies: string[] }
    | undefined;
}
function handlerFeature(controller: any, method: string) {
  return Reflect.getMetadata(FEATURE_KEY, controller.prototype[method]) as
    | { feature: string; dependencies: string[] }
    | undefined;
}

describe('feature gate fixes', () => {
  it('POS routes require pos_system', () => {
    expect(classFeature(PosOrdersController)?.feature).toBe('pos_system');
    expect(classFeature(SessionsController)?.feature).toBe('pos_system');
    expect(classFeature(PosAnalyticsController)?.feature).toBe('pos_system');
  });

  it('dispatch requires admin_dispatch', () => {
    expect(classFeature(DispatchController)?.feature).toBe('admin_dispatch');
  });

  it('public and admin reviews require storefront_reviews', () => {
    for (const method of ['findByProduct', 'create', 'findLatest']) {
      expect(handlerFeature(ReviewsController, method)?.feature).toBe(
        'storefront_reviews',
      );
    }
    const admin = handlerFeature(ReviewsController, 'findAll');
    expect(admin?.feature).toBe('storefront_reviews');
  });

  it('guest order tracking requires storefront_order_tracking', () => {
    for (const method of [
      'findByPhone',
      'findByDisplayId',
      'findByViewToken',
      'findByReference',
    ]) {
      expect(handlerFeature(OrdersController, method)?.feature).toBe(
        'storefront_order_tracking',
      );
    }
  });

  it('HR self-service requires admin_hr; money routes also admin_payroll', () => {
    expect(classFeature(HrSelfServiceController)?.feature).toBe('admin_hr');
    for (const method of [
      'getSalary',
      'getPayslips',
      'getPayslipPayments',
      'getPayslip',
      'getCommissions',
      'getEarnings',
      'getDeductions',
    ]) {
      const meta = handlerFeature(HrSelfServiceController, method);
      expect(meta?.feature).toBe('admin_payroll');
      expect(meta?.dependencies).toContain('admin_hr');
    }
    // Non-money self-service stays under the class-level admin_hr gate.
    expect(handlerFeature(HrSelfServiceController, 'getProfile')).toBeUndefined();
    expect(handlerFeature(HrSelfServiceController, 'checkInSelf')).toBeUndefined();
  });

  it('landing page creation enforces the landing_pages limit', () => {
    const meta = Reflect.getMetadata(
      REQUIRES_LIMIT_KEY,
      LandingPagesController.prototype.create,
    );
    expect(meta).toEqual({ key: 'landing_pages', amount: 1 });
    expect(handlerFeature(LandingPagesController, 'create')?.feature).toBe(
      'admin_landing_pages',
    );
  });

  it('bKash PGW initiation requires gateway_bkash (callback stays open)', () => {
    expect(handlerFeature(BkashPgwController, 'create')?.feature).toBe(
      'gateway_bkash',
    );
    expect(handlerFeature(BkashPgwController, 'callback')).toBeUndefined();
  });
});
