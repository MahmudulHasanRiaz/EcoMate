import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool, type PoolClient } from 'pg';
import {
  assertValidPlatformContext,
  isMintedPlatformContext,
} from './context';
import {
  parseDatabaseConfig,
  type DatabaseConfig,
} from './database.config';
import {
  CommitUnknownError,
  DatabaseDisabledError,
  DatabaseNotConfiguredError,
  InvalidPlatformContextError,
  NestedContextError,
  PlatformAuditError,
  StaleTxError,
} from './database.errors';
import {
  PLATFORM_AUDIT_ACTOR_OVERRIDE_PURPOSES,
  PLATFORM_AUDIT_NULL_PURPOSES,
  PLATFORM_SECRET_PURPOSES,
} from './database.types';
import type {
  PlatformAuditDescriptor,
  PlatformContext,
  PlatformTx,
  WithPlatformOptions,
} from './database.types';

/**
 * Platform database facade (PLATFORM-INFRA-DESIGN §1-§5, D1-D8).
 * Additive and flag-off safe: Prisma is untouched, the pool is created
 * lazily on first use, and with the master flag off every call throws
 * DatabaseDisabledError before any pool exists.
 *
 * One entry point only — withPlatform. No withTenant/withSystemLookup
 * in platform-api; tenant-DB access stays HTTP/internal-service calls.
 * One shared pg Pool per process (max 5 during coexistence, §5); the
 * Drizzle instance is created per checked-out client, inside the
 * transaction, and is never exported.
 *
 * Normative BEGIN sequence, no reordering:
 *   checkout -> BEGIN ISOLATION LEVEL READ COMMITTED [READ ONLY]
 *   -> SELECT set_config('app.context_mode',$1,true),
 *             set_config('app.platform_purpose',$2,true),
 *             set_config('app.operator_id',$3,true)   (parameter-bound)
 *   -> SET LOCAL timeouts (via set_config, tx-local)
 *   -> work -> [in-tx AuditLog insert] -> COMMIT/ROLLBACK
 * No session set, no finally-reset, no sql.raw, no startup -c options.
 * The GUCs are defence-in-depth + future policy hooks; no policy reads
 * them today and they are not isolation proof on the platform DB.
 *
 * Audit (D1): write/money closures MUST pass an audit descriptor; the
 * AuditLog row is inserted in the same tx after the mutation. Audit
 * failure rolls back the mutation (fail-closed). Reads carry no audit
 * row; audited export uses operationClass 'write' + audit + a read
 * closure, so no audit = no export. Packet41-E exception: explicit
 * `audit: null` (or resolver returning null) only for
 * PLATFORM_AUDIT_NULL_PURPOSES under operator identity +
 * operationClass 'write' — Prisma-unaudited claim legs; every
 * other null/omitted audit still throws, and a resolver-null
 * outside the allowlist rolls the mutation back.
 *
 * Known coexistence gaps (do not paper over): runtime still connects
 * on PLATFORM_DATABASE_URL (superuser posture) until the §7 role-split
 * packet moves the pool to PLATFORM_APP_DATABASE_URL / platform_app
 * (+ platform_public INSERT-only for public capture, append-only
 * AuditLog grants). Append-only audit is code-level only until then.
 */

/** Minimal pool/client surface; the real pg Pool satisfies it. */
export interface PgClientLike {
  query(
    text: string,
    params?: readonly unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
  release(err?: Error): void;
}

export interface PgPoolLike {
  connect(): Promise<PgClientLike>;
  end(): Promise<void>;
}

/** Internal Drizzle handle bound to one checked-out client. Never exported. */
type DrizzleLike = Pick<
  NodePgDatabase,
  'execute' | 'select' | 'insert' | 'update' | 'delete' | 'with' | '$with'
>;

export interface PlatformDatabaseServiceOptions {
  config?: DatabaseConfig;
  /** Test seam: inject a fake pool. Production leaves this unset. */
  pool?: PgPoolLike;
  /** Test seam: inject a fake Drizzle factory. */
  drizzleFactory?: (client: PgClientLike) => DrizzleLike;
  /** Whole-tx retry backoff base (ms); tests set 0. Default 25. */
  retryBaseDelayMs?: number;
}

const AUDIT_INSERT_SQL =
  'INSERT INTO "AuditLog" ' +
  '("id", "actorType", "actorId", "tenantId", "action", "entity", ' +
  '"entityId", "before", "after", "ip", "userAgent") ' +
  'VALUES ($1, $2::"AuditActorType", $3, $4, $5, $6, $7, ' +
  '$8::jsonb, $9::jsonb, $10, $11)';

/** 40001 serialization_failure, 40P01 deadlock_detected. */
const RETRYABLE_SQLSTATES = new Set(['40001', '40P01']);
const DEFAULT_MAX_ATTEMPTS = 3;

export class PlatformDatabaseService {
  readonly #logger = new Logger(PlatformDatabaseService.name);
  readonly #config: DatabaseConfig;
  readonly #drizzleFactory: (client: PgClientLike) => DrizzleLike;
  readonly #retryBaseDelayMs: number;
  #pool?: PgPoolLike;
  #ownsPool = false;

