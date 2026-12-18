/**
 * DEC-27 shadow/soak harness (packet33-A), flag OFF. Packet39-C
 * applied the companions (92 closures / 276 env names after
 * packet51-G finance/ops tranche; surfaces carry 258 empty/OFF,
 * +18 pending packet51 coordinator append) to
 * compose/.env.example/portainer and wired the first soak candidate
 * (departments.reads, dual-read) through runRead(); money/stock
 * closures are readback-only via runReadback() and can never be
 * dual-executed. No registry entry is needed — shadow state keys
 * off existing ClosureKeys.
 */
export {
  canonicalize,
  compareCanonicalPrisma,
  compareResults,
  hashCanonical,
  hashIdentifier,
} from './shadow-compare';
export type {
  Canonical,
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
export { ShadowCompareService, shadowReadOrNull } from './shadow.service';
export type {
  KillSwitchState,
  ShadowDiffEvent,
  ShadowReadbackOptions,
  ShadowRunOptions,
  ShadowServiceOptions,
} from './shadow.service';
export { SHADOW_COMPARE, ShadowModule } from './shadow.module';
export {
  DEC27_SOAK_THRESHOLDS,
  evaluateSoakVerdict,
  resolveSoakThresholds,
} from './soak-verdict';
export type {
  EvaluateSoakOptions,
  SoakGateId,
  SoakGateResult,
  SoakReport,
  SoakThresholdSet,
} from './soak-verdict';
export {
  PUBLIC_ROUTE_CLOSURES,
  WIRED_DUAL_READ_KEYS,
  buildAllSoakChecklists,
  buildSoakChecklist,
  publicRouteClosureFor,
  renderSoakChecklistMarkdown,
} from './soak-checklist';
export type {
  BuildSoakChecklistOptions,
  PublicRouteClosure,
  RenderSoakChecklistOptions,
  SoakChecklist,
  SoakChecklistGate,
  SoakMode,
} from './soak-checklist';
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
