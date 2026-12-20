/**
 * Env configuration for the Drizzle database facade (PLAN-v3 §3.8/§3.9).
 *
 * Connection string reuses the existing tenant runtime env names
 * (TENANT_DATABASE_URL, falling back to DATABASE_URL — same as
 * TenantPrismaManager) so no new secret is introduced while Prisma and
 * Drizzle coexist. Per-role URLs (ecomate_app / ecomate_platform_* /
 * ecomate_lookup, §3.8) replace this when the role split lands; until
 * then all three modes share the one pool and platform/lookup run
 * fail-closed under tenant RLS (no app.tenant_id is set for them).
 *
 * NOTE: DRIZZLE_DATABASE_ENABLED + DRIZZLE_CLOSURES companion entries
 * landed in docker-compose.yml, .env.example, apps/backend/.env.example
 * and portainer/portainer-stack.json (defaults off). The TENANT_DB_*
 * tuning vars below: TENANT_DB_POOL_PREWARM / TENANT_DB_IDLE_TIMEOUT_MS /
 * TENANT_DB_KEEP_ALIVE companions landed with the G1+G2 pre-warm change;
 * the rest still default until a tuning change adds them (change-completeness).
 */
export interface DatabaseConfig {
  /** DRIZZLE_DATABASE_ENABLED === 'true'. Default off: flag-off safe. */
  enabled: boolean;
  connectionString?: string;
  poolMax: number;
  /** Clients opened at boot when enabled (0 = lazy). Capped at 4. */
  poolPrewarm?: number;
  idleTimeoutMillis: number;
  keepAlive?: boolean;
  connectionTimeoutMillis: number;
  statementTimeoutMs: number;
  lockTimeoutMs: number;
  idleInTransactionTimeoutMs: number;
  applicationName: string;
}

/** Finite env number or fallback — NaN must never unbound the pool. */
function envNumber(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
): number {
  const raw = env[name];
  const value =
    raw === undefined || raw.trim() === '' ? fallback : Number(raw);
  return Number.isFinite(value) ? Math.max(min, Math.floor(value)) : fallback;
}

export function parseDatabaseConfig(
  env: NodeJS.ProcessEnv = process.env,
): DatabaseConfig {
  // Timeout hierarchy (§3.9): lock < statement < tx budget < deadline.
  // 30s statement timeout matches the existing Prisma-era setting.
  const statementTimeoutMs = envNumber(
    env,
    'TENANT_DB_STATEMENT_TIMEOUT_MS',
    30_000,
    1_000,
  );
  const lockTimeoutMs = Math.min(
    envNumber(env, 'TENANT_DB_LOCK_TIMEOUT_MS', 5_000, 100),
    statementTimeoutMs - 1,
  );
  return {
    enabled: env.DRIZZLE_DATABASE_ENABLED === 'true',
    connectionString: env.TENANT_DATABASE_URL || env.DATABASE_URL || undefined,
    // One shared pool replaces per-tenant pools (30 clients x max 2 = 60
    // connections today). 20 is a conservative starting ceiling; final
    // sizing comes from the §3.9 connection budget + Track P load tests.
    poolMax: envNumber(env, 'TENANT_DB_POOL_MAX', 20, 1),
    // Pre-warm (G1): cold connect ~340ms measured on staging; opening
    // <=4 clients at boot moves that off the first user requests.
    // Bounded well under poolMax — no connection-budget change.
    poolPrewarm: Math.min(envNumber(env, 'TENANT_DB_POOL_PREWARM', 4, 0), 4),
    // G2: 30s idle eviction re-colded the pool between bursts;
    // 600s + keepAlive keeps warm clients warm (max unchanged).
    idleTimeoutMillis: envNumber(env, 'TENANT_DB_IDLE_TIMEOUT_MS', 600_000, 1_000),
    keepAlive: env.TENANT_DB_KEEP_ALIVE !== 'false',
    connectionTimeoutMillis: envNumber(
      env,
      'TENANT_DB_CONNECTION_TIMEOUT_MS',
      10_000,
      1_000,
    ),
    statementTimeoutMs,
    lockTimeoutMs,
    idleInTransactionTimeoutMs: envNumber(
      env,
      'TENANT_DB_IDLE_IN_TX_TIMEOUT_MS',
      60_000,
      1_000,
    ),
    applicationName: 'ecomate-backend-drizzle',
  };
}
