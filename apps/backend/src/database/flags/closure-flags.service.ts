import { Injectable, Logger } from '@nestjs/common';
import {
  CLOSURE_KEY_PATTERN,
  CLOSURE_REGISTRY,
  closureCohortEnvName,
  closureOverrideEnvName,
  type ClosureDefinition,
  type ClosureKey,
} from './closure-flags.registry';

/**
 * Closure-level rollout flags for the Prisma -> Drizzle strangler
 * (PLAN-v3 §9.8, DEC-28). Minimal env-driven store:
 *
 *   DRIZZLE_DATABASE_ENABLED=true          master gate (facade on/off)
 *   DRIZZLE_CLOSURES=departments.reads,... closures enabled for all tenants
 *   DRIZZLE_CLOSURE_DEPARTMENTS_READS=true|false
 *                                          per-closure override, wins over
 *                                          the list in both directions
 *   DRIZZLE_CLOSURE_DEPARTMENTS_READS_TENANTS=<uuid>,<uuid>|*
 *                                          optional tenant-cohort allowlist
 *
 * Semantics, fail-to-Prisma everywhere (§9.8: flag store down/unset/
 * garbled = Prisma path, never undefined):
 * - Default off. Only the exact string 'true' (case-insensitive,
 *   trimmed) enables; anything else is off.
 * - Master gate off => every closure off, however it is configured
 *   (the Drizzle facade would throw DatabaseDisabledError otherwise).
 * - Cohort set (non-empty, not '*') => enabled only for a listed
 *   tenantId; no tenantId supplied = off, cohort membership unproven.
 * - Unknown closure key (typo in code or env): throw in dev/test so it
 *   is caught before deploy; warn + off in production. Note staging
 *   runs NODE_ENV=production, so staging gets warn + off.
 * - `requires` dependencies must be enabled for the same tenant.
 *
 * A flip is an env change + restart; propagation is therefore
 * restart-bound (no runtime store/polling in this minimal build — if a
 * propagation SLA tighter than a deploy is ever needed, that is a new
 * store behind this same API). Every construction emits one structured
 * audit line per closure (who = env/deploy, when = boot, scope =
 * cohort), so the flip state of every process is in its boot log.
 */

export class UnknownClosureError extends Error {
  constructor(key: string) {
    super(
      `Unknown Drizzle closure flag "${key}". Register it in ` +
        'closure-flags.registry.ts (one flag per tx/call closure) ' +
        'before checking or configuring it.',
    );
    this.name = 'UnknownClosureError';
  }
}

export type ClosureFlagSource =
  | 'default-off'
  | 'list'
  | 'override'
  | 'master-off'
  | 'invalid-override';

export interface ClosureFlagState {
  key: string;
  /** Configured on/off before cohort + dependency targeting. */
  configuredEnabled: boolean;
  source: ClosureFlagSource;
  /** null = all tenants; otherwise the allowlisted tenant ids. */
  cohort: readonly string[] | null;
}

export interface ClosureFlagsOptions {
  env?: NodeJS.ProcessEnv;
  /** Registry override — tests and future per-app registries. */
  registry?: Readonly<Record<string, ClosureDefinition>>;
  /** Structured audit-line sink; defaults to Nest Logger.log. */
  auditLog?: (line: string) => void;
  /** Warning sink; defaults to Nest Logger.warn. */
  warnLog?: (line: string) => void;
  /** Defaults to env.NODE_ENV; 'production' = warn+off, else throw. */
  nodeEnv?: string;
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

@Injectable()
export class ClosureFlagsService {
  readonly #states = new Map<string, ClosureFlagState>();
  readonly #registry: Readonly<Record<string, ClosureDefinition>>;
  readonly #production: boolean;
  readonly #warn: (line: string) => void;
  readonly #warnedUnknown = new Set<string>();

  constructor(options: ClosureFlagsOptions = {}) {
    const env = options.env ?? process.env;
    this.#registry = options.registry ?? CLOSURE_REGISTRY;
    this.#production = (options.nodeEnv ?? env.NODE_ENV) === 'production';
    const logger = new Logger(ClosureFlagsService.name);
    const audit = options.auditLog ?? ((line) => logger.log(line));
    this.#warn = options.warnLog ?? ((line) => logger.warn(line));

    this.#validateRegistry();

    const masterEnabled = parseBool(env.DRIZZLE_DATABASE_ENABLED) === true;
    if (isInvalidBool(env.DRIZZLE_DATABASE_ENABLED)) {
      this.#warn(
        `DRIZZLE_DATABASE_ENABLED="${env.DRIZZLE_DATABASE_ENABLED}" is not ` +
          'true/false; treating as false (fail-to-Prisma).',
      );
    }

    const listed = new Set<string>();
    for (const key of parseList(env.DRIZZLE_CLOSURES)) {
      if (this.#isKnown(key)) {
        listed.add(key);
      } else {
        this.#unknownKey(key, 'DRIZZLE_CLOSURES');
      }
    }

