import { Injectable, Logger } from '@nestjs/common';
import type { ClosureKey } from '../flags/closure-flags.registry';
import type { ClosureFlagsService } from '../flags/closure-flags.service';
import {
  canonicalize,
  compareCanonicalPrisma,
  hashIdentifier,
  type Canonical,
  type CompareOptions,
  type CompareResult,
  type ShadowDiffEntry,
} from './shadow-compare';
import {
  isShadowConfiguredFor,
  parseShadowConfig,
  type ShadowConfig,
  type ShadowConfigOptions,
} from './shadow-config';
import { shadowCompanionFor } from './shadow-companions';
import {
  evaluateSoakVerdict,
  type SoakReport,
  type SoakThresholdSet,
} from './soak-verdict';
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
 * Packet39-C wiring: runRead() dual-executes ONLY manifest
 * 'dual-read' closures (shadow-companions.ts). A money/stock
 * 'readback-only' key — or a key outside the manifest — passed to
 * runRead() runs the Prisma thunk only; the Drizzle thunk is never
 * invoked, in any env state, so a miswired call site cannot
 * double-execute a write. Money/stock soak uses runReadback():
 * the write has already committed exactly once on the live path,
 * and only read-back queries are compared (hashed diffs).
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

export interface ShadowReadbackOptions<T, R> {
  /** Manifest 'readback-only' (money/stock write) closure key. */
  key: ClosureKey;
  tenantId?: string;
  /** Already-committed live write result; returned by identity. */
  result: T;
  /** Read-back of the committed state via Prisma. Read only. */
  prismaReadback: () => Promise<R>;
  /** Same read-back via Drizzle. Read only — never a write thunk. */
  drizzleReadback: () => Promise<R>;
  compare?: CompareOptions;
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
  /** G6 periodic soak-log interval ms; 0=off. Default env/60s. */
  soakLogIntervalMs?: number;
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
  #soakTimer?: ReturnType<typeof setInterval>;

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