  /**
   * Detection-only nesting guard: records that a withPlatform tx is
   * active so a nested call hard-throws (platform closures are leaf
   * operations; multi-step work is sequential top-level calls,
   * savepoints via the tx handle inside one closure). It never
   * supplies identity to a query — identity comes from the explicit
   * minted context and the tx-local GUCs.
   */
  readonly #active = new AsyncLocalStorage<PlatformContext>();

  constructor(options: PlatformDatabaseServiceOptions = {}) {
    this.#config = options.config ?? parseDatabaseConfig();
    this.#pool = options.pool;
    this.#retryBaseDelayMs = options.retryBaseDelayMs ?? 25;
    this.#drizzleFactory =
      options.drizzleFactory ?? ((client) => drizzle(client as PoolClient));
  }

  /**
   * Run one platform closure in one transaction under a minted
   * context. operationClass 'read' opens a READ ONLY tx; 'write' /
   * 'money' open read-write and require an audit descriptor (D1).
   * No external calls (mail, ad-dispatch, Turnstile, Redis) inside
   * fn — collect intents, dispatch after commit.
   */
  async withPlatform<T>(
    ctx: PlatformContext,
    fn: (tx: PlatformTx) => Promise<T>,
    options: WithPlatformOptions<T> = {},
  ): Promise<T> {
    // Flag-off first: throws before validation and before any pool
    // creation, so flag-off is zero-behaviour (design §6).
    if (!this.#config.enabled) {
      throw new DatabaseDisabledError();
    }
    if (!isMintedPlatformContext(ctx)) {
      throw new InvalidPlatformContextError(
        'withPlatform requires a context minted by context.ts ' +
          '(mintOperatorContext / mintPublicCaptureContext / ' +
          'mintSystemContext); fabricated contexts are rejected',
      );
    }
    assertValidPlatformContext(ctx);
    assertAuditShape(ctx, options.audit);

    const active = this.#active.getStore();
    if (active) {
      throw new NestedContextError(
        `withPlatform("${ctx.purpose}") nested inside ` +
          `withPlatform("${active.purpose}"); platform closures are ` +
          'leaf operations — use sequential top-level calls',
      );
    }

    const statementTimeoutMs = this.#timeout(
      options.statementTimeoutMs,
      this.#config.statementTimeoutMs,
    );
    const lockTimeoutMs = this.#timeout(
      options.lockTimeoutMs,
      this.#config.lockTimeoutMs,
    );
    if (lockTimeoutMs >= statementTimeoutMs) {
      throw new Error(
        'lockTimeoutMs must be below statementTimeoutMs (timeout hierarchy)',
      );
    }

    // Whole-tx retry only, fresh checkout + full BEGIN sequence per
    // attempt. Money never auto-retries without an idempotency key.
    const maxAttempts =
      ctx.operationClass === 'money' && !options.idempotencyKey
        ? 1
        : Math.max(
            1,
            Math.floor(options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS),
          );

