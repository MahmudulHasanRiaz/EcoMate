import type { ClosureShadowSnapshot } from './shadow-metrics';

/**
 * DEC-27 soak verdict harness (packet40-G prep, flag OFF).
 *
 * Supersedes the bare `soakVerdict()` in shadow-metrics.ts for
 * evidence-packet use (that function stays for back-compat). Two
 * defects in the bare version are fixed here:
 *
 * 1. Sample-size masking: it returns 'insufficient-data' whenever
 *    shadowRuns < min, even when diffRuns > 0. DEC-25 says any diff /
 *    tenant-leak evidence pauses the flip immediately — a diff on run
 *    3 is a FAIL, not "keep collecting". Hard gates (diff, truncated
 *    compare, kill-switch) therefore fail at any sample size.
 * 2. Truncated compares: an uncompared tail cannot support a
 *    zero-diff claim, so truncatedCompares > 0 fails independently
 *    of diffRuns (defence in depth if a future recorder counts a
 *    truncated compare without a diff).
 *
 * Thresholds are DEC-27 defaults, amendable only BEFORE a soak starts
 * and recorded in the evidence packet (see soak-checklist.ts). There
 * is deliberately no env surface for them: inventing DRIZZLE_SOAK_*
 * pass-throughs would need the four shared env surfaces, and a
 * threshold an operator can loosen mid-soak from Portainer is exactly
 * what DEC-27 forbids. Callers pass thresholds explicitly.
 */

export interface SoakThresholdSet {
  /** Minimum dual-runs before pass is possible. DEC-27 prep default. */
  minShadowRuns: number;
  /** Shadow error-rate excess over Prisma baseline (fraction). DEC-27: 0. */
  maxErrorRateExcess: number;
  /** Shadow p95 excess over Prisma p95 (fraction). DEC-27: 0. */
  maxP95ExcessRatio: number;
  /**
   * Absolute p95 slack in ms, added after the ratio bound. DEC-27: 0.
   * Exists so a pre-soak amendment for sub-ms closures (where ratio
   * noise dominates) is expressible and recorded, not improvised.
   */
  maxP95ExcessMs: number;
  /** Truncated compares allowed. DEC-27 zero-diff implies 0. */
  maxTruncatedCompares: number;
  /**
   * PROPOSED prep gate (not DEC-27 text): dropped-concurrency ratio
   * ceiling. Dropped runs are not random — they cluster at peak load,
   * exactly where p95/error evidence matters — so a soak that dropped
   * a large share has biased evidence. Amend before soak if rejected.
   */
  maxDroppedRatio: number;
}

export const DEC27_SOAK_THRESHOLDS: Readonly<SoakThresholdSet> = Object.freeze({
  minShadowRuns: 1000,
  maxErrorRateExcess: 0,
  maxP95ExcessRatio: 0,
  maxP95ExcessMs: 0,
  maxTruncatedCompares: 0,
  maxDroppedRatio: 0.05,
});

export type SoakGateId =
  | 'zero-diff'
  | 'no-truncation'
  | 'kill-switch'
  | 'sample-size'
  | 'error-rate'
  | 'p95'
  | 'dropped-ratio'
  | 'baseline-present';

export interface SoakGateResult {
  id: SoakGateId;
  status: 'pass' | 'fail' | 'insufficient-data';
  observed: number;
  bound: number;
  detail: string;
}

export interface SoakReport {
  key: string;
  verdict: 'pass' | 'fail' | 'insufficient-data';
  thresholds: SoakThresholdSet;
  gates: readonly SoakGateResult[];
  shadowRuns: number;
  diffRuns: number;
  prismaErrorRate: number;
  shadowErrorRate: number;
  prismaP95Ms: number;
  shadowP95Ms: number;
  /** p95 bound actually applied: prismaP95*(1+ratio)+absMs. */
  p95BoundMs: number;
  droppedRatio: number;
}

export interface EvaluateSoakOptions {
  thresholds?: Partial<SoakThresholdSet>;
  /** Kill-switch state at evaluation time (service passes its own). */
  killSwitchTripped?: boolean;
}

/** Fail closed: a garbled threshold must never silently loosen a gate. */
export function resolveSoakThresholds(
  partial: Partial<SoakThresholdSet> = {},
): SoakThresholdSet {
  const merged: SoakThresholdSet = { ...DEC27_SOAK_THRESHOLDS, ...partial };
  for (const [name, value] of Object.entries(merged)) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new Error(
        `Soak threshold ${name}=${String(value)} is invalid; thresholds ` +
          'must be finite numbers >= 0 (amend before soak, never loosen ' +
          'by typo).',
      );
    }
  }
  if (!Number.isInteger(merged.minShadowRuns) || merged.minShadowRuns < 1) {
    throw new Error('Soak threshold minShadowRuns must be an integer >= 1.');
  }
  if (
    !Number.isInteger(merged.maxTruncatedCompares)
  ) {
    throw new Error(
      'Soak threshold maxTruncatedCompares must be an integer >= 0.',
    );
  }
  if (merged.maxDroppedRatio > 1) {
    throw new Error('Soak threshold maxDroppedRatio must be <= 1.');
  }
  return merged;
}

