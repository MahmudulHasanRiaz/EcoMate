import {
  CLOSURE_REGISTRY,
  type ClosureKey,
} from '../flags/closure-flags.registry';

/**
 * Shadow/soak configuration (DEC-27, packet33-A). PROPOSED env surface
 * — coordinator registers the pass-throughs (compose/.env.example/
 * portainer) when wiring; nothing here is live until then, and every
 * value defaults OFF:
 *
 *   DRIZZLE_SHADOW_ENABLED=true            master gate
 *   DRIZZLE_SHADOW_KILL_SWITCH=true        boot kill-switch (wins over all)
 *   DRIZZLE_SHADOW_CLOSURES=departments.reads,...
 *                                          closures shadowed for all tenants
 *   DRIZZLE_SHADOW_CLOSURE_DEPARTMENTS_READS=true|false
 *                                          per-closure override, wins both ways
 *   DRIZZLE_SHADOW_CLOSURE_DEPARTMENTS_READS_TENANTS=<uuid>,<uuid>|*
 *                                          tenant-cohort allowlist
 *   DRIZZLE_SHADOW_SAMPLE_RATE=0.1         global sample rate 0..1
 *   DRIZZLE_SHADOW_CLOSURE_DEPARTMENTS_READS_SAMPLE_RATE=0.5
 *                                          per-closure sample rate
 *   DRIZZLE_SHADOW_MAX_DIFF_RUNS=50        auto-kill after N diff runs
 *   DRIZZLE_SHADOW_MAX_SHADOW_ERRORS=50    auto-kill after N shadow errors
 *   DRIZZLE_SHADOW_MAX_CONCURRENT=4        detached shadow concurrency cap
 *   DRIZZLE_SHADOW_TIMEOUT_MS=5000         per-shadow-run timeout
 *   DRIZZLE_SHADOW_DIFF_LOG_LIMIT=20       diff events logged per closure
 *
 * Semantics deliberately mirror ClosureFlagsService (the infra this
 * reuses): exact 'true' enables, garbled fails OFF, cohort set + no
 * tenantId = off, snapshot once at construction (a flip is an env
 * change + restart), unknown closure key throws in dev/test and
 * warns + stays off in production. Shadow state is INDEPENDENT of the
 * closure flag itself: shadow runs while the closure is still OFF for
 * live traffic (Prisma serves, Drizzle is compared); once a closure is
 * flipped ON for a tenant the harness skips it (see shadow.service).
 */

export interface ShadowClosureConfig {
  key: string;
  configuredEnabled: boolean;
  source: 'default-off' | 'list' | 'override' | 'master-off' | 'invalid-override';
  /** null = all tenants; otherwise the allowlisted tenant ids. */
  cohort: readonly string[] | null;
  sampleRate: number;
}

export interface ShadowConfig {
  /** Master gate on AND kill-switch off AND >=1 closure configured. */
  anyEnabled: boolean;
  masterEnabled: boolean;
  killSwitchAtBoot: boolean;
  closures: ReadonlyMap<string, ShadowClosureConfig>;
  maxDiffRuns: number;
  maxShadowErrors: number;
  maxConcurrent: number;
  timeoutMs: number;
  diffLogLimitPerClosure: number;
}

