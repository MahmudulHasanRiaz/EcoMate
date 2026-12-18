import { FEATURE_KEY, REQUIRES_FEATURE_KEY } from '@ecomate/feature-flags';
import { FinancialPeriodsController } from '../financial-periods.controller';

function handlerFeature(method: string) {
  return Reflect.getMetadata(
    FEATURE_KEY,
    (FinancialPeriodsController.prototype as any)[method],
  ) as { feature: string; dependencies: string[] } | undefined;
}

describe('FinancialPeriodsController', () => {
  it('has RequiresFeature(admin_accounting) class metadata (parent)', () => {
    const featureKey = Reflect.getMetadata(
      REQUIRES_FEATURE_KEY,
      FinancialPeriodsController,
    );
    expect(featureKey).toBe('admin_accounting');
  });

  it.each(['create', 'closePeriod', 'openPeriod'])(
    'period edit %s requires admin_financial_periods + admin_accounting',
    (method) => {
      const meta = handlerFeature(method);
      expect(meta?.feature).toBe('admin_financial_periods');
      expect(meta?.dependencies).toContain('admin_accounting');
    },
  );

  it.each(['findAll', 'findOne'])(
    'period read %s stays under the class-level admin_accounting gate only',
    (method) => {
      // No handler override: journal/report period pickers must keep
      // working for a tenant with accounting but no financial-periods
      // add-on.
      expect(handlerFeature(method)).toBeUndefined();
    },
  );
});
