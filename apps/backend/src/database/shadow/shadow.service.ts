import { Injectable, Logger } from '@nestjs/common';
import type { ClosureKey } from '../flags/closure-flags.registry';
import type { ClosureFlagsService } from '../flags/closure-flags.service';
import {
  compareResults,
  hashIdentifier,
  type CompareOptions,
  type ShadowDiffEntry,
} from './shadow-compare';
import {
  isShadowConfiguredFor,
  parseShadowConfig,
  type ShadowConfig,
  type ShadowConfigOptions,
} from './shadow-config';
import {
  ShadowMetrics,
  soakVerdict,
  type ClosureShadowSnapshot,
  type SoakThresholds,
  type SoakVerdict,
} from './shadow-metrics';

/**
 * DEC-27 shadow/soak dual-run harness (packet33-A), flag OFF.
 *
 * A converted read closure calls runRead() with both path thunks.
 * Prisma is live truth and its result (or error) is exactly what the
 * caller gets, in every mode. The Drizzle thunk runs only when ALL
 * of these hold: shadow master on, kill-switch untripped, closure
 * shadow-configured for the tenant cohort, closure NOT already
 * flipped ON for the tenant (closure-flag infra decides), and the
 * sample draw hits. Results are compared canonically; diffs are
 * captured hashed + sampled (shadow-compare.ts) — no raw value, PII
 * or secret can reach a log line or counter.
 *
 * OFF path: when nothing is shadow-enabled (the shipped state), the
 * whole harness is one boolean check and the Prisma thunk — no
 * timing, no allocation beyond the caller's options object, no
 * shadow call, no log line. Nothing imports this module yet;
 * coordinator wiring is a separate, Boss-gated step.
 *
 * Live-path protection while shadowing: the shadow run is DETACHED
 * by default (caller latency = Prisma latency only), bounded by a
 * concurrency cap (excess dropped + counted, never queued onto the
 * shared pool) and a timeout. A shadow error/timeout/diff can never
 * fail, delay or alter the live response. Diff/error floods trip
 * the kill-switch automatically (DEC-25 pause); a tripped switch
 * stays tripped until restart, like every env flip here.
 */

export interface ShadowDiffEvent {
  event: 'drizzle.shadow_diff';
  key: string;
  /** Hashed tenant id; raw ids never leave the process in logs. */
  tenantHash?: string;
  diffCount: number;
  truncated: boolean;
  prismaHash: string;
  drizzleHash: string;
  diffs: readonly ShadowDiffEntry[];
  prismaMs: number;
  shadowMs: number;
  sampleRate: number;
}

export interface ShadowRunOptions<T> {
  key: ClosureKey;
  tenantId?: string;
  /** Live path. Always runs; its result/error is the caller's. */
  prisma: () => Promise<T>;
  /** Shadow path. Read closures only — never pass a write thunk. */
  drizzle: () => Promise<T>;
  compare?: CompareOptions;
  /**
   * Await the shadow run before returning (staging synthetic replay /
   * tests). Default false: detached, zero added caller latency.
   * The Prisma result is returned either way.
   */
  awaitShadow?: boolean;
}

export interface ShadowServiceOptions extends ShadowConfigOptions {
  /** Pre-parsed config (tests); overrides env parsing. */
  config?: ShadowConfig;
  /**
   * Existing closure-flag infra. When wired, a closure already
   * flipped ON for the tenant is skipped (Drizzle is live truth;
   * dual-running Prisma as shadow would invert the comparison).
   */
  closureFlags?: Pick<ClosureFlagsService, 'isClosureEnabled'>;
  /** Diff-event sink; defaults to structured Nest Logger.warn JSON. */
  diffSink?: (event: ShadowDiffEvent) => void;
  /** Audit/warn sink; defaults to Nest Logger. Silent when fully OFF. */
  auditLog?: (line: string) => void;
  /** Sample draw in [0,1); injectable for deterministic tests. */
  rng?: () => number;
  /** Monotonic clock in ms; injectable for deterministic tests. */
  now?: () => number;
  metrics?: ShadowMetrics;
}

export interface KillSwitchState {
  tripped: boolean;
  reason?: string;
  /** ISO time of the trip; absent when untripped. */
  trippedAt?: string;
}

@Injectable()
export class ShadowCompareService {
  readonly #config: ShadowConfig;
  readonly #closureFlags?: Pick<ClosureFlagsService, 'isClosureEnabled'>;
  readonly #diffSink: (event: ShadowDiffEvent) => void;
  readonly #audit: (line: string) => void;
  readonly #rng: () => number;
  readonly #now: () => number;
  readonly #metrics: ShadowMetrics;
  readonly #diffLogsEmitted = new Map<string, number>();
  readonly #pending = new Set<Promise<void>>();
  #inFlight = 0;
  #kill: KillSwitchState;

