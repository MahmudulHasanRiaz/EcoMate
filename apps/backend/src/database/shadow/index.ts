/**
 * DEC-27 shadow/soak harness (packet33-A), flag OFF, not wired into
 * any live module. Coordinator integrates: import ShadowModule into
 * the first shadowed feature module, add the proposed
 * DRIZZLE_SHADOW_* env pass-throughs (see shadow-config.ts), and call
 * runRead() from read closures with both path thunks. No registry
 * entry is needed — shadow state keys off existing ClosureKeys.
 */
export {
  canonicalize,
  compareResults,
  hashCanonical,
  hashIdentifier,
} from './shadow-compare';
export type {
  CompareOptions,
  CompareResult,
  DiffKind,
  ShadowDiffEntry,
} from './shadow-compare';
export {
  isShadowConfiguredFor,
  parseShadowConfig,
  shadowCohortEnvName,
  shadowOverrideEnvName,
  shadowSampleRateEnvName,
} from './shadow-config';
export type {
  ShadowClosureConfig,
  ShadowConfig,
  ShadowConfigOptions,
} from './shadow-config';
export { ShadowMetrics, soakVerdict } from './shadow-metrics';
export type {
  ClosureShadowSnapshot,
  LatencySnapshot,
  SoakThresholds,
  SoakVerdict,
} from './shadow-metrics';
export { ShadowCompareService } from './shadow.service';
export type {
  KillSwitchState,
  ShadowDiffEvent,
  ShadowRunOptions,
  ShadowServiceOptions,
} from './shadow.service';
export { SHADOW_COMPARE, ShadowModule } from './shadow.module';
export {
  SHADOW_COMPANIONS,
  allShadowCompanionEnvNames,
  assertDualReadEligible,
  renderComposeCompanions,
  renderEnvExampleCompanions,
  renderPortainerCompanions,
  shadowCompanionEnvNames,
  shadowCompanionFor,
} from './shadow-companions';
export type {
  PortainerEnvEntry,
  ShadowCompanion,
  ShadowCompanionClass,
  ShadowCompanionMode,
} from './shadow-companions';
