import { AsyncLocalStorage } from 'node:async_hooks';
import {
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool, type PoolClient } from 'pg';
import {
  parseDatabaseConfig,
  type DatabaseConfig,
} from './database.config';
import {
  ContextModeUpgradeError,
  DatabaseDisabledError,
  DatabaseNotConfiguredError,
  ImpersonationError,
  ImpersonationMoneyBanError,
  InvalidLookupPurposeError,
  InvalidPlatformContextError,
  InvalidTenantIdError,
  NestedContextError,
  PlatformAuditError,
  PlatformAuditNotConfiguredError,
  StaleTxError,
} from './database.errors';
import {
  IMPERSONATION_MAX_MS,
  SYSTEM_LOOKUP_PURPOSES,
  type AccessMode,
  type ImpersonationMeta,
  type IsolationLevel,
  type LookupTx,
  type OperationClass,
  type PlatformAuditMeta,
  type PlatformAuditSink,
  type PlatformTx,
  type SystemLookupPurpose,
  type TenantTx,
  type TenantTxOptions,
  type TxFacade,
} from './database.types';

/**
 * Foundation database facade for the Prisma -> Drizzle migration
 * (PLAN-v3 §3, DEC-1/DEC-10). Additive and flag-off safe: Prisma is
 * untouched, nothing imports this yet, and the pool is created lazily
 * on first use; when enabled, onModuleInit pre-warms <=4 clients
 * (non-fatal on failure) so construction/boot can never break.
 *
 * One shared pg Pool per process (§3.9); the Drizzle instance is created
 * per checked-out client, inside the transaction, and is never exported
 * (§3.4 bare-db ban). Tenant scope is set tx-locally as the first
 * statement after BEGIN:
 *   SELECT set_config('app.tenant_id', $1, true)
 * No session-level set, no `-c app.tenant_id=` startup option, no
 * sql.raw interpolation of the tenant id. Same contract the future
 * Rust/SQLx service will use (Boss principle §1.5.9).
 *
 * Known foundation gaps (later T1 workstreams, do not paper over):
 * - tenantId provenance: callers must pass an id from a validated
 *   context (session claim / domain resolution / job re-validation,
 *   §3.2). Branded context minters + tenant-status recheck inside the
 *   tx land with the tenancy conversion; here we validate shape only
 *   and reject fallback/default UUIDs.
 * - Role split (§3.8): platform/lookup still share the tenant pool/role
 *   and run fail-closed under RLS until ecomate_platform_* /
 *   ecomate_lookup credentials exist.
 * - Platform audit is a sink seam, not yet the append-only in-tx audit
 *   row (§3.11); withPlatform refuses to run without a sink.
 * - Per-tenant concurrency cap (§3.9/DEC-12) sized in Track P.
 */

// Tenant ids are platform UUIDs; anything else is rejected before checkout.
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Banned fallback/default tenant ids (§3.2): the Prisma-era test fallback
// and the nil UUID must never reach a query through this facade.
const BANNED_TENANT_IDS = new Set([
  '00000000-0000-4000-8000-000000000000',
  '00000000-0000-0000-0000-000000000000',
]);

const ISOLATION_SQL: Record<IsolationLevel, string> = {
  'read committed': 'READ COMMITTED',
  'repeatable read': 'REPEATABLE READ',
  serializable: 'SERIALIZABLE',
};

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
  'execute' | 'select' | 'selectDistinct' | 'insert' | 'update' | 'delete' | 'with' | '$with'
>;

export interface DatabaseServiceOptions {
  config?: DatabaseConfig;
  /** Test seam: inject a fake pool. Production leaves this unset. */
  pool?: PgPoolLike;
  /** Test seam: inject a fake Drizzle factory. */
  drizzleFactory?: (client: PgClientLike) => DrizzleLike;
  auditSink?: PlatformAuditSink;
}

type ContextKind = 'tenant' | 'platform' | 'lookup';

interface ActiveContext {
  kind: ContextKind;
  tenantId?: string;
  accessMode: AccessMode;
  facade: TxFacade;
}

interface TxSpec {
  kind: ContextKind;
  accessMode: AccessMode;
  isolationLevel: IsolationLevel;
  statementTimeoutMs: number;
  lockTimeoutMs: number;
  /** Tx-local GUCs set in ONE statement after BEGIN (with timeouts). */
  gucs: ReadonlyArray<readonly [name: string, value: string]>;
  facadeExtras: Record<string, unknown>;
}

export class DatabaseService implements OnModuleInit, OnModuleDestroy {
  readonly #logger = new Logger(DatabaseService.name);
  readonly #config: DatabaseConfig;
  readonly #auditSink?: PlatformAuditSink;
  readonly #drizzleFactory: (client: PgClientLike) => DrizzleLike;
  #pool?: PgPoolLike;
  #ownsPool = false;

