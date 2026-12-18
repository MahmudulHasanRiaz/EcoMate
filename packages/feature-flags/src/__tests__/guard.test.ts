import { describe, it, expect, vi } from 'vitest';
import { ForbiddenException } from '@nestjs/common';
import { FeatureGuard } from '../guard';
import { FeatureFlagsService } from '../feature-flags.service';

type FeatureMeta = { feature: string; dependencies: string[] };

// Nest's Reflector.getAll returns one entry per target (handler first,
// then class), with undefined where no metadata is set.
function createMockReflector(handlerMeta?: FeatureMeta, classMeta?: FeatureMeta) {
  return {
    getAll: vi.fn().mockReturnValue([handlerMeta, classMeta]),
    get: vi.fn(),
    getAllAndOverride: vi.fn(),
    getAllAndMerge: vi.fn(),
  };
}

function createMockModuleRef(featureFlags: FeatureFlagsService) {
  return {
    get: vi.fn().mockReturnValue(featureFlags),
    introspect: vi.fn(),
    register: vi.fn(),
    resolve: vi.fn(),
    create: vi.fn(),
    isGlobal: vi.fn(),
    getOptimal: vi.fn(),
    getCached: vi.fn(),
    getImports: vi.fn(),
    getProviders: vi.fn(),
    getExports: vi.fn(),
    getControllers: vi.fn(),
    getConfig: vi.fn(),
    getGlobalProviders: vi.fn(),
  };
}

function createMockContext() {
  return {
    switchToHttp: vi.fn(),
    getHandler: vi.fn(),
    getClass: vi.fn(),
    getArgs: vi.fn(),
    getArgByIndex: vi.fn(),
    getType: vi.fn(),
  } as any;
}

describe('FeatureGuard', () => {
  it('allows when no feature metadata is set', () => {
    const reflector = createMockReflector(undefined);
    const flags = new FeatureFlagsService();
    const guard = new FeatureGuard(reflector as any, createMockModuleRef(flags) as any);
    expect(guard.canActivate(createMockContext())).toBe(true);
  });

  it('denies when feature is not in active set', () => {
    const reflector = createMockReflector({ feature: 'premium_feature', dependencies: [] });
    const flags = new FeatureFlagsService();
    flags.setFeatures(['admin_products']);
    const guard = new FeatureGuard(reflector as any, createMockModuleRef(flags) as any);
    expect(() => guard.canActivate(createMockContext())).toThrow(ForbiddenException);
  });

  it('denies when a dependency is missing even if the feature is present', () => {
    const reflector = createMockReflector({ feature: 'admin_inventory_valuation', dependencies: ['admin_inventory'] });
    const flags = new FeatureFlagsService();
    flags.setFeatures(['admin_inventory_valuation']);
    const guard = new FeatureGuard(reflector as any, createMockModuleRef(flags) as any);
    expect(() => guard.canActivate(createMockContext())).toThrow(ForbiddenException);
  });

  it('allows when feature and dependencies are in active set', () => {
    const reflector = createMockReflector({ feature: 'admin_inventory_valuation', dependencies: ['admin_inventory'] });
    const flags = new FeatureFlagsService();
    flags.setFeatures(['admin_inventory_valuation', 'admin_inventory', 'admin_products']);
    const guard = new FeatureGuard(reflector as any, createMockModuleRef(flags) as any);
    expect(guard.canActivate(createMockContext())).toBe(true);
  });

  it('allows when feature is in active set', () => {
    const reflector = createMockReflector({ feature: 'admin_products', dependencies: [] });
    const flags = new FeatureFlagsService();
    flags.setFeatures(['admin_products']);
    const guard = new FeatureGuard(reflector as any, createMockModuleRef(flags) as any);
    expect(guard.canActivate(createMockContext())).toBe(true);
  });

  it('handler feature does not drop the class gate when it does not re-state it', () => {
    const reflector = createMockReflector(
      { feature: 'admin_inventory_valuation', dependencies: [] },
      { feature: 'admin_inventory', dependencies: [] },
    );
    const flags = new FeatureFlagsService();
    // Child held, class-gate parent (and its own parent) missing.
    flags.setFeatures(['admin_inventory_valuation']);
    const guard = new FeatureGuard(reflector as any, createMockModuleRef(flags) as any);
    expect(() => guard.canActivate(createMockContext())).toThrow(ForbiddenException);
  });

  it('allows handler + class gates when both are held (no re-statement needed)', () => {
    const reflector = createMockReflector(
      { feature: 'admin_inventory_valuation', dependencies: [] },
      { feature: 'admin_inventory', dependencies: [] },
    );
    const flags = new FeatureFlagsService();
    flags.setFeatures(['admin_inventory_valuation', 'admin_inventory', 'admin_products']);
    const guard = new FeatureGuard(reflector as any, createMockModuleRef(flags) as any);
    expect(guard.canActivate(createMockContext())).toBe(true);
  });

  it('enforces the class gate when the handler carries no feature', () => {
    const reflector = createMockReflector(undefined, {
      feature: 'admin_inventory',
      dependencies: [],
    });
    const flags = new FeatureFlagsService();
    flags.setFeatures(['admin_products']);
    const guard = new FeatureGuard(reflector as any, createMockModuleRef(flags) as any);
    expect(() => guard.canActivate(createMockContext())).toThrow(ForbiddenException);
  });

  it('de-duplicates a handler that re-states the class feature as a dependency', () => {
    const reflector = createMockReflector(
      { feature: 'courier_steadfast', dependencies: ['admin_courier'] },
      { feature: 'admin_courier', dependencies: [] },
    );
    const flags = new FeatureFlagsService();
    flags.setFeatures(['courier_steadfast', 'admin_courier', 'admin_orders', 'admin_products']);
    const guard = new FeatureGuard(reflector as any, createMockModuleRef(flags) as any);
    expect(guard.canActivate(createMockContext())).toBe(true);
  });
});