    let attempt = 0;
    for (;;) {
      attempt += 1;
      try {
        return await this.#runTx(ctx, fn, options, {
          statementTimeoutMs,
          lockTimeoutMs,
        });
      } catch (err) {
        if (
          attempt >= maxAttempts ||
          err instanceof CommitUnknownError ||
          !isRetryable(err)
        ) {
          throw err;
        }
        const backoff =
          this.#retryBaseDelayMs * 2 ** (attempt - 1) +
          Math.random() * this.#retryBaseDelayMs;
        this.#logger.warn(
          `withPlatform("${ctx.purpose}") attempt ${attempt} failed ` +
            `with retryable SQLSTATE ${sqlStateOf(err)}; retrying ` +
            `whole tx (attempt ${attempt + 1}/${maxAttempts})`,
        );
        if (backoff > 0) {
          await new Promise((resolve) => setTimeout(resolve, backoff));
        }
      }
    }
  }

  /** Health probe: SELECT 1 on the pool (no context, no data). */
  async ping(): Promise<void> {
    const client = await this.#getPool().connect();
    try {
      await client.query('SELECT 1');
    } finally {
      client.release();
    }
  }

  /** Nest lifecycle: drain the pool if this service created it. An
   *  injected pool stays the caller's to end (backend semantics). */
  async onModuleDestroy(): Promise<void> {
    if (this.#pool && this.#ownsPool) {
      const pool = this.#pool;
      this.#pool = undefined;
      this.#ownsPool = false;
      await pool.end();
    }
  }

  #timeout(override: number | undefined, fallback: number): number {
    if (override === undefined) return fallback;
    if (!Number.isFinite(override) || override <= 0) {
      throw new Error(`Invalid timeout override: ${override}`);
    }
    return Math.floor(override);
  }

  #getPool(): PgPoolLike {
    if (!this.#pool) {
      if (!this.#config.connectionString) {
        throw new DatabaseNotConfiguredError();
      }
      const pool = new Pool({
        connectionString: this.#config.connectionString,
        max: this.#config.poolMax,
        idleTimeoutMillis: this.#config.idleTimeoutMillis,
        connectionTimeoutMillis: this.#config.connectionTimeoutMillis,
        application_name: this.#config.applicationName,
        // Session TimeZone pinned UTC. NOTE: no app.* startup option
        // here — that pattern is banned; GUCs are tx-local only.
        options: '-c TimeZone=UTC',
      });
      pool.on('error', (err) => {
        this.#logger.error(`Idle pool client error: ${err.message}`);
      });
      this.#pool = pool as unknown as PgPoolLike;
      this.#ownsPool = true;
    }
    return this.#pool;
  }

  async #runTx<T>(
    ctx: PlatformContext,
    fn: (tx: PlatformTx) => Promise<T>,
    options: WithPlatformOptions<T>,
    timeouts: { statementTimeoutMs: number; lockTimeoutMs: number },
  ): Promise<T> {
    const readOnly = ctx.operationClass === 'read';
    const client = await this.#getPool().connect();
    let alive = true;
    let destroyClient = false;
    let committing = false;
    const facade = this.#makeFacade(client, ctx, () => alive);
    try {
      await client.query(
        'BEGIN ISOLATION LEVEL READ COMMITTED' +
          (readOnly ? ' READ ONLY' : ''),
      );
      await client.query(
        `SELECT set_config('app.context_mode', $1, true), ` +
          `set_config('app.platform_purpose', $2, true), ` +
          `set_config('app.operator_id', $3, true)`,
        [
          'platform',
          ctx.purpose,
          ctx.identity.kind === 'operator' ? ctx.identity.operatorId : '',
        ],
      );
      await client.query(
        `SELECT set_config('statement_timeout', $1, true), ` +
          `set_config('lock_timeout', $2, true), ` +
          `set_config('idle_in_transaction_session_timeout', $3, true)`,
        [
          `${timeouts.statementTimeoutMs}ms`,
          `${timeouts.lockTimeoutMs}ms`,
          `${this.#config.idleInTransactionTimeoutMs}ms`,
        ],
      );
      const result = await this.#active.run(ctx, () => fn(facade));
      if (options.audit !== undefined) {
        const descriptor =
          typeof options.audit === 'function'
            ? options.audit(result)
            : options.audit;
        if (descriptor === null) {
          // Packet41-E audit-null: re-check at insert time so a
          // resolver cannot smuggle null past the pre-tx shape
          // check; throwing here rolls the mutation back.
          assertAuditNullAllowed(ctx);
        } else {
          await this.#insertAudit(client, ctx, descriptor);
        }
      }
      committing = true;
      await client.query('COMMIT');
      return result;
    } catch (err) {
      if (committing) {
        // Outcome unknown: destroy the client, never retry blind.
        destroyClient = true;
        throw new CommitUnknownError(err);
      }
      try {
        await client.query('ROLLBACK');
      } catch (rollbackErr) {
        // Connection state unknown: destroy, never return to pool.
        destroyClient = true;
        this.#logger.error(
          `ROLLBACK failed, destroying client: ${
            rollbackErr instanceof Error
              ? rollbackErr.message
              : String(rollbackErr)
          }`,
        );
      }
      throw err;
    } finally {
      alive = false;
      client.release(
        destroyClient ? new Error('transaction state unknown') : undefined,
      );
    }
  }

  /**
   * In-tx AuditLog insert (D1). "AuditLog"."id" is TEXT with no DB
   * default (Prisma @default(uuid()) is client-side), so the id is
   * generated here; "createdAt" has DEFAULT CURRENT_TIMESTAMP.
   * actorType: operator -> PLATFORM, public-capture/system -> SYSTEM
   * with actorId NULL (design §3/§4). P12-D gated override: a
   * secret-purpose system closure may pass descriptor.actorId
   * (known PlatformUser, e.g. login) -> PLATFORM + that actorId,
   * matching today's Prisma audit attribution; rejected elsewhere.
   */
  async #insertAudit(
    client: PgClientLike,
    ctx: PlatformContext,
    descriptor: PlatformAuditDescriptor,
  ): Promise<void> {
    try {
      assertAuditDescriptor(descriptor);
      assertAuditActorOverride(ctx, descriptor);
      await client.query(AUDIT_INSERT_SQL, [
        randomUUID(),
        ctx.identity.kind === 'operator' || descriptor.actorId
          ? 'PLATFORM'
          : 'SYSTEM',
        ctx.identity.kind === 'operator'
          ? ctx.identity.operatorId
          : (descriptor.actorId ?? null),
        descriptor.tenantId ?? ctx.tenantIds?.[0] ?? null,
        descriptor.action,
        descriptor.entity,
        descriptor.entityId,
        descriptor.before === undefined
          ? null
          : JSON.stringify(descriptor.before),
        descriptor.after === undefined
          ? null
          : JSON.stringify(descriptor.after),
        ctx.ip ?? null,
        ctx.userAgent ?? null,
      ]);
    } catch (err) {
      throw new PlatformAuditError(err);
    }
  }

  #makeFacade(
    client: PgClientLike,
    ctx: PlatformContext,
    isAlive: () => boolean,
  ): PlatformTx {
    const db = this.#drizzleFactory(client);
    const assertAlive = (): void => {
      if (!isAlive()) throw new StaleTxError();
    };
    const facade: PlatformTx = {
      __brand: 'PlatformTx',
      purpose: ctx.purpose,
      operationClass: ctx.operationClass,
      accessMode: ctx.operationClass === 'read' ? 'read-only' : 'read-write',
      async query(text, params = []) {
        assertAlive();
        if (!text?.trim()) {
          throw new Error('tx.query requires non-empty SQL text');
        }
        const result = await client.query(text, params);
        return result.rows as never;
      },
      execute: ((query: never) => {
        assertAlive();
        return db.execute(query);
      }) as PlatformTx['execute'],
      select: ((...args: never[]) => {
        assertAlive();
        return (db.select as (...a: never[]) => unknown)(...args);
      }) as PlatformTx['select'],
      insert: ((...args: never[]) => {
        assertAlive();
        return (db.insert as (...a: never[]) => unknown)(...args);
      }) as PlatformTx['insert'],
      update: ((...args: never[]) => {
        assertAlive();
        return (db.update as (...a: never[]) => unknown)(...args);
      }) as PlatformTx['update'],
      delete: ((...args: never[]) => {
        assertAlive();
        return (db.delete as (...a: never[]) => unknown)(...args);
      }) as PlatformTx['delete'],
      with: ((...args: never[]) => {
        assertAlive();
        return (db.with as (...a: never[]) => unknown)(...args);
      }) as PlatformTx['with'],
      $with: ((...args: never[]) => {
        assertAlive();
        return (db.$with as (...a: never[]) => unknown)(...args);
      }) as PlatformTx['$with'],
    };
    return facade;
  }
}