  /**
   * Detection-only nesting guard (§3.3): records the active context so a
   * nested call that forgot to pass its tx is caught. It never supplies
   * tenant identity to a query — identity comes from the explicit
   * withTenant argument and the tx-local GUC. Removing it would change
   * no query behaviour, only lose the nesting check.
   */
  readonly #active = new AsyncLocalStorage<ActiveContext>();

  constructor(options: DatabaseServiceOptions = {}) {
    this.#config = options.config ?? parseDatabaseConfig();
    this.#auditSink = options.auditSink;
    this.#pool = options.pool;
    this.#drizzleFactory =
      options.drizzleFactory ??
      ((client) => drizzle(client as PoolClient));
    // G1: Nest does not invoke lifecycle hooks on useFactory providers
    // (proven staging 2026-12-18: no pool_prewarm boot line), so trigger
    // pre-warm from construction. Fire-and-forget, non-fatal; injected
    // test pools skip it so spec connect counts stay exact.
    if (!options.pool) {
      void this.onModuleInit();
    }
  }

  /**
   * Tenant-scoped transaction. `tenantId` must come from a validated
   * context (see class doc); missing/invalid/fallback ids throw before
   * any pool checkout. Nested same-tenant calls reuse the open tx;
   * a different tenant or kind hard-throws (§3.3).
   */
  async withTenant<T>(
    tenantId: string,
    fn: (tx: TenantTx) => Promise<T>,
    options: TenantTxOptions = {},
  ): Promise<T> {
    this.#assertEnabled();
    assertValidTenantId(tenantId);
    const accessMode = options.accessMode ?? 'read-write';
    assertImpersonation(options.impersonation, options.operationClass);

    const active = this.#active.getStore();
    if (active) {
      if (active.kind !== 'tenant' || active.tenantId !== tenantId) {
        throw new NestedContextError(
          `withTenant(${tenantId}) nested inside ${active.kind} context` +
            (active.tenantId ? ` for tenant ${active.tenantId}` : '') +
            '; cross-tenant work must be sequential top-level calls or withPlatform',
        );
      }
      if (accessMode === 'read-write' && active.accessMode === 'read-only') {
        throw new ContextModeUpgradeError();
      }
      return fn(active.facade as TenantTx);
    }

    return this.#runTx<T>(
      {
        kind: 'tenant',
        accessMode,
        isolationLevel: options.isolationLevel ?? 'read committed',
        statementTimeoutMs: this.#timeout(
          options.statementTimeoutMs,
          this.#config.statementTimeoutMs,
        ),
        lockTimeoutMs: this.#timeout(
          options.lockTimeoutMs,
          this.#config.lockTimeoutMs,
        ),
        gucs: [['app.tenant_id', tenantId]],
        facadeExtras: { __brand: 'TenantTx', tenantId, accessMode },
      },
      tenantId,
      fn as (tx: TxFacade) => Promise<T>,
    );
  }

  /**
   * Operator/platform cross-tenant work (§3.11). Mandatory audit:
   * intent is recorded before the operation (fail-closed), completion
   * after COMMIT/ROLLBACK. No app.tenant_id is set — tenant tables stay
   * fail-closed under RLS until platform roles/policies land (§3.8).
   */
  async withPlatform<T>(
    meta: PlatformAuditMeta,
    fn: (tx: PlatformTx) => Promise<T>,
  ): Promise<T> {
    this.#assertEnabled();
    if (!meta?.operatorId?.trim() || !meta?.purpose?.trim()) {
      throw new InvalidPlatformContextError(
        'withPlatform requires operatorId and purpose',
      );
    }
    const operationClass: OperationClass = meta.operationClass ?? 'read';
    assertImpersonation(meta.impersonation, operationClass);
    for (const tenantId of meta.tenantIds ?? []) {
      assertValidTenantId(tenantId);
    }
    if (!this.#auditSink) {
      throw new PlatformAuditNotConfiguredError();
    }
    this.#assertTopLevel('platform');

    const auditBase = {
      operatorId: meta.operatorId,
      purpose: meta.purpose,
      operationClass,
      tenantIds: meta.tenantIds ?? [],
      impersonation: meta.impersonation
        ? {
            operatorId: meta.impersonation.operatorId,
            reason: meta.impersonation.reason,
            expiresAt: new Date(meta.impersonation.expiresAt).toISOString(),
          }
        : undefined,
    };
    try {
      await this.#auditSink({ ...auditBase, phase: 'intent', at: new Date() });
    } catch (err) {
      throw new PlatformAuditError('intent', err);
    }

    const accessMode: AccessMode =
      operationClass === 'read' ? 'read-only' : 'read-write';
    let outcome: 'success' | 'failure' = 'failure';
    try {
      const result = await this.#runTx<T>(
        {
          kind: 'platform',
          accessMode,
          isolationLevel: meta.isolationLevel ?? 'read committed',
          statementTimeoutMs: this.#timeout(
            meta.statementTimeoutMs,
            this.#config.statementTimeoutMs,
          ),
          lockTimeoutMs: this.#timeout(
            meta.lockTimeoutMs,
            this.#config.lockTimeoutMs,
          ),
          gucs: [
            ['app.context_mode', 'platform'],
            ['app.platform_purpose', meta.purpose],
          ],
          facadeExtras: { __brand: 'PlatformTx', accessMode },
        },
        undefined,
        fn as (tx: TxFacade) => Promise<T>,
      );
      outcome = 'success';
      return result;
    } finally {
      try {
        await this.#auditSink({
          ...auditBase,
          phase: 'completion',
          outcome,
          at: new Date(),
        });
      } catch (err) {
        // Data may already be committed; surface loudly, never swallow.
        this.#logger.error(
          `Platform audit completion write failed (outcome=${outcome}, purpose=${meta.purpose})`,
        );
        throw new PlatformAuditError('completion', err);
      }
    }
  }

  /**
   * Pre-tenant resolution only (domain/webhook/session/status, §3.10).
   * Always read-only; purpose is allowlisted. Unresolved tenant means
   * the caller rejects — never a default tenant.
   */
  async withSystemLookup<T>(
    purpose: SystemLookupPurpose,
    fn: (tx: LookupTx) => Promise<T>,
  ): Promise<T> {
    this.#assertEnabled();
    if (!SYSTEM_LOOKUP_PURPOSES.includes(purpose)) {
      throw new InvalidLookupPurposeError(purpose);
    }
    this.#assertTopLevel('lookup');
    return this.#runTx<T>(
      {
        kind: 'lookup',
        accessMode: 'read-only',
        isolationLevel: 'read committed',
        statementTimeoutMs: this.#config.statementTimeoutMs,
        lockTimeoutMs: this.#config.lockTimeoutMs,
        gucs: [
          ['app.context_mode', 'system-lookup'],
          ['app.lookup_purpose', purpose],
        ],
        facadeExtras: { __brand: 'LookupTx', accessMode: 'read-only', purpose },
      },
      undefined,
      fn as (tx: TxFacade) => Promise<T>,
    );
  }

  /**
   * Nest lifecycle (G1): pre-warm the pool at boot when enabled so the
   * first user requests don't pay cold-connect (~340ms measured).
   * Non-fatal: a warm-up failure logs and boot continues — the lazy
   * path still works and surfaces real errors on first use.
   */
  async onModuleInit(): Promise<void> {
    const n = Math.min(this.#config.poolPrewarm ?? 4, this.#config.poolMax);
    if (!this.#config.enabled || n <= 0 || !this.#config.connectionString) {
      this.#logger.log(
        `drizzle.pool_prewarm skipped enabled=${this.#config.enabled} n=${n} conn=${Boolean(this.#config.connectionString)}`,
      );
      return;
    }
    try {
      const pool = this.#getPool();
      const clients = await Promise.all(
        Array.from({ length: n }, () => pool.connect()),
      );
      try {
        await Promise.all(clients.map((c) => c.query('SELECT 1')));
      } finally {
        for (const c of clients) c.release();
      }
      this.#logger.log(`drizzle.pool_prewarm clients=${n}`);
    } catch (err) {
      this.#logger.warn(
        `drizzle.pool_prewarm failed (continuing lazy): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /** Nest lifecycle: drain the pool if this service created it. */
  async onModuleDestroy(): Promise<void> {
    if (this.#pool && this.#ownsPool) {
      const pool = this.#pool;
      this.#pool = undefined;
      this.#ownsPool = false;
      await pool.end();
    }
  }

  #assertEnabled(): void {
    if (!this.#config.enabled) {
      throw new DatabaseDisabledError();
    }
  }

  #assertTopLevel(kind: ContextKind): void {
    const active = this.#active.getStore();
    if (active) {
      throw new NestedContextError(
        `with${kind === 'platform' ? 'Platform' : 'SystemLookup'} nested inside ${active.kind} context; ` +
          'context kinds must not nest (§3.3) — use sequential top-level calls',
      );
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
        keepAlive: this.#config.keepAlive ?? true,
        connectionTimeoutMillis: this.#config.connectionTimeoutMillis,
        application_name: this.#config.applicationName,
        // Session TimeZone pinned UTC (§3.9). NOTE: no app.tenant_id
        // startup option here — that Prisma-era pattern is banned (§3.1).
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

  /**
   * Normative BEGIN sequence (§3.1), no reordering:
   * checkout -> BEGIN [isolation] [READ ONLY] -> set_config first
   * statement -> SET LOCAL timeouts (via set_config, tx-local) -> work
   * -> COMMIT/ROLLBACK. The GUC dies with the tx; nothing to reset.
   */
  async #runTx<T>(
    spec: TxSpec,
    tenantId: string | undefined,
    fn: (tx: TxFacade) => Promise<T>,
  ): Promise<T> {
    if (spec.lockTimeoutMs >= spec.statementTimeoutMs) {
      throw new Error(
        'lockTimeoutMs must be below statementTimeoutMs (§3.9 hierarchy)',
      );
    }
    const client = await this.#getPool().connect();
    let alive = true;
    let destroyClient = false;
    const facade = this.#makeFacade(client, spec, () => alive);
    try {
      await client.query(
        `BEGIN ISOLATION LEVEL ${ISOLATION_SQL[spec.isolationLevel]}` +
          (spec.accessMode === 'read-only' ? ' READ ONLY' : ''),
      );
      // One statement for identity GUCs + timeouts (G3: one fewer
      // round trip). All tx-local (is_local=true), all parameter-bound;
      // GUC names are internal constants, never caller input. Timeout
      // GUCs set here govern subsequent statements, as before.
      const gucs: Array<readonly [string, string]> = [
        ...spec.gucs,
        ['statement_timeout', `${spec.statementTimeoutMs}ms`],
        ['lock_timeout', `${spec.lockTimeoutMs}ms`],
        [
          'idle_in_transaction_session_timeout',
          `${this.#config.idleInTransactionTimeoutMs}ms`,
        ],
      ];
      await client.query(
        `SELECT ` +
          gucs
            .map(([name], i) => `set_config('${name}', $${i + 1}, true)`)
            .join(', '),
        gucs.map(([, value]) => value),
      );
      const result = await this.#active.run(
        {
          kind: spec.kind,
          tenantId,
          accessMode: spec.accessMode,
          facade,
        },
        () => fn(facade),
      );
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackErr) {
        // Connection state unknown: destroy, never return to pool (§3.9).
        destroyClient = true;
        this.#logger.error(
          `ROLLBACK failed, destroying client: ${
            rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)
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

  #makeFacade(
    client: PgClientLike,
    spec: TxSpec,
    isAlive: () => boolean,
  ): TxFacade {
    const db = this.#drizzleFactory(client);
    const assertAlive = (): void => {
      if (!isAlive()) throw new StaleTxError();
    };
    const facade: TxFacade = {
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
      }) as TxFacade['execute'],
      select: ((...args: never[]) => {
        assertAlive();
        return (db.select as (...a: never[]) => unknown)(...args);
      }) as TxFacade['select'],
      selectDistinct: ((...args: never[]) => {
        assertAlive();
        return (db.selectDistinct as (...a: never[]) => unknown)(...args);
      }) as TxFacade['selectDistinct'],
      insert: ((...args: never[]) => {
        assertAlive();
        return (db.insert as (...a: never[]) => unknown)(...args);
      }) as TxFacade['insert'],
      update: ((...args: never[]) => {
        assertAlive();
        return (db.update as (...a: never[]) => unknown)(...args);
      }) as TxFacade['update'],
      delete: ((...args: never[]) => {
        assertAlive();
        return (db.delete as (...a: never[]) => unknown)(...args);
      }) as TxFacade['delete'],
      with: ((...args: never[]) => {
        assertAlive();
        return (db.with as (...a: never[]) => unknown)(...args);
      }) as TxFacade['with'],
      $with: ((...args: never[]) => {
        assertAlive();
        return (db.$with as (...a: never[]) => unknown)(...args);
      }) as TxFacade['$with'],
    };
    return Object.assign(facade, spec.facadeExtras);
  }
}

function assertValidTenantId(tenantId: unknown): asserts tenantId is string {
  if (
    typeof tenantId !== 'string' ||
    !UUID_RE.test(tenantId) ||
    BANNED_TENANT_IDS.has(tenantId.toLowerCase())
  ) {
    throw new InvalidTenantIdError(tenantId);
  }
}

function assertImpersonation(
  impersonation: ImpersonationMeta | undefined,
  operationClass: OperationClass | undefined,
): void {
  if (!impersonation) return;
  if (operationClass === 'money') {
    throw new ImpersonationMoneyBanError();
  }
  if (!impersonation.operatorId?.trim() || !impersonation.reason?.trim()) {
    throw new ImpersonationError(
      'Impersonation requires operatorId and a reason',
    );
  }
  const expiresAt = new Date(impersonation.expiresAt).getTime();
  const now = Date.now();
  if (!Number.isFinite(expiresAt) || expiresAt <= now) {
    throw new ImpersonationError('Impersonation has expired; re-authorize');
  }
  if (expiresAt - now > IMPERSONATION_MAX_MS) {
    throw new ImpersonationError(
      'Impersonation exceeds the 30-minute ceiling (DEC-10)',
    );
  }
}
