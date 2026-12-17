/**
 * Public surface of the platform closure-flag system
 * (PLATFORM-INFRA-DESIGN §6). Converted modules check
 * `isEnabled(key)` once per operation and fall back to the Prisma
 * path on false.
 */
export {
  CLOSURE_REGISTRY,
  PLATFORM_CLOSURE_REGISTRY,
  closureOverrideEnvName,
} from './closure-flags.registry';
export type {
  ClosureDefinition,
  ClosureKey,
  PlatformClosureKey,
} from './closure-flags.registry';
export {
  ClosureFlagsService,
  UnknownClosureError,
} from './closure-flags.service';
export type {
  ClosureFlagSource,
  ClosureFlagState,
  ClosureFlagsOptions,
} from './closure-flags.service';
export {
  CLOSURE_FLAGS,
  ClosureFlagsModule,
  InjectClosureFlags,
  InjectPlatformClosureFlags,
  PLATFORM_CLOSURE_FLAGS,
} from './closure-flags.module';
