// Scoped auth Drizzle pool/facade. Prisma removal: this is the only
// database path (Drizzle live staging+prod before removal); the flag
// gate and Prisma fallback are deleted.
//
// The Better Auth Drizzle adapter takes a bare `db`, so it is
// constructed HERE, inside the database module, on its own scoped
// pool (never hand out the bare db, never the tenant pool). The pool
// and Drizzle instance are private fields; callers get only (a) the
// constructed BA adapter, (b) closure execution via withDrizzle(),
// and (c) a parameterized rawQuery() escape hatch with the raw-now()
// ban enforced. Lazy: constructing AuthDrizzleDb opens nothing; the
// pool is created on first use.
//
// Timezone contract (AUTH-SPIKE-C diff 1):
//  - Session TimeZone pinned UTC via startup option.
//  - Raw pg OID 1114 (timestamp without tz) parser returns the stored
//    wall time AS UTC, matching Better Auth. Without it, raw pg
//    parses 1114 as process-local time: under TZ=Asia/Dhaka every
//    raw read shifts -6h. Drizzle's own queries override types
//    per-query and are unaffected; this parser covers rawQuery().
//  - Raw now()/CURRENT_TIMESTAMP writes are banned (see rawQuery):
//    under a non-UTC DB timezone they store local wall time that BA
//    reads as UTC. Always bind an explicit JS Date.
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool, types as pgTypes } from 'pg';
import { drizzleAdapter } from '@better-auth/drizzle-adapter';
import { authSchema, betterAuthAdapterSchema } from './schema.js';
import { logger } from '../logger.js';

export class AuthDrizzleNotConfiguredError extends Error {
  constructor() {
    super('Auth Drizzle database: no connection string configured');
    this.name = 'AuthDrizzleNotConfiguredError';
  }
}

export class RawNowWriteBannedError extends Error {
  constructor() {
    super(
      'Raw now()/CURRENT_TIMESTAMP/clock_timestamp() is banned in auth ' +
        'prep code (AUTH-SPIKE-C diff 1); bind an explicit JS Date instead',
    );
    this.name = 'RawNowWriteBannedError';
  }
}