    for (const key of Object.keys(this.#registry)) {
      const state = this.#resolveState(key, env, masterEnabled, listed);
      this.#states.set(key, state);
      // Flip audit (§9.8 who/when/module/tenant scope): one structured
      // line per closure per process boot. A flip = env change +
      // restart, so boot state is the flip record.
      audit(
        JSON.stringify({
          event: 'drizzle.closure_flag',
          key,
          enabled: state.configuredEnabled,
          source: state.source,
          cohort: state.cohort === null ? 'all' : state.cohort.length,
          masterEnabled,
          nodeEnv: options.nodeEnv ?? env.NODE_ENV ?? 'development',
        }),
      );
    }
  }

  /**
   * Is this closure served by Drizzle (for this tenant, when a cohort
   * allowlist is configured)? False always means: Prisma path.
   * Evaluate once per closure/operation, never per query inside a tx
   * (§9.8 flip-during-operation: one operation, one path).
   */
  isClosureEnabled(key: ClosureKey, tenantId?: string): boolean {
    // Runtime guard for untyped/cast callers; typed callers cannot
    // pass an unregistered key at all.
    if (!this.#isKnown(key)) {
      this.#unknownKey(key, 'isClosureEnabled');
      return false;
    }
    return this.#enabledFor(key, tenantId, new Set());
  }

  /** Boot-time configured state of every registered closure. */
  snapshot(): readonly ClosureFlagState[] {
    return [...this.#states.values()];
  }

  #enabledFor(
    key: string,
    tenantId: string | undefined,
    visiting: Set<string>,
  ): boolean {
    const state = this.#states.get(key);
    if (!state || !state.configuredEnabled) return false;
    if (state.cohort !== null) {
      if (!tenantId || !state.cohort.includes(tenantId)) return false;
    }
    // Dependency cycle in the registry is a code bug, caught at
    // construction; `visiting` is belt-and-braces against recursion.
    if (visiting.has(key)) return false;
    visiting.add(key);
    for (const required of this.#registry[key]?.requires ?? []) {
      if (!this.#enabledFor(required, tenantId, visiting)) return false;
    }
    return true;
  }

  #resolveState(
    key: string,
    env: NodeJS.ProcessEnv,
    masterEnabled: boolean,
    listed: ReadonlySet<string>,
  ): ClosureFlagState {
    const cohortRaw = parseList(env[closureCohortEnvName(key)]);
    const cohort =
      cohortRaw.length === 0 || cohortRaw.includes('*') ? null : cohortRaw;

    const overrideRaw = env[closureOverrideEnvName(key)];
    const override = parseBool(overrideRaw);

    let configuredEnabled: boolean;
    let source: ClosureFlagSource;
    if (isInvalidBool(overrideRaw)) {
      // Garbled override must never enable, and must not silently fall
      // back to a list entry the operator meant to override.
      this.#warn(
        `${closureOverrideEnvName(key)}="${overrideRaw}" is not ` +
          'true/false; closure stays off (fail-to-Prisma).',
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

    if (configuredEnabled && !masterEnabled) {
      this.#warn(
        `Closure "${key}" is configured on but DRIZZLE_DATABASE_ENABLED ` +
          'is not true; closure stays off (fail-to-Prisma).',
      );
      configuredEnabled = false;
      source = 'master-off';
    }

    return { key, configuredEnabled, source, cohort };
  }

  #isKnown(key: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.#registry, key);
  }

  #unknownKey(key: string, where: string): void {
    if (!this.#production) throw new UnknownClosureError(key);
    if (!this.#warnedUnknown.has(key)) {
      this.#warnedUnknown.add(key);
      this.#warn(
        `Unknown Drizzle closure flag "${key}" in ${where}; ` +
          'treating as off (fail-to-Prisma).',
      );
    }
  }

  #validateRegistry(): void {
    for (const [key, definition] of Object.entries(this.#registry)) {
      if (!CLOSURE_KEY_PATTERN.test(key)) {
        throw new Error(
          `Invalid closure key "${key}": expected lower-case ` +
            '<module>.<closure> dot path.',
        );
      }
      for (const required of definition.requires ?? []) {
        if (!this.#isKnown(required)) {
          throw new Error(
            `Closure "${key}" requires unregistered closure "${required}".`,
          );
        }
      }
    }
    // Cycle check (DFS): a requires-cycle could never enable and
    // would recurse at evaluation time.
    const done = new Set<string>();
    const visit = (key: string, path: string[]): void => {
      if (done.has(key)) return;
      if (path.includes(key)) {
        throw new Error(
          `Closure requires-cycle: ${[...path, key].join(' -> ')}`,
        );
      }
      for (const required of this.#registry[key]?.requires ?? []) {
        visit(required, [...path, key]);
      }
      done.add(key);
    };
    for (const key of Object.keys(this.#registry)) visit(key, []);
  }
}
