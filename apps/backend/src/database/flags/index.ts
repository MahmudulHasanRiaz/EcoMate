/**
 * Public surface of the closure-flag system (PLAN-v3 §9.8, DEC-28).
 * Converted modules check `isClosureEnabled(key, tenantId)` once per
 * operation and fall back to the Prisma path on false.
 */
export {
  CLOSURE_REGISTRY,
  closureCohortEnvName,
  closureOverrideEnvName,
} from './closure-flags.registry';
export type {
  ClosureDefinition,
  ClosureKey,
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
} from './closure-flags.module';