const TIMESTAMP_OID = 1114; // timestamp without time zone
const RAW_NOW_RE = /\b(now|clock_timestamp|statement_timestamp|transaction_timestamp)\s*\(|current_timestamp\b/i;

/**
 * Parse a TIMESTAMP(3) wall-time string ('YYYY-MM-DD HH:mm:ss[.fff]')
 * as UTC. Exported for unit proof; installed as the pool's 1114
 * parser. Infinity values pass through as pg's defaults do.
 */
export function parseAuthTimestampUtc(value: string): Date {
  if (value === 'infinity') return new Date(Infinity);
  if (value === '-infinity') return new Date(-Infinity);
  // Stored wall time is UTC; append Z so process TZ never shifts it.
  return new Date(`${value.replace(' ', 'T')}Z`);
}

/**
 * Normalize rawQuery params for the TIMESTAMP(3)-wall-UTC contract.
 * Packet 41 F golden find: node-pg formats a bound JS Date in
 * process-local wall time with an offset suffix
 * ('2026-12-18T01:58:41.123+06:00' under TZ=Asia/Dhaka), and
 * PostgreSQL IGNORES the offset when the target type is
 * timestamp-without-tz — the Dhaka wall time is stored verbatim
 * and later read as UTC, shifting the instant +6h (an expired
 * session read back as live and got sliding-refreshed). Binding
 * the ISO-UTC string instead stores the UTC wall time under any
 * process TZ, and stays correct for timestamptz targets too.
 * Non-Date params pass through untouched.
 */
export function prepareAuthRawParams(params: unknown[]): unknown[] {
  return params.map((p) => (p instanceof Date ? p.toISOString() : p));
}

export interface AuthDrizzleDbOptions {
  /** ecomate_auth connection string (config.authDbUrl at wiring). */
  connectionString: string;
  /**
   * Pool ceiling. Default 4 (the measured live Drizzle pool size;
   * env AUTH_DRIZZLE_POOL_MAX overrides, clamped 1..10).
   */
  poolMax?: number;
  env?: Record<string, string | undefined>;
}

export type AuthDrizzleDatabase = NodePgDatabase<typeof authSchema>;

function resolvePoolMax(
  explicit: number | undefined,
  env: Record<string, string | undefined>,
): number {
  const raw = explicit ?? Number(env.AUTH_DRIZZLE_POOL_MAX ?? 4);
  if (!Number.isFinite(raw)) return 4;
  return Math.min(10, Math.max(1, Math.floor(raw)));
}

export class AuthDrizzleDb {
  readonly #connectionString: string;
  readonly #poolMax: number;
  readonly #env: Record<string, string | undefined>;
  #pool: Pool | null = null;
  #db: AuthDrizzleDatabase | null = null;

  constructor(options: AuthDrizzleDbOptions) {
    // No pool, no connection: construction must never break boot or
    // open a socket; the pool is created lazily on first use.
    this.#connectionString = options.connectionString;
    this.#env = options.env ?? process.env;
    this.#poolMax = resolvePoolMax(options.poolMax, this.#env);
  }

  /** Always enabled: Drizzle is the only database path. */
  get enabled(): boolean {
    return true;
  }

  /** Observable pool state for proof/monitoring; never creates the pool. */
  stats(): {
    poolCreated: boolean;
    totalCount: number;
    idleCount: number;
    waitingCount: number;
    poolMax: number;
  } {
    return {
      poolCreated: this.#pool !== null,
      totalCount: this.#pool?.totalCount ?? 0,
      idleCount: this.#pool?.idleCount ?? 0,
      waitingCount: this.#pool?.waitingCount ?? 0,
      poolMax: this.#poolMax,
    };
  }

  #getDb(): AuthDrizzleDatabase {
    if (!this.#connectionString) throw new AuthDrizzleNotConfiguredError();
    if (!this.#pool) {
      this.#pool = new Pool({
        connectionString: this.#connectionString,
        max: this.#poolMax,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 10_000,
        application_name: 'ecomate-auth-drizzle',
        // Session TimeZone pinned UTC. No tenant GUC startup option:
        // auth is central, there is no app.tenant_id here.
        options: '-c TimeZone=UTC',
        types: {
          getTypeParser: (oid: number, format?: 'text' | 'binary') =>
            oid === TIMESTAMP_OID
              ? parseAuthTimestampUtc
              : pgTypes.getTypeParser(oid, format),
        },
      });
      // Idle-client errors (DB restart/failover) must not crash the
      // process as unhandled 'error' events; pg evicts the client
      // and the next checkout reconnects. Proven needed packet 33 D:
      // golden teardown termination failed tests after PASS.
      this.#pool.on('error', (err) => {
        logger.warn('auth.database.drizzle_pool_error', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
      this.#db = drizzle(this.#pool, { schema: authSchema });
    }
    return this.#db as AuthDrizzleDatabase;
  }

  /**
   * Construct the Better Auth adapter on the scoped pool. Parity
   * defaults kept from the proven live wiring: transaction
   * unset/false, joins off (advanced.database.joins stays unset in
   * auth-options), BA-generated text ids unchanged. camelCase:true
   * is documentation of intent only (runtime ignores it on v1).
   */
  createBetterAuthAdapter() {
    return drizzleAdapter(this.#getDb(), {
      provider: 'pg',
      schema: betterAuthAdapterSchema,
      camelCase: true,
    });
  }

  /**
   * Run a service-table closure against the scoped Drizzle instance.
   * Package-internal seam for src/database/service-tables.ts: the
   * bare db is never exported from the module, only lent to the
   * callback.
   */
  async withDrizzle<T>(
    fn: (db: AuthDrizzleDatabase) => Promise<T>,
  ): Promise<T> {
    return fn(this.#getDb());
  }

  /**
   * Parameterized raw SQL on the scoped pool ($1 placeholders only).
   * Raw now()-family writes are rejected before checkout. Reads of
   * TIMESTAMP(3) columns come back as UTC Dates via the 1114 parser;
   * Date params are bound as ISO-UTC strings (prepareAuthRawParams)
   * so writes store UTC wall time under any process TZ.
   */
  async rawQuery<R extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    params: unknown[] = [],
  ): Promise<{ rows: R[]; rowCount: number }> {
    if (RAW_NOW_RE.test(text)) throw new RawNowWriteBannedError();
    const db = this.#getDb();
    void db; // ensures config gate + pool creation, in that order
    const res = await (this.#pool as Pool).query(
      text,
      prepareAuthRawParams(params) as never[],
    );
    return { rows: res.rows as R[], rowCount: res.rowCount ?? 0 };
  }

  /** Close the pool if it was ever created; no-op if unused. */
  async close(): Promise<void> {
    if (this.#pool) {
      const pool = this.#pool;
      this.#pool = null;
      this.#db = null;
      await pool.end();
    }
  }
}