function assertAuditShape<T>(
  ctx: PlatformContext,
  audit: WithPlatformOptions<T>['audit'],
): void {
  if (ctx.operationClass === 'read') {
    if (audit !== undefined) {
      throw new InvalidPlatformContextError(
        'operationClass "read" opens a READ ONLY tx and cannot carry ' +
          'an audit descriptor; audited reads (e.g. leads.export) use ' +
          'operationClass "write" with a read closure (design §4)',
      );
    }
    return;
  }
  if (audit === undefined) {
    throw new InvalidPlatformContextError(
      `operationClass "${ctx.operationClass}" requires an audit ` +
        'descriptor (D1 fail-closed: no audit, no mutation)',
    );
  }
  if (audit === null) {
    assertAuditNullAllowed(ctx);
    return;
  }
  if (typeof audit !== 'function') {
    assertAuditDescriptor(audit);
    assertAuditActorOverride(ctx, audit);
  }
}

/**
 * Packet41-E: explicit audit-null is allowed ONLY for an
 * enumerated PLATFORM_AUDIT_NULL_PURPOSES purpose, operator
 * identity, operationClass 'write'. Money, system and
 * public-capture writes can never be audit-null.
 */
function assertAuditNullAllowed(ctx: PlatformContext): void {
  if (
    ctx.operationClass !== 'write' ||
    ctx.identity.kind !== 'operator' ||
    !PLATFORM_AUDIT_NULL_PURPOSES.has(ctx.purpose)
  ) {
    throw new InvalidPlatformContextError(
      'audit: null is allowed only for PLATFORM_AUDIT_NULL_PURPOSES ' +
        'under operator identity with operationClass "write" ' +
        `(got purpose "${ctx.purpose}", identity "${ctx.identity.kind}", ` +
        `operationClass "${ctx.operationClass}"; D1 fail-closed)`,
    );
  }
}

