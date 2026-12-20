import { AsyncLocalStorage } from 'node:async_hooks';
import {
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool, type PoolClient, type PoolConfig } from 'pg';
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
  type PipelinedReadOptions,
  type PipelinedReadQuery,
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
  query(config: {
    name: string;
    text: string;
    values?: readonly unknown[];
  }): Promise<{ rows: Record<string, unknown>[] }>;
  release(err?: Error): void;
}

export interface PgPoolLike {
  connect(): Promise<PgClientLike>;
  end(): Promise<void>;
  /** pg Pool counters (optional: test fakes may omit them). */
  readonly totalCount?: number;
  readonly idleCount?: number;
  readonly waitingCount?: number;
}

/** Shared-pool saturation snapshot for metrics (STEP2). */
export interface DatabasePoolStats {
  /** Clients currently in the pool (idle + checked out). */
  total: number;
  idle: number;
  /** Callers queued waiting for a checkout. */
  waiting: number;
  /** Configured pool ceiling (TENANT_DB_POOL_MAX). */
  max: number;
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
  #restoreProbeMemo: { expiresAt: number; blocked: boolean } = {
    expiresAt: 0,
    blocked: false,
  };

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
   * Pipelined single-query read-only tenant transaction (p95 cut).
   *
   * Safety argument (pg 8.23.1, `pipeline: true` on the pool):
   * - The four statements are queued on ONE checked-out client in one
   *   tick; pg sends them without waiting for responses and PostgreSQL
   *   executes them strictly in submission order. So BEGIN READ ONLY
   *   opens the tx, the tx-local set_config GUCs (app.tenant_id +
   *   timeouts, is_local=true) land, and only then does the SELECT
   *   execute — RLS sees the tenant GUC exactly as in #runTx. The GUC
   *   still dies at COMMIT; nothing session-level is set.
   * - Each statement carries its own Sync error boundary. If BEGIN,
   *   the GUC statement, or the SELECT fails, the tx is aborted and
   *   the already-queued COMMIT becomes a ROLLBACK on the server
   *   (read-only: nothing to undo anyway); the first error in
   *   submission order is thrown. If COMMIT itself fails, tx state is
   *   unknown and the client is destroyed, never pooled. All four
   *   promises are settled before release — no in-flight query can
   *   leak onto the next borrower.
   * - Only a single SELECT/WITH statement is accepted (no ';', so no
   *   multi-statement smuggling through the simple protocol), inside
   *   a READ ONLY tx, with parameter-bound values only.
   * - Nested inside an active same-tenant context it degrades to a
   *   plain tx.query on the open tx (no second BEGIN); a different
   *   tenant/kind hard-throws, same as withTenant.
   * Sequential awaited paths are unaffected by `pipeline: true`:
   * pipelining only batches queries submitted before a response.
   */
  async readTenantPipelined<T extends Record<string, unknown>>(
    tenantId: string,
    query: PipelinedReadQuery,
    options: PipelinedReadOptions = {},
  ): Promise<T[]> {
    this.#assertEnabled();
    assertValidTenantId(tenantId);
    assertImpersonation(options.impersonation, 'read');
    const text = query.text?.trim() ?? '';
    if (!/^(SELECT|WITH)\b/i.test(text) || text.includes(';')) {
      throw new Error(
        'readTenantPipelined accepts one SELECT/WITH statement only',
      );
    }
    const active = this.#active.getStore();
    if (active) {
      if (active.kind !== 'tenant' || active.tenantId !== tenantId) {
        throw new NestedContextError(
          `readTenantPipelined(${tenantId}) nested inside ${active.kind} context`,
        );
      }
      return active.facade.query<T>(text, query.params ?? [], {
        preparedName: query.preparedName,
      });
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
        'lockTimeoutMs must be below statementTimeoutMs (§3.9 hierarchy)',
      );
    }
    const client = await this.#getPool().connect();
    let destroyClient = false;
    try {
      // Queue all four WITHOUT awaiting between them — this is the
      // pipelining. Order on the wire = order below.
      const settled = await Promise.allSettled([
        client.query(
          `BEGIN ISOLATION LEVEL ${ISOLATION_SQL[options.isolationLevel ?? 'read committed']} READ ONLY`,
        ),
        client.query(
          this.#gucStatement(
            [['app.tenant_id', tenantId]],
            statementTimeoutMs,
            lockTimeoutMs,
          ),
        ),
        query.preparedName
          ? client.query({
              name: query.preparedName,
              text,
              values: query.params ?? [],
            })
          : client.query(text, query.params ?? []),
        client.query('COMMIT'),
      ]);
      const commit = settled[3];
      if (commit.status === 'rejected') {
        // Tx state unknown (may or may not have ended): destroy.
        destroyClient = true;
        this.#logger.error(
          `Pipelined COMMIT failed, destroying client: ${
            commit.reason instanceof Error
              ? commit.reason.message
              : String(commit.reason)
          }`,
        );
      }
      for (const outcome of settled) {
        if (outcome.status === 'rejected') throw outcome.reason;
      }
      return (settled[2] as PromiseFulfilledResult<{ rows: T[] }>).value
        .rows;
    } finally {
      client.release(
        destroyClient ? new Error('transaction state unknown') : undefined,
      );
    }
  }

  /** One named statement setting identity GUCs + timeouts tx-locally. */
  #gucStatement(
    identityGucs: ReadonlyArray<readonly [string, string]>,
    statementTimeoutMs: number,
    lockTimeoutMs: number,
  ): { name: string; text: string; values: string[] } {
    const gucs: Array<readonly [string, string]> = [
      ...identityGucs,
      ['statement_timeout', `${statementTimeoutMs}ms`],
      ['lock_timeout', `${lockTimeoutMs}ms`],
      [
        'idle_in_transaction_session_timeout',
        `${this.#config.idleInTransactionTimeoutMs}ms`,
      ],
    ];
    // Named prepared statement: fixed shape on every tx; parse/plan
    // cached per pooled connection. Name encodes the GUC list so
    // distinct shapes never collide. GUC names are internal
    // constants, values parameter-bound.
    return {
      name:
        'ecomate_tx_gucs_' +
        gucs.map(([name]) => name.replace(/[^a-z0-9]+/gi, '_')).join('_'),
      text:
        `SELECT ` +
        gucs
          .map(([name], i) => `set_config('${name}', $${i + 1}, true)`)
          .join(', '),
      values: gucs.map(([, value]) => value),
    };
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
   * Connectivity probe for health readiness (STEP2, replaces the
   * Prisma nil-tenant rawSystemQuery('SELECT 1')). Read-only system
   * lookup, no tenant GUC. Throws when the pool is disabled /
   * unconfigured / unreachable — readiness must fail, never fall
   * back to another client.
   */
  async ping(): Promise<void> {
    await this.withSystemLookup('health-check', async (tx) => {
      await tx.query('SELECT 1');
    });
  }

  /**
   * Pool saturation snapshot (STEP2, replaces
   * TenantPrismaManager.getStats()). Never creates the pool: before
   * first use (or with a counter-less test fake) counts read 0 and
   * only the configured ceiling is reported.
   */
  poolStats(): DatabasePoolStats {
    return {
      total: this.#pool?.totalCount ?? 0,
      idle: this.#pool?.idleCount ?? 0,
      waiting: this.#pool?.waitingCount ?? 0,
      max: this.#config.poolMax,
    };
  }

  /**
   * True while a platform restore is running (STEP2: real probe on
   * the shared pool, replacing PrismaService.isRestoreWriteBlocked
   * and the pinned clients' `async () => false` stubs).
   *
   * Same two authoritative signals as the Prisma probe: a live
   * `ecomate-backup-restore` session, or a durable
   * ecomate_control.backup_restore_operation in a blocking phase.
   * One read-only system-lookup tx, no tenant GUC (pg_stat_activity
   * + control schema are platform-global; tenant tables stay
   * fail-closed under RLS).
   *
   * Memoised 5s so a sweep of per-tenant background callers costs
   * one probe. Probe failure fails CLOSED (blocked) for the memo
   * window: during restore DDL the catalog can be momentarily
   * unavailable, and deferring a background write is always safe.
   * That includes a disabled pool and a nested-context call
   * (system lookup cannot nest inside a tenant tx) — callers must
   * check before opening their write tx, as they do today.
   *
   * `fresh: true` bypasses the memo READ (still updates it) for
   * the main.ts HTTP maintenance hook, which must check live state
   * on every write; its own 1s memo gates reads.
   */
  async isRestoreWriteBlocked(options?: {
    fresh?: boolean;
  }): Promise<boolean> {
    const now = Date.now();
    if (!options?.fresh && this.#restoreProbeMemo.expiresAt > now) {
      return this.#restoreProbeMemo.blocked;
    }
    let blocked = false;
    try {
      blocked = await this.withSystemLookup('restore-probe', async (tx) => {
        const rows = await tx.query<{
          active: boolean;
          exists: boolean;
        }>(
          `SELECT EXISTS (
              SELECT 1
              FROM pg_stat_activity
              WHERE datname = current_database()
                AND application_name = 'ecomate-backup-restore'
            ) AS "active",
            to_regclass('ecomate_control.backup_restore_operation')
              IS NOT NULL AS "exists"`,
        );
        if (rows[0]?.active === true) return true;
        if (rows[0]?.exists !== true) return false;
        const restoreRows = await tx.query<{ active: boolean }>(
          `SELECT EXISTS (
              SELECT 1
              FROM "ecomate_control"."backup_restore_operation"
              WHERE "phase" IN ('preparing','database_committed','failed_after_commit')
            ) AS "active"`,
        );
        return restoreRows[0]?.active === true;
      });
    } catch (err) {
      blocked = true;
      this.#logger.warn(
        `Restore probe failed; deferring background writes: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    this.#restoreProbeMemo = { expiresAt: now + 5_000, blocked };
    return blocked;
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
        // pg >= 8.23 opt-in query pipelining: only batches queries
        // submitted before a response arrives (readTenantPipelined).
        // Every sequential awaited path behaves exactly as before.
        pipeline: true,
        // Session TimeZone pinned UTC (§3.9). NOTE: no app.tenant_id
        // startup option here — that Prisma-era pattern is banned (§3.1).
        options: '-c TimeZone=UTC',
        // Intersection: @types/pg may lag the pg 8.23 runtime option.
      } as PoolConfig & { pipeline: boolean });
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
      // round trip), shared with the pipelined read path.
      await client.query(
        this.#gucStatement(
          spec.gucs,
          spec.statementTimeoutMs,
          spec.lockTimeoutMs,
        ),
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
      async query(text, params = [], options) {
        assertAlive();
        if (!text?.trim()) {
          throw new Error('tx.query requires non-empty SQL text');
        }
        const result = options?.preparedName
          ? await client.query({
              name: options.preparedName,
              text,
              values: params,
            })
          : await client.query(text, params);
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
