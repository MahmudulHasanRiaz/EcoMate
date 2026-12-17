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
 * NOTE (coordinator integration): PLATFORM_DRIZZLE_* companion entries
 * still need to land in docker-compose.yml (saas-api only),
 * .env.example, apps/platform-api/.env.example and
 * portainer/portainer-stack.json in the same change that wires this
 * module in (change-completeness). Defaults are flag-off safe until
 * then.
 */
export interface DatabaseConfig {
  /** PLATFORM_DRIZZLE_DATABASE_ENABLED === 'true'. Default off. */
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
    enabled: env.PLATFORM_DRIZZLE_DATABASE_ENABLED === 'true',
    connectionString:
      env.PLATFORM_APP_DATABASE_URL || env.PLATFORM_DATABASE_URL || undefined,
    // Second pool in the saas-api process beside Prisma's max 10.
    // Max 5 keeps the coexistence connection-budget margin >= 23
    // (design §5, D7); raise to 10 only at platform cutover when the
    // Prisma pool is deleted.
    poolMax: envNumber(env, 'PLATFORM_DRIZZLE_POOL_MAX', 5, 1),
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
