import { Injectable } from '@nestjs/common';
import { DEPENDENCY_MAP } from '@ecomate/shared-types';

/**
 * In-process feature set used by the package-level @RequiresFeature guard.
 *
 * The tenant runtime overrides this provider with TenantFeatureFlagsService,
 * which reads the platform entitlement snapshot. This class stays as the DI
 * token + a dependency-free default for package tests and standalone use.
 */
@Injectable()
export class FeatureFlagsService {
  private activeFeatures: Set<string> = new Set();

  canUse(featureKey: string): boolean {
    return this.canUseWithAncestors(featureKey, new Set());
  }

  /**
   * A child feature is usable only when the feature itself AND every
   * catalogue prerequisite (DEPENDENCY_MAP, transitively) are held.
   * The flat check this replaces let a child granted without its
   * parent (e.g. admin_inventory_valuation without admin_inventory)
   * pass every gate that named only the child. '*' satisfies all.
   * Unknown keys declare no prerequisites and stay flat.
   */
  private canUseWithAncestors(featureKey: string, path: Set<string>): boolean {
    // '*' never satisfies explicit-only keys (store_migration).
    if (this.activeFeatures.has('*') && featureKey !== 'store_migration')
      return true;
    if (!this.activeFeatures.has(featureKey)) return false;
    if (path.has(featureKey)) return false; // dependency cycle: fail closed
    const nextPath = new Set(path).add(featureKey);
    return (DEPENDENCY_MAP[featureKey] ?? []).every((dep) =>
      this.canUseWithAncestors(dep, nextPath),
    );
  }

  getActiveFeatures(): string[] {
    // Report only usable features: an orphaned child (parent missing)
    // must not show as active while canUse denies it.
    return Array.from(this.activeFeatures).filter((feature) =>
      this.canUse(feature),
    );
  }

  setFeatures(features: string[]) {
    this.activeFeatures = new Set(features);
  }

  validateDependencies(features: string[]): string[] {
    if (features.includes('*')) return [...features];
    let changed = true;
    let result = [...features];

    while (changed) {
      changed = false;
      const currentSet = new Set(result);
      result = result.filter(f => {
        const deps = DEPENDENCY_MAP[f];
        if (!deps || deps.length === 0) return true;
        const allMet = deps.every(d => currentSet.has(d));
        if (!allMet) changed = true;
        return allMet;
      });
    }

    return result;
  }

  initialize(features: string[]) {
    const validated = this.validateDependencies(features);
    this.setFeatures(validated);
    return validated;
  }
}
