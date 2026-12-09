import { Injectable, CanActivate, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector, ModuleRef } from '@nestjs/core';
import { FEATURE_KEY } from './decorator';
import { FeatureFlagsService } from './feature-flags.service';

@Injectable()
export class FeatureGuard implements CanActivate {
  private featureFlags!: FeatureFlagsService;

  constructor(
    private reflector: Reflector,
    private moduleRef: ModuleRef,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    if (!this.featureFlags) {
      this.featureFlags = this.moduleRef.get(FeatureFlagsService, { strict: false });
    }

    const featureMeta = this.reflector.getAllAndOverride<{ feature: string; dependencies: string[] }>(FEATURE_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!featureMeta) return true;

    // Handler metadata overrides class metadata (getAllAndOverride), so
    // a method-level feature must re-state its parent as a dependency —
    // e.g. @RequiresFeature('admin_inventory_valuation',
    // 'admin_inventory') on a controller class-gated by admin_inventory.
    // Dependencies were previously ignored, which silently dropped the
    // parent check on such overrides; enforce them here. Callers that
    // pass no dependencies are unaffected.
    for (const required of [featureMeta.feature, ...(featureMeta.dependencies ?? [])]) {
      if (!this.featureFlags.canUse(required)) {
        throw new ForbiddenException({ statusCode: 403, code: 'FEATURE_NOT_INCLUDED', feature: required, message: `Feature "${required}" is not included in your plan` });
      }
    }

    return true;
  }
}