/** departments.reads -> DRIZZLE_SHADOW_CLOSURE_DEPARTMENTS_READS */
export function shadowOverrideEnvName(key: string): string {
  return `DRIZZLE_SHADOW_CLOSURE_${key.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
}

/** departments.reads -> DRIZZLE_SHADOW_CLOSURE_DEPARTMENTS_READS_TENANTS */
export function shadowCohortEnvName(key: string): string {
  return `${shadowOverrideEnvName(key)}_TENANTS`;
}

/** departments.reads -> DRIZZLE_SHADOW_CLOSURE_DEPARTMENTS_READS_SAMPLE_RATE */
export function shadowSampleRateEnvName(key: string): string {
  return `${shadowOverrideEnvName(key)}_SAMPLE_RATE`;
}

function parseBool(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim().toLowerCase();
  if (value === '') return undefined;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return undefined;
}

function isInvalidBool(raw: string | undefined): boolean {
  return raw !== undefined && raw.trim() !== '' && parseBool(raw) === undefined;
}

function parseList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

/**
 * Sample rate: unset = fallback; garbled or out of [0,1] = 0 (fail
 * OFF — a typo must never silently shadow 100% of traffic).
 */
function parseSampleRate(
  raw: string | undefined,
  fallback: number,
  warn: (line: string) => void,
  envName: string,
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    warn(
      `${envName}="${raw}" is not a rate in [0,1]; sample rate 0 ` +
        '(shadow off for this scope).',
    );
    return 0;
  }
  return value;
}

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  warn: (line: string) => void,
  envName: string,
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    warn(`${envName}="${raw}" is not a positive integer; using ${fallback}.`);
    return fallback;
  }
  return value;
}

export interface ShadowConfigOptions {
  env?: NodeJS.ProcessEnv;
  /** Registry override — tests. Defaults to the real closure registry. */
  registry?: Readonly<Record<string, unknown>>;
  warnLog?: (line: string) => void;
  nodeEnv?: string;
}

export function parseShadowConfig(
  options: ShadowConfigOptions = {},
): ShadowConfig {
  const env = options.env ?? process.env;
  const registry = options.registry ?? CLOSURE_REGISTRY;
  const production = (options.nodeEnv ?? env.NODE_ENV) === 'production';
  const warn = options.warnLog ?? (() => {});
  const known = (key: string): boolean =>
    Object.prototype.hasOwnProperty.call(registry, key);
  const unknownKey = (key: string, where: string): void => {
    if (!production) {
      throw new Error(
        `Unknown Drizzle closure flag "${key}" in ${where}; register it ` +
          'in closure-flags.registry.ts before shadowing it.',
      );
    }
    warn(`Unknown Drizzle closure flag "${key}" in ${where}; shadow stays off.`);
  };

  const masterEnabled = parseBool(env.DRIZZLE_SHADOW_ENABLED) === true;
  if (isInvalidBool(env.DRIZZLE_SHADOW_ENABLED)) {
    warn(
      `DRIZZLE_SHADOW_ENABLED="${env.DRIZZLE_SHADOW_ENABLED}" is not ` +
        'true/false; treating as false (shadow off).',
    );
  }
  const killSwitchAtBoot = parseBool(env.DRIZZLE_SHADOW_KILL_SWITCH) === true;
  if (isInvalidBool(env.DRIZZLE_SHADOW_KILL_SWITCH)) {
    // A garbled kill-switch must fail SAFE: killed, not running.
    warn(
      `DRIZZLE_SHADOW_KILL_SWITCH="${env.DRIZZLE_SHADOW_KILL_SWITCH}" is ` +
        'not true/false; treating as true (shadow killed).',
    );
  }
  const killed =
    killSwitchAtBoot || isInvalidBool(env.DRIZZLE_SHADOW_KILL_SWITCH);

  const listed = new Set<string>();
  for (const key of parseList(env.DRIZZLE_SHADOW_CLOSURES)) {
    if (known(key)) listed.add(key);
    else unknownKey(key, 'DRIZZLE_SHADOW_CLOSURES');
  }

  // Global sample rate default 1: shadowing is opt-in per closure +
  // cohort, so an operator who enabled a closure on a staging cohort
  // wants every cohort request compared until they dial it down.
  const globalSampleRate = parseSampleRate(
    env.DRIZZLE_SHADOW_SAMPLE_RATE,
    1,
    warn,
    'DRIZZLE_SHADOW_SAMPLE_RATE',
  );

  const closures = new Map<string, ShadowClosureConfig>();
  for (const key of Object.keys(registry)) {
    const cohortRaw = parseList(env[shadowCohortEnvName(key)]);
    const cohort =
      cohortRaw.length === 0 || cohortRaw.includes('*') ? null : cohortRaw;
    const overrideRaw = env[shadowOverrideEnvName(key)];
    const override = parseBool(overrideRaw);

    let configuredEnabled: boolean;
    let source: ShadowClosureConfig['source'];
    if (isInvalidBool(overrideRaw)) {
      warn(
        `${shadowOverrideEnvName(key)}="${overrideRaw}" is not true/false; ` +
          'shadow stays off for this closure.',
      );
      configuredEnabled = false;
      source = 'invalid-override';
    } else if (override !== undefined) {
      configuredEnabled = override;
      source = 'override';
    } else if (listed.has(key)) {
      configuredEnabled = true;
      source = 'list';
    } else {
      configuredEnabled = false;
      source = 'default-off';
    }
    if (configuredEnabled && (!masterEnabled || killed)) {
      configuredEnabled = false;
      source = 'master-off';
    }

    const sampleRate = parseSampleRate(
      env[shadowSampleRateEnvName(key)],
      globalSampleRate,
      warn,
      shadowSampleRateEnvName(key),
    );
    closures.set(key, { key, configuredEnabled, source, cohort, sampleRate });
  }

  const anyEnabled = [...closures.values()].some(
    (c) => c.configuredEnabled && c.sampleRate > 0,
  );

  return {
    anyEnabled,
    masterEnabled,
    killSwitchAtBoot: killed,
    closures,
    maxDiffRuns: parsePositiveInt(
      env.DRIZZLE_SHADOW_MAX_DIFF_RUNS, 50, warn, 'DRIZZLE_SHADOW_MAX_DIFF_RUNS',
    ),
    maxShadowErrors: parsePositiveInt(
      env.DRIZZLE_SHADOW_MAX_SHADOW_ERRORS, 50, warn,
      'DRIZZLE_SHADOW_MAX_SHADOW_ERRORS',
    ),
    maxConcurrent: parsePositiveInt(
      env.DRIZZLE_SHADOW_MAX_CONCURRENT, 4, warn, 'DRIZZLE_SHADOW_MAX_CONCURRENT',
    ),
    timeoutMs: parsePositiveInt(
      env.DRIZZLE_SHADOW_TIMEOUT_MS, 5000, warn, 'DRIZZLE_SHADOW_TIMEOUT_MS',
    ),
    diffLogLimitPerClosure: parsePositiveInt(
      env.DRIZZLE_SHADOW_DIFF_LOG_LIMIT, 20, warn,
      'DRIZZLE_SHADOW_DIFF_LOG_LIMIT',
    ),
  };
}

/** Cohort + configured check for one closure/tenant. Pure, no sampling. */
export function isShadowConfiguredFor(
  config: ShadowConfig,
  key: ClosureKey,
  tenantId?: string,
): ShadowClosureConfig | null {
  const closure = config.closures.get(key);
  if (!closure || !closure.configuredEnabled) return null;
  if (closure.cohort !== null) {
    if (!tenantId || !closure.cohort.includes(tenantId)) return null;
  }
  return closure;
}
