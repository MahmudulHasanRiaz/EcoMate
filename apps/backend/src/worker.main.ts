// Patch BigInt serialization (Prisma aggregation returns BigInt) —
// same patch as main.ts; queue processors share the same services.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(BigInt.prototype as any).toJSON = function () {
  return Number(this);
};

/**
 * Queue-worker entrypoint — worker split, workstream E (Phase 9, P1
 * "separate worker service(s)").
 *
 * Same AppModule as the HTTP API, but as an application context: no HTTP
 * server is ever created, so nothing can bind a port. What runs is decided
 * by WORKER_MODE (see common/worker-mode.ts):
 *   - WORKER_MODE=worker (the compose `worker` service): queue processors
 *     only; schedulers are NOT registered.
 *   - WORKER_MODE=all (default): processors + schedulers, still no HTTP.
 *   - WORKER_MODE=api: refused — api mode requires the HTTP entrypoint
 *     (main.ts); starting it here would silently drop the API.
 *
 * Deliberately NOT startup.sh: the worker must never run migrations,
 * role provisioning, or seeds — the `backend` service owns those, and two
 * processes running `prisma migrate deploy` concurrently would fight over
 * the migration lock. The worker only needs the runtime env (DB/Redis/
 * secrets) that compose gives both services.
 *
 * Run: `node dist/src/worker.main` (or `npm run start:worker`).
 */
import { NestFactory } from '@nestjs/core';
import { Logger as PinoLoggerService } from 'nestjs-pino';
import { AppModule } from './app.module';
import { join } from 'path';
import { initSentry } from './observability/sentry';
import { parseWorkerMode } from './common/worker-mode';
import { assertProdEnv } from './common/prod-env';

async function bootstrap() {
  // Load .env — try project root, backend root, then cwd (same as main.ts).
  const { config } = await import('dotenv');
  config({ path: join(__dirname, '..', '..', '..', '..', '.env') }); // monorepo root
  config({ path: join(__dirname, '..', '..', '.env') }); // apps/backend/
  config(); // cwd fallback

  // Fail closed on missing/default secrets (see common/prod-env.ts).
  assertProdEnv();

  // JWT_SECRET is still the HMAC key for email-verification tokens
  // (and a signing-secret fallback). JWT_REFRESH_SECRET is gone with
  // the legacy/refresh JWTs (identity collapse 2026-12-07).
  if (!process.env['JWT_SECRET']) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        'JWT_SECRET is required in production. Set it via environment variables.',
      );
    }
    console.warn(
      '[bootstrap] JWT_SECRET not set — using dev default',
    );
    process.env['JWT_SECRET'] =
      process.env['JWT_SECRET'] ||
      'eco-mate-jwt-secret-change-in-production-2026';
  }

  const workerMode = parseWorkerMode();
  if (workerMode === 'api') {
    throw new Error(
      'WORKER_MODE=api must be started via main.ts (node dist/src/main) — ' +
        'worker.main.ts never serves HTTP.',
    );
  }

  const app = await NestFactory.createApplicationContext(AppModule);
  // Phase 8 Stage 2 item 19: JSON logs for every `new Logger()` call site.
  app.useLogger(app.get(PinoLoggerService));
  // Phase 8 Stage 2 item 20: Sentry is inert without a real SENTRY_DSN.
  // serverName 'backend-worker' so worker errors are distinguishable from
  // API errors in Sentry without changing any alert routing.
  initSentry('backend-worker');
  app.enableShutdownHooks();

  // Identity collapse (2026-12-07): the tenant Better Auth instance
  // is deleted — queue paths use the central service over HTTP — so
  // there is no baPrisma resolver to install here any more.

  console.log(
    `[worker] WORKER_MODE=${workerMode} — queue processors active, ` +
      `schedulers ${workerMode === 'worker' ? 'disabled' : 'enabled'}, ` +
      `no HTTP server (application context only)`,
  );
}
// Worker split (WORKER_MODE): a failed bootstrap (including the
 // mode-mismatch refusal above) must exit NON-ZERO. A bare bootstrap()
 // leaves the rejection to the unhandledRejection handler below, which
 // only logs — and the process then exits 0 once the event loop drains,
 // so a swapped entrypoint (or a DB-down boot) looks like a clean exit
 // to Docker/systemd. Handle it here instead.
bootstrap().catch((err) => {
  console.error(
    '[FATAL] Bootstrap failed:',
    err instanceof Error ? err.stack ?? err.message : err,
  );
  process.exit(1);
});

// Global error handlers to prevent process crash on unhandled rejections
// (mirrors main.ts).
process.on('unhandledRejection', (reason) => {
  console.error(
    '[FATAL] Unhandled Rejection:',
    reason instanceof Error ? reason.message : reason,
  );
});
process.on('uncaughtException', (error) => {
  console.error('[FATAL] Uncaught Exception:', error.message);
});
