/**
 * Shadow/soak counters (DEC-27, packet33-A): per-closure run/diff/
 * error counts and bounded latency rings for both paths, plus the
 * soak verdict that maps DEC-27 thresholds onto those counters.
 *
 * Memory is bounded by construction: one fixed-size ring per path per
 * closure (default 1024 durations), counters are plain numbers, and
 * no result, diff value, tenant id or error message is retained —
 * error CLASS names only (e.g. "PrismaClientKnownRequestError"),
 * never messages, which can embed row values.
 */

const DEFAULT_RING_SIZE = 1024;

export interface LatencySnapshot {
  count: number;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

export interface ClosureShadowSnapshot {
  key: string;
  /** Live (Prisma) runs observed while shadow was configured. */
  runs: number;
  /** Runs actually dual-executed (sampled in + not dropped). */
  shadowRuns: number;
  sampledOut: number;
  /** Skipped: closure already flipped ON for the tenant. */
  skippedFlipped: number;
  /** Dropped: detached-concurrency cap reached. */
  droppedConcurrency: number;
  /** Dual-runs whose canonical results differed (incl. truncated). */
  diffRuns: number;
  diffEntries: number;
  truncatedCompares: number;
  prismaErrors: number;
  shadowErrors: number;
  shadowTimeouts: number;
  /** Error class -> count, both paths prefixed prisma:/shadow:. */
  errorClasses: Readonly<Record<string, number>>;
  prismaLatency: LatencySnapshot;
  shadowLatency: LatencySnapshot;
}

class LatencyRing {
  readonly #buf: Float64Array;
  #next = 0;
  #filled = 0;

  constructor(size: number) {
    this.#buf = new Float64Array(size);
  }