export function evaluateSoakVerdict(
  snapshot: ClosureShadowSnapshot,
  options: EvaluateSoakOptions = {},
): SoakReport {
  const thresholds = resolveSoakThresholds(options.thresholds);
  const prismaErrorRate =
    snapshot.runs > 0 ? snapshot.prismaErrors / snapshot.runs : 0;
  const shadowErrorRate =
    snapshot.shadowRuns > 0
      ? snapshot.shadowErrors / snapshot.shadowRuns
      : 0;
  const p95BoundMs =
    snapshot.prismaLatency.p95Ms * (1 + thresholds.maxP95ExcessRatio) +
    thresholds.maxP95ExcessMs;
  const attempted = snapshot.shadowRuns + snapshot.droppedConcurrency;
  const droppedRatio =
    attempted > 0 ? snapshot.droppedConcurrency / attempted : 0;
  const enoughSamples = snapshot.shadowRuns >= thresholds.minShadowRuns;
  const baselinePresent =
    snapshot.runs > 0 && snapshot.prismaLatency.count > 0;

  const gates: SoakGateResult[] = [
    {
      id: 'zero-diff',
      status: snapshot.diffRuns === 0 ? 'pass' : 'fail',
      observed: snapshot.diffRuns,
      bound: 0,
      detail:
        'DEC-27 zero old-vs-new diff; any diff fails at any sample ' +
        'size (DEC-25 pause), never masked as insufficient-data.',
    },
    {
      id: 'no-truncation',
      status:
        snapshot.truncatedCompares <= thresholds.maxTruncatedCompares
          ? 'pass'
          : 'fail',
      observed: snapshot.truncatedCompares,
      bound: thresholds.maxTruncatedCompares,
      detail: 'A truncated compare leaves an uncompared tail.',
    },
    {
      id: 'kill-switch',
      status: options.killSwitchTripped ? 'fail' : 'pass',
      observed: options.killSwitchTripped ? 1 : 0,
      bound: 0,
      detail: 'Tripped kill-switch (auto or operator) voids the soak.',
    },
    {
      id: 'sample-size',
      status: enoughSamples ? 'pass' : 'insufficient-data',
      observed: snapshot.shadowRuns,
      bound: thresholds.minShadowRuns,
      detail: 'Dual-runs collected vs pre-soak minimum.',
    },
    {
      id: 'baseline-present',
      status: baselinePresent ? 'pass' : 'insufficient-data',
      observed: snapshot.prismaLatency.count,
      bound: 1,
      detail:
        'Prisma baseline latency samples; without them error/p95 ' +
        'comparisons are vacuous (0 <= 0 would fake a pass).',
    },
    {
      id: 'error-rate',
      status: !enoughSamples
        ? 'insufficient-data'
        : shadowErrorRate <= prismaErrorRate + thresholds.maxErrorRateExcess
          ? 'pass'
          : 'fail',
      observed: shadowErrorRate,
      bound: prismaErrorRate + thresholds.maxErrorRateExcess,
      detail: 'DEC-27: error rate not above Prisma baseline.',
    },
    {
      id: 'p95',
      status: !enoughSamples || !baselinePresent
        ? 'insufficient-data'
        : snapshot.shadowLatency.p95Ms <= p95BoundMs
          ? 'pass'
          : 'fail',
      observed: snapshot.shadowLatency.p95Ms,
      bound: p95BoundMs,
      detail:
        'DEC-27: p95 not worse than Prisma path ' +
        '(bound = prismaP95*(1+ratio)+absMs).',
    },
    {
      id: 'dropped-ratio',
      status: !enoughSamples
        ? 'insufficient-data'
        : droppedRatio <= thresholds.maxDroppedRatio
          ? 'pass'
          : 'fail',
      observed: droppedRatio,
      bound: thresholds.maxDroppedRatio,
      detail:
        'Proposed prep gate: concurrency drops cluster at peak, ' +
        'biasing evidence; raise cap / lower sample rate and re-soak.',
    },
  ];

  const verdict = gates.some((g) => g.status === 'fail')
    ? 'fail'
    : gates.some((g) => g.status === 'insufficient-data')
      ? 'insufficient-data'
      : 'pass';

  return {
    key: snapshot.key,
    verdict,
    thresholds,
    gates,
    shadowRuns: snapshot.shadowRuns,
    diffRuns: snapshot.diffRuns,
    prismaErrorRate,
    shadowErrorRate,
    prismaP95Ms: snapshot.prismaLatency.p95Ms,
    shadowP95Ms: snapshot.shadowLatency.p95Ms,
    p95BoundMs,
    droppedRatio,
  };
}