    // G6 live soak visibility: periodic structured log, only when
    // shadow master is ON. Many module instances exist; emitSoakLog
    // skips zero-run closures so only the instance that recorded
    // runs speaks. Timer unref'd: never keeps process alive.
    const envInterval = (
      options.env ?? process.env
    ).DRIZZLE_SHADOW_SOAK_LOG_INTERVAL_MS;
    const rawInterval =
      options.soakLogIntervalMs ??
      (envInterval === undefined || envInterval.trim() === ''
        ? 60_000
        : Number(envInterval));
    const intervalMs =
      Number.isFinite(rawInterval) && rawInterval >= 0
        ? rawInterval
        : 60_000;
    if (this.#config.masterEnabled && intervalMs > 0) {
      this.#soakTimer = setInterval(() => this.emitSoakLog(), intervalMs);
      this.#soakTimer.unref?.();
    }
  }

  /**
   * G6: one JSON line per closure with observed runs:
   * event=drizzle.soak_report + counters + p95s + DEC-27 verdict.
   * No tenant id / value / error message. Returns lines emitted.
   */
  emitSoakLog(): number {
    let emitted = 0;
    for (const snap of this.#metrics.snapshotAll()) {
      if (snap.runs === 0 && snap.skippedFlipped === 0) continue;
      const report = evaluateSoakVerdict(snap, {
        killSwitchTripped: this.#kill.tripped,
      });
      this.#audit(
        JSON.stringify({
          event: 'drizzle.soak_report',
          key: snap.key,
          verdict: report.verdict,
          runs: snap.runs,
          shadowRuns: snap.shadowRuns,
          sampledOut: snap.sampledOut,
          skippedFlipped: snap.skippedFlipped,
          droppedConcurrency: snap.droppedConcurrency,
          diffRuns: snap.diffRuns,
          diffEntries: snap.diffEntries,
          truncatedCompares: snap.truncatedCompares,
          prismaErrors: snap.prismaErrors,
          shadowErrors: snap.shadowErrors,
          shadowTimeouts: snap.shadowTimeouts,
          prismaP95Ms: Math.round(snap.prismaLatency.p95Ms * 1000) / 1000,
          shadowP95Ms: Math.round(snap.shadowLatency.p95Ms * 1000) / 1000,
          killSwitch: this.#kill.tripped,
        }),
      );
      emitted += 1;
    }
    return emitted;
  }

  onModuleDestroy(): void {
    if (this.#soakTimer) clearInterval(this.#soakTimer);
    this.#soakTimer = undefined;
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

  /**
   * DEC-27 evidence-packet verdict (packet40-G): gate-by-gate report
   * incl. kill-switch state. Hard gates (diff/truncation/kill) fail
   * at any sample size. Read-only; safe to call while OFF (returns
   * insufficient-data with zero counters).
   */
  soakReport(
    key: ClosureKey,
    thresholds?: Partial<SoakThresholdSet>,
  ): SoakReport {
    return evaluateSoakVerdict(this.#metrics.snapshot(key), {
      thresholds,
      killSwitchTripped: this.#kill.tripped,
    });
  }

  soakReportAll(
    thresholds?: Partial<SoakThresholdSet>,
  ): readonly SoakReport[] {
    return this.#metrics
      .snapshotAll()
      .map((snapshot) =>
        evaluateSoakVerdict(snapshot, {
          thresholds,
          killSwitchTripped: this.#kill.tripped,
        }),
      );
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

    // Safety line (packet39-C): only manifest dual-read closures may
    // dual-execute. Money/stock readback-only keys and keys outside
    // the manifest run live truth only — the Drizzle thunk is never
    // invoked, even if an operator shadow-enabled the key.
    const companion = shadowCompanionFor(options.key);
    if (!companion || companion.mode !== 'dual-read') {
      this.#audit(
        JSON.stringify({
          event: 'drizzle.shadow_blocked',
          key: options.key,
          mode: companion?.mode ?? 'no-companion',
          reason: 'runRead is dual-read only; use runReadback for writes',
        }),
      );
      return options.prisma();
    }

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

    // Packet40-B snapshot: canonicalise the live result NOW, before
    // returning it. Callers enrich/mutate returned rows (products
    // availableStock, public strip); comparing the live object later
    // would race that mutation and invent diffs. Only sampled-in
    // runs pay this, and the compare cost existed either way.
    const prismaCanonical = canonicalize(prismaResult, options.compare);
    const shadowRun = this.#runShadow(options, prismaCanonical, prismaMs, closure.sampleRate);
    if (options.awaitShadow) {
      await shadowRun;
    } else {
      this.#pending.add(shadowRun);
      void shadowRun.finally(() => this.#pending.delete(shadowRun));
    }
    return prismaResult;
  }

  /**
   * Readback-only comparison for money/stock WRITE closures
   * (packet39-C). The write itself is never passed in and never
   * re-executed: `result` is the already-committed live outcome,
   * returned by identity in every mode. When shadow is configured
   * for the key/cohort and the sample draw hits, the two read-back
   * queries run detached (bounded, timed out, hashed diffs only);
   * a readback error/diff can never fail or alter the committed
   * result. Unlike runRead, a flipped-ON closure still compares —
   * post-flip readback is the money/stock soak. OFF (shipped
   * state): identity return, neither readback is called.
   */
  async runReadback<T, R>(options: ShadowReadbackOptions<T, R>): Promise<T> {
    const companion = shadowCompanionFor(options.key);
    if (
      !companion ||
      companion.mode !== 'readback-only' ||
      !this.anyEnabled
    ) {
      return options.result;
    }
    const closure = isShadowConfiguredFor(
      this.#config,
      options.key,
      options.tenantId,
    );
    if (!closure) return options.result;

    this.#metrics.recordRun(options.key);
    // Sample before any readback load: a sampled-out write pays no
    // extra queries at all.
    if (this.#rng() >= closure.sampleRate) {
      this.#metrics.recordSampledOut(options.key);
      return options.result;
    }
    if (this.#inFlight >= this.#config.maxConcurrent) {
      this.#metrics.recordDroppedConcurrency(options.key);
      return options.result;
    }

    const task = this.#runReadback(options, closure.sampleRate);
    if (options.awaitShadow) {
      await task;
    } else {
      this.#pending.add(task);
      void task.finally(() => this.#pending.delete(task));
    }
    return options.result;
  }

  async #runReadback<T, R>(
    options: ShadowReadbackOptions<T, R>,
    sampleRate: number,
  ): Promise<void> {
    this.#inFlight += 1;
    try {
      const prismaStart = this.#now();
      let prismaResult: R;
      try {
        prismaResult = await this.#withTimeout(options.prismaReadback());
      } catch (error) {
        this.#metrics.recordPrismaError(options.key, error);
        this.#metrics.recordPrismaLatency(
          options.key,
          this.#now() - prismaStart,
        );
        return;
      }
      const prismaMs = this.#now() - prismaStart;
      this.#metrics.recordPrismaLatency(options.key, prismaMs);
      await this.#runShadow(
        {
          key: options.key,
          tenantId: options.tenantId,
          prisma: async () => prismaResult,
          drizzle: options.drizzleReadback,
          compare: options.compare,
        },
        canonicalize(prismaResult, options.compare),
        prismaMs,
        sampleRate,
        false,
      );
    } finally {
      this.#inFlight -= 1;
    }
  }

  async #runShadow<T>(
    options: ShadowRunOptions<T>,
    prismaCanonical: Canonical,
    prismaMs: number,
    sampleRate: number,
    countInFlight = true,
  ): Promise<void> {
    if (countInFlight) this.#inFlight += 1;
    this.#metrics.recordShadowRun(options.key);
    const shadowStart = this.#now();
    try {
      const drizzleResult = await this.#withTimeout(options.drizzle());
      const shadowMs = this.#now() - shadowStart;
      this.#metrics.recordShadowLatency(options.key, shadowMs);

      const comparison = compareCanonicalPrisma(
        prismaCanonical,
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
      if (countInFlight) this.#inFlight -= 1;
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
    comparison: CompareResult, // packet41-G: was unimported compareResults (pre-existing p40 type error)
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

/**
 * Call-site helper (packet40-B, departments pattern generalised):
 * returns the runRead() promise when shadowing could run, or null —
 * caller then runs the Prisma thunk directly, zero shadow overhead —
 * when shadow is unwired/OFF (shipped state), there is no tenant
 * context to scope the shadow read, or no Drizzle repository is
 * wired (drizzle thunk null). Only ever call this on the Prisma live
 * path (closure flag OFF); runRead()'s manifest guard still refuses
 * money/stock keys, so a miswired site cannot dual-execute a write.
 */
export function shadowReadOrNull<T>(
  shadow: ShadowCompareService | undefined,
  key: ClosureKey,
  tenantId: string | undefined,
  prisma: () => Promise<T>,
  drizzle: (() => Promise<T>) | null,
): Promise<T> | null {
  if (!shadow?.anyEnabled || !tenantId || !drizzle) return null;
  return shadow.runRead({ key, tenantId, prisma, drizzle });
}