  constructor(options: ShadowServiceOptions = {}) {
    const logger = new Logger(ShadowCompareService.name);
    this.#audit = options.auditLog ?? ((line) => logger.log(line));
    this.#config =
      options.config ??
      parseShadowConfig({
        ...options,
        warnLog: options.warnLog ?? ((line) => logger.warn(line)),
      });
    this.#closureFlags = options.closureFlags;
    this.#diffSink =
      options.diffSink ?? ((event) => logger.warn(JSON.stringify(event)));
    this.#rng = options.rng ?? Math.random;
    this.#now = options.now ?? (() => performance.now());
    this.#metrics = options.metrics ?? new ShadowMetrics();
    this.#kill = this.#config.killSwitchAtBoot
      ? {
          tripped: true,
          reason: 'DRIZZLE_SHADOW_KILL_SWITCH at boot',
          trippedAt: new Date().toISOString(),
        }
      : { tripped: false };

    // Boot audit only when shadowing is configured or killed: fully
    // OFF (the shipped state) must be silent and behaviour-identical.
    if (this.#config.masterEnabled || this.#kill.tripped) {
      for (const closure of this.#config.closures.values()) {
        if (!closure.configuredEnabled && closure.source === 'default-off') {
          continue;
        }
        this.#audit(
          JSON.stringify({
            event: 'drizzle.shadow_flag',
            key: closure.key,
            enabled: closure.configuredEnabled,
            source: closure.source,
            cohort: closure.cohort === null ? 'all' : closure.cohort.length,
            sampleRate: closure.sampleRate,
            masterEnabled: this.#config.masterEnabled,
            killSwitch: this.#kill.tripped,
          }),
        );
      }
    }
  }

  /** True when any closure could shadow; the OFF fast-path check. */
  get anyEnabled(): boolean {
    return this.#config.anyEnabled && !this.#kill.tripped;
  }

  killSwitchState(): KillSwitchState {
    return { ...this.#kill };
  }

  /**
   * Trip the kill-switch (operator action / DEC-25 pause). Immediate,
   * process-local, restart-bound to reset — same flip discipline as
   * the closure flags. In-flight shadow runs finish; no new ones start.
   */
  tripKillSwitch(reason: string): void {
    if (this.#kill.tripped) return;
    this.#kill = {
      tripped: true,
      reason,
      trippedAt: new Date().toISOString(),
    };
    this.#audit(
      JSON.stringify({ event: 'drizzle.shadow_kill_switch', reason }),
    );
  }

  metrics(key: ClosureKey): ClosureShadowSnapshot {
    return this.#metrics.snapshot(key);
  }

  metricsAll(): readonly ClosureShadowSnapshot[] {
    return this.#metrics.snapshotAll();
  }

  soakVerdict(key: ClosureKey, thresholds?: SoakThresholds): SoakVerdict {
    return soakVerdict(this.#metrics.snapshot(key), thresholds);
  }

  /** Await detached shadow runs (tests / graceful shutdown / replay). */
  async drain(): Promise<void> {
    while (this.#pending.size > 0) {
      await Promise.allSettled([...this.#pending]);
    }
  }

  async runRead<T>(options: ShadowRunOptions<T>): Promise<T> {
    // OFF fast path: one boolean, then live truth. No timing, no
    // counters, no shadow thunk call, no log.
    if (!this.anyEnabled) return options.prisma();

    const closure = isShadowConfiguredFor(
      this.#config,
      options.key,
      options.tenantId,
    );
    if (!closure) return options.prisma();

    if (
      this.#closureFlags?.isClosureEnabled(options.key, options.tenantId)
    ) {
      this.#metrics.recordSkippedFlipped(options.key);
      return options.prisma();
    }

    this.#metrics.recordRun(options.key);
    const prismaStart = this.#now();
    let prismaResult: T;
    try {
      prismaResult = await options.prisma();
    } catch (error) {
      // Live error propagates untouched. No shadow run: error-shape
      // parity is a staging-golden question, and doubling load on a
      // failing path helps nobody. Counted for the DEC-27 baseline.
      this.#metrics.recordPrismaError(options.key, error);
      this.#metrics.recordPrismaLatency(options.key, this.#now() - prismaStart);
      throw error;
    }
    const prismaMs = this.#now() - prismaStart;
    this.#metrics.recordPrismaLatency(options.key, prismaMs);

    if (this.#rng() >= closure.sampleRate) {
      this.#metrics.recordSampledOut(options.key);
      return prismaResult;
    }
    if (this.#inFlight >= this.#config.maxConcurrent) {
      this.#metrics.recordDroppedConcurrency(options.key);
      return prismaResult;
    }

    const shadowRun = this.#runShadow(options, prismaResult, prismaMs, closure.sampleRate);
    if (options.awaitShadow) {
      await shadowRun;
    } else {
      this.#pending.add(shadowRun);
      void shadowRun.finally(() => this.#pending.delete(shadowRun));
    }
    return prismaResult;
  }

  async #runShadow<T>(
    options: ShadowRunOptions<T>,
    prismaResult: T,
    prismaMs: number,
    sampleRate: number,
  ): Promise<void> {
    this.#inFlight += 1;
    this.#metrics.recordShadowRun(options.key);
    const shadowStart = this.#now();
    try {
      const drizzleResult = await this.#withTimeout(options.drizzle());
      const shadowMs = this.#now() - shadowStart;
      this.#metrics.recordShadowLatency(options.key, shadowMs);

      const comparison = compareResults(
        prismaResult,
        drizzleResult,
        options.compare,
      );
      if (!comparison.equal) {
        // Truncated-with-zero-diffs also lands here: an uncompared
        // tail can never support a zero-diff soak claim.
        this.#metrics.recordDiff(
          options.key,
          comparison.diffCount,
          comparison.truncated,
        );
        this.#emitDiff(options, comparison, prismaMs, shadowMs, sampleRate);
        this.#maybeAutoKill();
      }
    } catch (error) {
      // Shadow failure is signal, never a live failure.
      this.#metrics.recordShadowLatency(options.key, this.#now() - shadowStart);
      if ((error as { shadowTimeout?: boolean })?.shadowTimeout) {
        this.#metrics.recordShadowTimeout(options.key);
      } else {
        this.#metrics.recordShadowError(options.key, error);
      }
      this.#maybeAutoKill();
    } finally {
      this.#inFlight -= 1;
    }
  }

  #withTimeout<T>(promise: Promise<T>): Promise<T> {
    // The underlying query is not cancellable through this seam; the
    // concurrency cap bounds how many abandoned runs can hold pool
    // connections, and the timeout bounds how long they count.
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = new Error('shadow run timed out') as Error & {
          shadowTimeout: boolean;
        };
        error.shadowTimeout = true;
        reject(error);
      }, this.#config.timeoutMs);
      timer.unref?.();
    });
    // A late rejection of the abandoned thunk must not surface as an
    // unhandled rejection after the timeout wins the race.
    promise.catch(() => {});
    return Promise.race([promise, timeout]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  #emitDiff<T>(
    options: ShadowRunOptions<T>,
    comparison: ReturnType<typeof compareResults>,
    prismaMs: number,
    shadowMs: number,
    sampleRate: number,
  ): void {
    const emitted = this.#diffLogsEmitted.get(options.key) ?? 0;
    if (emitted >= this.#config.diffLogLimitPerClosure) return;
    this.#diffLogsEmitted.set(options.key, emitted + 1);
    try {
      this.#diffSink({
        event: 'drizzle.shadow_diff',
        key: options.key,
        tenantHash: options.tenantId
          ? hashIdentifier(options.tenantId)
          : undefined,
        diffCount: comparison.diffCount,
        truncated: comparison.truncated,
        prismaHash: comparison.prismaHash,
        drizzleHash: comparison.drizzleHash,
        diffs: comparison.diffs,
        prismaMs,
        shadowMs,
        sampleRate,
      });
    } catch {
      // A broken sink must not break shadowing or the live path.
    }
  }

  #maybeAutoKill(): void {
    if (this.#kill.tripped) return;
    const totals = this.#metrics.totals();
    if (totals.diffRuns >= this.#config.maxDiffRuns) {
      this.tripKillSwitch(
        `auto-kill: ${totals.diffRuns} diff runs >= DRIZZLE_SHADOW_MAX_DIFF_RUNS=${this.#config.maxDiffRuns} (DEC-25 pause)`,
      );
    } else if (totals.shadowErrors >= this.#config.maxShadowErrors) {
      this.tripKillSwitch(
        `auto-kill: ${totals.shadowErrors} shadow errors >= DRIZZLE_SHADOW_MAX_SHADOW_ERRORS=${this.#config.maxShadowErrors} (DEC-25 pause)`,
      );
    }
  }
}
