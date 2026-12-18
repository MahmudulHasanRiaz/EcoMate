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

    // Handler AND class metadata both apply: a method-level feature is
    // an additional gate on top of the controller's class gate, never a
    // replacement for it. getAllAndOverride dropped the class gate
    // whenever a handler carried its own @RequiresFeature without
    // re-stating the class feature as a dependency; getAllAndMerge is
    // not usable here either (it shallow-merges the metadata objects,
    // so the handler's `feature` would overwrite the class's). Read
    // both targets with getAll and enforce the union, de-duplicated —
    // existing handlers that re-state the class feature are unaffected.
    const featureMetas =
      this.reflector.getAll<Array<{ feature: string; dependencies: string[] } | undefined>>(FEATURE_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) ?? [];
    const requiredFeatures = [
      ...new Set(
        featureMetas.flatMap((meta) =>
          meta ? [meta.feature, ...(meta.dependencies ?? [])] : [],
        ),
      ),
    ];
    if (requiredFeatures.length === 0) return true;

    for (const required of requiredFeatures) {
      if (!this.featureFlags.canUse(required)) {
        throw new ForbiddenException({ statusCode: 403, code: 'FEATURE_NOT_INCLUDED', feature: required, message: `Feature "${required}" is not included in your plan` });
      }
    }

    return true;
  }
}
