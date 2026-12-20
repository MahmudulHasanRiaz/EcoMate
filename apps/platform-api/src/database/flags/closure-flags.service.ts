import { Injectable, Logger } from '@nestjs/common';
import {
  CLOSURE_KEY_PATTERN,
  PLATFORM_CLOSURE_REGISTRY,
  closureOverrideEnvName,
  type ClosureDefinition,
  type PlatformClosureKey,
} from './closure-flags.registry';

/**
 * Platform closure-level rollout flags (PLATFORM-INFRA-DESIGN §6, D3).
 * Env-driven, mirroring the backend shape under the PLATFORM_DRIZZLE_*
 * prefix; no tenant-cohort dimension (flip = all operators):
 *
 *   PLATFORM_DRIZZLE_DATABASE_ENABLED=true   master gate (facade on/off)
 *   PLATFORM_DRIZZLE_CLOSURES=leads.reads    closures enabled
 *   PLATFORM_DRIZZLE_CLOSURE_LEADS_READS=true|false
 *                                           per-closure override, wins
 *                                           over the list both ways
 *
 * Semantics, fail-to-Prisma everywhere:
 * - Default off. Only exact 'true' (case-insensitive, trimmed) enables.
 * - Master gate off => every closure off, however configured (the
 *   facade would throw DatabaseDisabledError otherwise). isEnabled
 *   therefore requires the master flag.
 * - Unknown closure key (typo in code or env): throw in dev/test;
 *   warn + off in production. Note staging runs NODE_ENV=production,
 *   so staging gets warn + off.
 * - `requires` dependencies must also be enabled.
 *
 * A flip is an env change + restart. Construction emits one structured
 * audit line per closure, so every process's flip state is in its
 * boot log.
 */

export class UnknownClosureError extends Error {
  constructor(key: string) {
    super(
      `Unknown platform Drizzle closure flag "${key}". Register it in ` +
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
  /** Configured on/off after master-gate + dependency-independent rules. */
  configuredEnabled: boolean;
  source: ClosureFlagSource;
}

export interface ClosureFlagsOptions {
  env?: NodeJS.ProcessEnv;
  /** Registry override — tests and future registries. */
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
  readonly #masterEnabled: boolean;
  readonly #production: boolean;
  readonly #warn: (line: string) => void;
  readonly #warnedUnknown = new Set<string>();

  constructor(options: ClosureFlagsOptions = {}) {
    const env = options.env ?? process.env;
    this.#registry = options.registry ?? PLATFORM_CLOSURE_REGISTRY;
    this.#production = (options.nodeEnv ?? env.NODE_ENV) === 'production';
    const logger = new Logger(ClosureFlagsService.name);
    const audit = options.auditLog ?? ((line) => logger.log(line));
    this.#warn = options.warnLog ?? ((line) => logger.warn(line));

    this.#validateRegistry();

    this.#masterEnabled =
      parseBool(env.PLATFORM_DRIZZLE_DATABASE_ENABLED) === true;
    if (isInvalidBool(env.PLATFORM_DRIZZLE_DATABASE_ENABLED)) {
      this.#warn(
        `PLATFORM_DRIZZLE_DATABASE_ENABLED="${env.PLATFORM_DRIZZLE_DATABASE_ENABLED}" ` +
          'is not true/false; treating as false (fail-to-Prisma).',
      );
    }

    const listed = new Set<string>();
    for (const key of parseList(env.PLATFORM_DRIZZLE_CLOSURES)) {
      if (this.#isKnown(key)) {
        listed.add(key);
      } else {
        this.#unknownKey(key, 'PLATFORM_DRIZZLE_CLOSURES');
      }
    }

    for (const key of Object.keys(this.#registry)) {
      const state = this.#resolveState(key, env, listed);
      this.#states.set(key, state);
      audit(
        JSON.stringify({
          event: 'platform.drizzle.closure_flag',
          key,
          enabled: state.configuredEnabled,
          source: state.source,
          masterEnabled: this.#masterEnabled,
          nodeEnv: options.nodeEnv ?? env.NODE_ENV ?? 'development',
        }),
      );
    }
  }

  /** Master gate state (PLATFORM_DRIZZLE_DATABASE_ENABLED). */
  get masterEnabled(): boolean {
    return this.#masterEnabled;
  }

  /**
   * Is this closure served by Drizzle? False always means: Prisma
   * path. Requires the master gate. Evaluate once per
   * closure/operation, never per query inside a tx.
   */
  isEnabled(key: PlatformClosureKey): boolean {
    // Runtime guard for untyped/cast callers; typed callers cannot
    // pass an unregistered key at all.
    if (!this.#isKnown(key)) {
      this.#unknownKey(key, 'isEnabled');
      return false;
    }
    return this.#enabledFor(key, new Set());
  }

  /** Backend-shape alias. */
  isClosureEnabled(key: PlatformClosureKey): boolean {
    return this.isEnabled(key);
  }

  /** Boot-time configured state of every registered closure. */
  snapshot(): readonly ClosureFlagState[] {
    return [...this.#states.values()];
  }

  #enabledFor(key: string, visiting: Set<string>): boolean {
    const state = this.#states.get(key);
    if (!state || !state.configuredEnabled) return false;
    if (visiting.has(key)) return false;
    visiting.add(key);
    for (const required of this.#registry[key]?.requires ?? []) {
      if (!this.#enabledFor(required, visiting)) return false;
    }
    return true;
  }

  #resolveState(
    key: string,
    env: NodeJS.ProcessEnv,
    listed: ReadonlySet<string>,
  ): ClosureFlagState {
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

    if (configuredEnabled && !this.#masterEnabled) {
      this.#warn(
        `Closure "${key}" is configured on but ` +
          'PLATFORM_DRIZZLE_DATABASE_ENABLED is not true; closure ' +
          'stays off (fail-to-Prisma).',
      );
      configuredEnabled = false;
      source = 'master-off';
    }

    return { key, configuredEnabled, source };
  }

  #isKnown(key: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.#registry, key);
  }

  #unknownKey(key: string, where: string): void {
    if (!this.#production) throw new UnknownClosureError(key);
    if (!this.#warnedUnknown.has(key)) {
      this.#warnedUnknown.add(key);
      this.#warn(
        `Unknown platform Drizzle closure flag "${key}" in ${where}; ` +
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