  push(ms: number): void {
    this.#buf[this.#next] = ms;
    this.#next = (this.#next + 1) % this.#buf.length;
    if (this.#filled < this.#buf.length) this.#filled += 1;
  }

  snapshot(): LatencySnapshot {
    if (this.#filled === 0) {
      return { count: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
    }
    const values = [...this.#buf.slice(0, this.#filled)].sort((a, b) => a - b);
    const at = (q: number): number =>
      values[Math.min(values.length - 1, Math.ceil(q * values.length) - 1)];
    const mean = values.reduce((sum, v) => sum + v, 0) / values.length;
    return {
      count: values.length,
      meanMs: mean,
      p50Ms: at(0.5),
      p95Ms: at(0.95),
      p99Ms: at(0.99),
      maxMs: values[values.length - 1],
    };
  }
}

interface ClosureCounters {
  runs: number;
  shadowRuns: number;
  sampledOut: number;
  skippedFlipped: number;
  droppedConcurrency: number;
  diffRuns: number;
  diffEntries: number;
  truncatedCompares: number;
  prismaErrors: number;
  shadowErrors: number;
  shadowTimeouts: number;
  errorClasses: Map<string, number>;
  prismaLatency: LatencyRing;
  shadowLatency: LatencyRing;
}

export class ShadowMetrics {
  readonly #closures = new Map<string, ClosureCounters>();
  readonly #ringSize: number;

  constructor(ringSize: number = DEFAULT_RING_SIZE) {
    this.#ringSize = ringSize;
  }

  #counters(key: string): ClosureCounters {
    let counters = this.#closures.get(key);
    if (!counters) {
      counters = {
        runs: 0,
        shadowRuns: 0,
        sampledOut: 0,
        skippedFlipped: 0,
        droppedConcurrency: 0,
        diffRuns: 0,
        diffEntries: 0,
        truncatedCompares: 0,
        prismaErrors: 0,
        shadowErrors: 0,
        shadowTimeouts: 0,
        errorClasses: new Map(),
        prismaLatency: new LatencyRing(this.#ringSize),
        shadowLatency: new LatencyRing(this.#ringSize),
      };
      this.#closures.set(key, counters);
    }
    return counters;
  }

  recordRun(key: string): void {
    this.#counters(key).runs += 1;
  }
  recordSampledOut(key: string): void {
    this.#counters(key).sampledOut += 1;
  }
  recordSkippedFlipped(key: string): void {
    this.#counters(key).skippedFlipped += 1;
  }
  recordDroppedConcurrency(key: string): void {
    this.#counters(key).droppedConcurrency += 1;
  }
  recordShadowRun(key: string): void {
    this.#counters(key).shadowRuns += 1;
  }
  recordDiff(key: string, diffEntries: number, truncated: boolean): void {
    const counters = this.#counters(key);
    counters.diffRuns += 1;
    counters.diffEntries += diffEntries;
    if (truncated) counters.truncatedCompares += 1;
  }
  recordTruncatedCompare(key: string): void {
    this.#counters(key).truncatedCompares += 1;
  }
  recordPrismaLatency(key: string, ms: number): void {
    this.#counters(key).prismaLatency.push(ms);
  }
  recordShadowLatency(key: string, ms: number): void {
    this.#counters(key).shadowLatency.push(ms);
  }
  recordPrismaError(key: string, error: unknown): void {
    const counters = this.#counters(key);
    counters.prismaErrors += 1;
    this.#errorClass(counters, 'prisma', error);
  }
  recordShadowError(key: string, error: unknown): void {
    const counters = this.#counters(key);
    counters.shadowErrors += 1;
    this.#errorClass(counters, 'shadow', error);
  }
  recordShadowTimeout(key: string): void {
    const counters = this.#counters(key);
    counters.shadowTimeouts += 1;
    counters.shadowErrors += 1;
    this.#errorClass(counters, 'shadow', new Error('timeout'), 'ShadowTimeout');
  }

  #errorClass(
    counters: ClosureCounters,
    path: 'prisma' | 'shadow',
    error: unknown,
    forcedName?: string,
  ): void {
    // Class name only. Messages can embed row values/PII and are
    // never retained; codes (P2002 etc.) are safe and useful.
    const name =
      forcedName ??
      (error instanceof Error ? error.constructor.name : typeof error);
    const code = (error as { code?: unknown })?.code;
    const label =
      typeof code === 'string' && /^[A-Za-z0-9_]{1,16}$/.test(code)
        ? `${path}:${name}:${code}`
        : `${path}:${name}`;
    counters.errorClasses.set(label, (counters.errorClasses.get(label) ?? 0) + 1);
  }

  snapshot(key: string): ClosureShadowSnapshot {
    const c = this.#counters(key);
    return {
      key,
      runs: c.runs,
      shadowRuns: c.shadowRuns,
      sampledOut: c.sampledOut,
      skippedFlipped: c.skippedFlipped,
      droppedConcurrency: c.droppedConcurrency,
      diffRuns: c.diffRuns,
      diffEntries: c.diffEntries,
      truncatedCompares: c.truncatedCompares,
      prismaErrors: c.prismaErrors,
      shadowErrors: c.shadowErrors,
      shadowTimeouts: c.shadowTimeouts,
      errorClasses: Object.fromEntries(c.errorClasses),
      prismaLatency: c.prismaLatency.snapshot(),
      shadowLatency: c.shadowLatency.snapshot(),
    };
  }

  snapshotAll(): readonly ClosureShadowSnapshot[] {
    return [...this.#closures.keys()].sort().map((key) => this.snapshot(key));
  }

  /** Totals across closures, for auto-kill thresholds. */
  totals(): { diffRuns: number; shadowErrors: number } {
    let diffRuns = 0;
    let shadowErrors = 0;
    for (const c of this.#closures.values()) {
      diffRuns += c.diffRuns;
      shadowErrors += c.shadowErrors;
    }
    return { diffRuns, shadowErrors };
  }
}

export interface SoakThresholds {
  /** Minimum dual-runs before any verdict but insufficient-data. */
  minShadowRuns?: number;
  /**
   * Allowed shadow error-rate excess over the Prisma baseline, as a
   * fraction (DEC-27 default: 0 — no error-rate increase).
   */
  maxErrorRateExcess?: number;
  /**
   * Allowed shadow p95 excess over Prisma p95, as a fraction
   * (DEC-27 default: 0 — p95 not worse). Amend only before soak.
   */
  maxP95ExcessRatio?: number;
}

export interface SoakVerdict {
  key: string;
  verdict: 'pass' | 'fail' | 'insufficient-data';
  /** DEC-27: zero old-vs-new diff in sampled comparisons. */
  zeroDiff: boolean;
  /** DEC-27: no error-rate increase vs Prisma baseline. */
  noErrorIncrease: boolean;
  /** DEC-27: p95 not worse than the Prisma path. */
  p95NotWorse: boolean;
  shadowRuns: number;
  diffRuns: number;
  prismaErrorRate: number;
  shadowErrorRate: number;
  prismaP95Ms: number;
  shadowP95Ms: number;
}

/**
 * Map one closure's counters onto the DEC-27 soak thresholds.
 * Rates use matched denominators: Prisma errors over observed live
 * runs, shadow errors over dual-runs. A truncated compare counts as
 * a diff (zero-diff cannot be claimed for an uncompared tail).
 */
export function soakVerdict(
  snapshot: ClosureShadowSnapshot,
  thresholds: SoakThresholds = {},
): SoakVerdict {
  const minShadowRuns = thresholds.minShadowRuns ?? 1000;
  const maxErrorRateExcess = thresholds.maxErrorRateExcess ?? 0;
  const maxP95ExcessRatio = thresholds.maxP95ExcessRatio ?? 0;

  const prismaErrorRate =
    snapshot.runs > 0 ? snapshot.prismaErrors / snapshot.runs : 0;
  const shadowErrorRate =
    snapshot.shadowRuns > 0
      ? snapshot.shadowErrors / snapshot.shadowRuns
      : 0;
  const zeroDiff = snapshot.diffRuns === 0;
  const noErrorIncrease =
    shadowErrorRate <= prismaErrorRate + maxErrorRateExcess;
  const p95NotWorse =
    snapshot.shadowLatency.p95Ms <=
    snapshot.prismaLatency.p95Ms * (1 + maxP95ExcessRatio);

  const verdict =
    snapshot.shadowRuns < minShadowRuns
      ? 'insufficient-data'
      : zeroDiff && noErrorIncrease && p95NotWorse
        ? 'pass'
        : 'fail';

  return {
    key: snapshot.key,
    verdict,
    zeroDiff,
    noErrorIncrease,
    p95NotWorse,
    shadowRuns: snapshot.shadowRuns,
    diffRuns: snapshot.diffRuns,
    prismaErrorRate,
    shadowErrorRate,
    prismaP95Ms: snapshot.prismaLatency.p95Ms,
    shadowP95Ms: snapshot.shadowLatency.p95Ms,
  };
}