const AUDIT_ACTOR_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * P12-D: descriptor.actorId is honoured ONLY for secret purposes
 * (or PLATFORM_AUDIT_ACTOR_OVERRIDE_PURPOSES, packet33-C
 * 'audit.write') under system identity (pre-auth flow acting on
 * a known user / standalone audit writer recording its actor).
 * Any other use throws — an operator closure already carries its
 * actor, and a non-secret system closure must stay SYSTEM/NULL so
 * attribution cannot be forged by an ordinary job.
 */
function assertAuditActorOverride(
  ctx: PlatformContext,
  descriptor: PlatformAuditDescriptor,
): void {
  if (descriptor.actorId === undefined) return;
  if (
    ctx.identity.kind !== 'system' ||
    (!PLATFORM_SECRET_PURPOSES.has(ctx.purpose) &&
      !PLATFORM_AUDIT_ACTOR_OVERRIDE_PURPOSES.has(ctx.purpose)) ||
    typeof descriptor.actorId !== 'string' ||
    !AUDIT_ACTOR_UUID_RE.test(descriptor.actorId)
  ) {
    throw new InvalidPlatformContextError(
      'Audit descriptor actorId override is allowed only for ' +
        'secret/audit-override purposes under system identity, as a PlatformUser ' +
        `UUID (got purpose "${ctx.purpose}", identity ` +
        `"${ctx.identity.kind}")`,
    );
  }
}

function assertAuditDescriptor(
  descriptor: PlatformAuditDescriptor,
): void {
  if (
    !descriptor ||
    typeof descriptor.action !== 'string' ||
    !descriptor.action.trim() ||
    typeof descriptor.entity !== 'string' ||
    !descriptor.entity.trim() ||
    (descriptor.entityId !== null &&
      typeof descriptor.entityId !== 'string')
  ) {
    throw new InvalidPlatformContextError(
      'Audit descriptor requires non-empty action/entity and an ' +
        'entityId (string or null)',
    );
  }
}

/** SQLSTATE from a pg error, incl. Drizzle-wrapped (cause) shape. */
function sqlStateOf(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string') return code;
  const cause = (err as { cause?: unknown }).cause;
  if (cause && typeof cause === 'object') {
    const causeCode = (cause as { code?: unknown }).code;
    if (typeof causeCode === 'string') return causeCode;
  }
  return undefined;
}

function isRetryable(err: unknown): boolean {
  const code = sqlStateOf(err);
  return code !== undefined && RETRYABLE_SQLSTATES.has(code);
}
