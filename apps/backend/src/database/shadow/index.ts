/**
 * DEC-27 shadow/soak harness (packet33-A), flag OFF. Packet39-C
 * applied the 31-closure companions (93 env names, empty/OFF) to
 * compose/.env.example/portainer and wired the first soak candidate
 * (departments.reads, dual-read) through runRead(); money/stock
 * closures are readback-only via runReadback() and can never be
 * dual-executed. No registry entry is needed — shadow state keys
 * off existing ClosureKeys.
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
  ShadowReadbackOptions,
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
