// Entry point: load env config, build the auth instance, serve HTTP.
// No framework — plain Node http + Better Auth (spike-proven shape).
import { loadConfig } from './config.js';
import { createAuth } from './auth.js';
import { createServer } from './server.js';
import { closePrisma } from './prisma.js';
import { handoffSweeper } from './impersonation-handoff.js';
import { socialHandoffSweeper } from './social-handoff.js';
import { logger } from './logger.js';

const config = loadConfig();
const { auth, prisma, registry, authDb, serviceTables } = await createAuth(config);
const server = createServer({ auth, prisma, config, registry, serviceTables });

// Prime the tenant-registry snapshot at boot (best-effort): a newly
// verified custom domain is usable within one refresh interval, but
// priming avoids serving the first minute on the config allowlist
// alone when the registry is already up.
if (registry) {
  void registry.refresh();
}

// Impersonation handoff rows are retained 30 days for audit, then purged
// (design §4.2). Sweep once at boot (after the DB is up) and daily after.
// Social handoff rows share the same retention (plan §4.2 step 8).
const sweepOnce = (): void => {
  void handoffSweeper(prisma, serviceTables).catch((err: unknown) => {
    logger.warn('auth.impersonation.sweep_failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  });
  void socialHandoffSweeper(prisma, serviceTables).catch((err: unknown) => {
    logger.warn('auth.social_handoff.sweep_failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  });
};
sweepOnce();
const sweepTimer = setInterval(sweepOnce, 24 * 60 * 60 * 1000);
sweepTimer.unref();

server.listen(config.port, config.host, () => {
  logger.info('auth-service.listening', {
    host: config.host,
    port: config.port,
    basePath: '/api/better-auth',
    publicUrl: config.publicUrl,
    organizationLimit: config.organizationLimit,
  });
});

function shutdown(signal: string): void {
  logger.info('auth-service.shutdown', { signal });
  server.close(() => {
    // authDb is null while every Drizzle closure flag is OFF; close()
    // is a no-op if its lazy pool was never created.
    void Promise.allSettled([closePrisma(), authDb?.close()]).finally(() =>
      process.exit(0),
    );
  });
  // Drain in-flight requests, but do not let idle keep-alive
  // sockets (72s timeout) hold shutdown open.
  server.closeIdleConnections();
  // Force-exit if connections linger.
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

