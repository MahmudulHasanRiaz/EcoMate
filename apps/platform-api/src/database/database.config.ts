/**
 * Env configuration for the platform-api Drizzle facade
 * (PLATFORM-INFRA-DESIGN §1/§5/§7, decisions D3/D6/D7).
 *
 * Connection string reads PLATFORM_APP_DATABASE_URL first (the
 * `platform_app` runtime role, end state of the §7 role split) and
 * falls back to the existing PLATFORM_DATABASE_URL during coexistence,
 * so the role flip is env-only. No new secret while Prisma and Drizzle
 * coexist; the pool is lazy and flag-off costs 0 connections.
 *
 * PLATFORM_DRIZZLE_* companion entries live in docker-compose.yml
 * (saas-api only), .env.example, apps/platform-api/.env.example and
 * portainer/portainer-stack.json (change-completeness); defaults are
 * flag-off safe.
 */
export interface DatabaseConfig {
  /** Drizzle is the only platform DB path (Prisma removed): enabled unless PLATFORM_DRIZZLE_DATABASE_ENABLED === 'false' (kill-switch). */
  enabled: boolean;
  connectionString?: string;
  poolMax: number;
  idleTimeoutMillis: number;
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
  const value = raw === undefined ? fallback : Number(raw);
  return Number.isFinite(value) ? Math.max(min, Math.floor(value)) : fallback;
}

export function parseDatabaseConfig(
  env: NodeJS.ProcessEnv = process.env,
): DatabaseConfig {
  // Timeout hierarchy (design §5, mirrors backend §3.9):
  // lock 5s < statement 30s < idle-in-tx 60s.
  const statementTimeoutMs = envNumber(
    env,
    'PLATFORM_DRIZZLE_STATEMENT_TIMEOUT_MS',
    30_000,
    1_000,
  );
  const lockTimeoutMs = Math.min(
    envNumber(env, 'PLATFORM_DRIZZLE_LOCK_TIMEOUT_MS', 5_000, 100),
    statementTimeoutMs - 1,
  );
  return {
    enabled: env.PLATFORM_DRIZZLE_DATABASE_ENABLED !== 'false',
    connectionString:
      env.PLATFORM_APP_DATABASE_URL || env.PLATFORM_DATABASE_URL || undefined,
    // Second pool in the saas-api process beside Prisma's max 10.
    // Max 5 keeps the coexistence connection-budget margin >= 23
    // (design §5, D7); raise to 10 only at platform cutover when the
    // Prisma pool is deleted.
    poolMax: envNumber(env, 'PLATFORM_DRIZZLE_POOL_MAX', 10, 1),
    idleTimeoutMillis: envNumber(
      env,
      'PLATFORM_DRIZZLE_IDLE_TIMEOUT_MS',
      30_000,
      1_000,
    ),
    connectionTimeoutMillis: envNumber(
      env,
      'PLATFORM_DRIZZLE_CONNECTION_TIMEOUT_MS',
      10_000,
      1_000,
    ),
    statementTimeoutMs,
    lockTimeoutMs,
    idleInTransactionTimeoutMs: envNumber(
      env,
      'PLATFORM_DRIZZLE_IDLE_IN_TX_TIMEOUT_MS',
      60_000,
      1_000,
    ),
    applicationName: 'ecomate-platform-drizzle',
  };
}
