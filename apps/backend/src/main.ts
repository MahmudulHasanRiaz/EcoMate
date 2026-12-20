// Patch BigInt serialization for JSON responses (Prisma aggregation returns BigInt)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(BigInt.prototype as any).toJSON = function () {
  return Number(this);
};

import { NestFactory } from '@nestjs/core';
import { RequestMethod } from '@nestjs/common';
import { Logger as PinoLoggerService, PinoLogger } from 'nestjs-pino';
import { AppModule } from './app.module';
import { join } from 'path';
import {
  NestFastifyApplication,
  FastifyAdapter,
} from '@nestjs/platform-fastify';
import helmet from '@fastify/helmet';
import compress from '@fastify/compress';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import multipart from '@fastify/multipart';
import { GlobalExceptionFilter } from './common/filters/global-exception.filter';
import { initSentry } from './observability/sentry';
import { registerBullBoard } from './observability/bull-board.setup';
import { CacheService } from './cache/cache.service';
import { PrismaService } from './prisma/prisma.service';
import { TenantRegistryService } from './tenancy/tenant-registry.service';
import {
  resolveUploadsTenantId,
  uploadsAccessDenied,
} from './tenancy/uploads-access';
import { legacyPublicUploadsEnabled } from './storage/storage-keys';
import { isInternalRequest } from './common/rate-limit/internal-request';
import { randomUUID } from 'crypto';
import { parseWorkerMode } from './common/worker-mode';
import { assertProdEnv } from './common/prod-env';
import { InboxRedisIoAdapter } from './inbox/inbox-redis-io.adapter';
import { trustedProxyRanges } from './common/client-ip';

async function bootstrap() {
  // Load .env — try project root, backend root, then cwd
  const { config } = await import('dotenv');
  config({ path: join(__dirname, '..', '..', '..', '..', '.env') }); // monorepo root
  config({ path: join(__dirname, '..', '..', '.env') }); // apps/backend/
  config(); // cwd fallback

  // Worker split (WORKER_MODE): this is the HTTP entrypoint. `worker` mode
  // has no HTTP server — it runs queue processors only via worker.main.ts.
  // Fail fast on the mismatch instead of silently serving HTTP as a worker.
  // (`api` mode additionally leaves the @Processor providers unregistered —
  // see common/worker-mode.ts; `all` is today's behaviour, unchanged.)
  const workerMode = parseWorkerMode();
  if (workerMode === 'worker') {
    throw new Error(
      'WORKER_MODE=worker must be started via worker.main.ts ' +
        '(node dist/src/worker.main) — main.ts always serves HTTP.',
    );
  }

  // Fail closed on missing/default secrets and (strict production)
  // localhost/staging public hosts; loud warnings when ops alerting
  // or Sentry is unset. See common/prod-env.ts.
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

  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    // disableRequestLogging: Fastify's own per-request lines are untagged
    // JSON; the onResponse hook below emits the single structured access
    // log (tenantId + requestId) instead. request.log.error still works.
    // genReqId: Fastify assigns request.id BEFORE pino-http runs, and
    // pino-http only calls its own genReqId when req.id is unset — so the
    // header-derived id must be assigned HERE, or every request logs as
    // req-N. Same rule as CorrelationIdMiddleware (x-correlation-id or a
    // fresh UUID) so req.id, req.log bindings, and the access log agree.
    new FastifyAdapter({
      // SECURITY: trust ONLY our own proxy hops (loopback/link-local/
      // unique-local = Caddy on the docker network, plus explicit
      // TRUSTED_PROXIES CIDRs for an upstream proxy). `true` trusted
      // every X-Forwarded-For entry, so clients could spoof req.ip
      // (rate-limit/audit/IP-block identity) with a forged header.
      trustProxy: trustedProxyRanges(),
      // Round 8 runtime: explicit, behaviour-preserving bounds.
      // keepAliveTimeout 72s is Fastify's default and must stay above
      // Caddy's upstream idle timeout or pooled connections get reused
      // after the server closed them (ECONNRESET/502 churn).
      // bodyLimit 1 MiB is Fastify's default JSON cap
      // (multipart uploads have their own 50 MB limit below).
      // Deliberately NOT set: connectionTimeout/requestTimeout below
      // Node's defaults — a short socket/request timeout would abort
      // legitimate long handlers (imports, exports, 50 MB uploads on
      // slow connections); Node already bounds headers (60s) and full
      // request receipt (300s).
      // Graceful shutdown: Fastify 5 defaults forceCloseConnections
      // to 'idle' when the server supports closeIdleConnections, so
      // shutdown drains in-flight requests without hanging on idle
      // keep-alive sockets — verified in fastify lib/server.js, no
      // explicit option needed (its TS type is boolean-only).
      // headersTimeout is NOT a Fastify option (config validator
      // rejects unknown keys); Node's 60s default applies.
      keepAliveTimeout: 72_000,
      bodyLimit: 1024 * 1024,
      disableRequestLogging: true,
      genReqId: (req) =>
        (req.headers['x-correlation-id'] as string) || randomUUID(),
    }),
  );
  // Phase 8 Stage 2 item 19: JSON logs for every `new Logger()` call site.
  app.useLogger(app.get(PinoLoggerService));
  // Phase 8 Stage 2 item 20: Sentry is inert without a real SENTRY_DSN.
  initSentry('backend');
  app.enableShutdownHooks();
  const cacheService = app.get(CacheService);
  const prismaService = app.get(PrismaService);
  // For the /uploads cross-tenant guard below. Best-effort: if the
  // registry cannot be resolved, sensitive prefixes still block and
  // legacy public media is preserved (uploads-access.ts).
  let tenantRegistry: TenantRegistryService | null = null;
  try {
    tenantRegistry = app.get(TenantRegistryService, { strict: false });
  } catch {
    tenantRegistry = null;
  }
  // Identity collapse (2026-12-07): the tenant Better Auth instance
  // is deleted — sessions are verified over HTTP by
  // CentralSessionAuthGuard — so there is no baPrisma resolver to
  // install here any more.
  let durableMaintenanceMemo: {
    expiresAt: number;
    value?: { mode: 'full_backup' | 'restore' };
  } = { expiresAt: 0 };
  const activeWriteMarkers = new Map<string, string>();
  const clearActiveWriteMarker = async (requestId: string) => {
    const marker = activeWriteMarkers.get(requestId);
    if (!marker) return;
    activeWriteMarkers.delete(requestId);
    await cacheService.delete(marker);
  };

  await app.register(helmet, {
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: [
          "'self'",
          'data:',
          'blob:',
          'https://*.r2.dev',
          'https://*.r2.cloudflarestorage.com',
          'https://images.unsplash.com',
        ],
        connectSrc: [
          "'self'",
          'https://*.r2.dev',
          'https://*.r2.cloudflarestorage.com',
          ...(process.env['CSP_CONNECT_SRC']
            ? [process.env['CSP_CONNECT_SRC']]
            : []),
        ],
        fontSrc: ["'self'", 'data:'],
        objectSrc: ["'none'"],
        frameSrc: ["'none'"],
      },
    },
  });

  await app.register(compress);

  app
    .getHttpAdapter()
    .getInstance()
    .addHook('onRequest', async (request, reply) => {
      let pathname = request.url.split('?', 1)[0];
      try {
        pathname = decodeURIComponent(pathname);
      } catch {
        return reply.code(400).send({ message: 'Malformed request path' });
      }
      // Signed-only /uploads guard (Slice 2): the static tree serves
      // nothing by default — new keys (tenants/…, platform/…) are never
      // served here, legacy keys only inside the migration window
      // (STORAGE_LEGACY_PUBLIC_UPLOADS=true). Sensitive prefixes are
      // never served. See tenancy/uploads-access.ts.
      // x-tenant-host is trusted only for internal requests, exactly
      // as in TenantMiddleware.
      if (pathname.startsWith('/uploads')) {
        const forwardedHost = request.headers?.['x-tenant-host'];
        const hostHeader = isInternalRequest(request as any)
          ? forwardedHost ?? request.headers?.host
          : request.headers?.host;
        const host = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader;
        const resolvedTenantId = tenantRegistry
          ? resolveUploadsTenantId(tenantRegistry, host)
          : null;
        if (
          uploadsAccessDenied(pathname, resolvedTenantId, {
            legacyPublicUploadsEnabled: legacyPublicUploadsEnabled(),
          })
        ) {
          return reply.code(404).send({ message: 'Not found' });
        }
      }

      const isHealthRead =
        (request.method === 'GET' || request.method === 'HEAD') &&
        pathname.startsWith('/api/health');
      const isTrackedWrite =
        !['GET', 'HEAD', 'OPTIONS'].includes(request.method) &&
        (pathname.startsWith('/api/') || pathname.startsWith('/uploads/'));
      if (isTrackedWrite) {
        const marker =
          `system:backup-active-write:${process.pid}:` +
          `${request.id}:${randomUUID()}`;
        activeWriteMarkers.set(String(request.id), marker);
        await cacheService.set(
          marker,
          { startedAt: new Date().toISOString() },
          24 * 60 * 60 * 1000,
        );
      }
      let maintenance = await cacheService.get<{
        mode?: 'full_backup' | 'restore';
      }>('system:backup-maintenance');
      if (
        !maintenance &&
        !isHealthRead &&
        (pathname.startsWith('/api/') || pathname.startsWith('/uploads/'))
      ) {
        const requestIsRead =
          request.method === 'GET' || request.method === 'HEAD';
        if (!requestIsRead || durableMaintenanceMemo.expiresAt <= Date.now()) {
          try {
            // Round 8: this durable check runs on EVERY write (and on
            // reads when the 1s memo expires) whenever the cache lease
            // is absent, so its latency is on the request path. The
            // three independent probes now run in parallel instead of
            // four serial round-trips; only the restore-table probe
            // still waits, because it may only reference the table
            // once to_regclass proves it exists. Freshness is
            // unchanged — every write still checks live state (the
            // cache lease + active-write marker race design above is
            // untouched; memoising this would reopen that race).
            const [tableRows, sessionRows, jobOwner] = await Promise.all([
              prismaService.rawSystemQuery<{ exists: boolean }>(
                `SELECT to_regclass('ecomate_control.backup_restore_operation') IS NOT NULL AS "exists"`,
              ),
              prismaService.rawSystemQuery<{ active: boolean }>(
                `SELECT EXISTS (
                  SELECT 1
                  FROM pg_stat_activity
                  WHERE datname = current_database()
                    AND application_name = 'ecomate-backup-restore'
                ) AS "active"`,
              ),
              // Online backup: a running full backup must NOT become a
              // maintenance block (pg_dump is MVCC-consistent; login/order
              // writes continue). Only a restore blocks traffic.
              // Tenant-scoped model: without a tenant context this
              // would fail closed now; the global restore signals
              // above are authoritative, so treat lookup failure as
              // no tenant-local restoring job.
              prismaService.backupJob
                .findFirst({
                  where: { status: 'restoring' },
                  select: { status: true },
                })
                .catch(() => null),
            ]);
            let durableRestoring = false;
            if (tableRows[0]?.exists === true) {
              const restoreRows = await prismaService.rawSystemQuery<{ active: boolean }>(
                `SELECT EXISTS (
                  SELECT 1
                  FROM "ecomate_control"."backup_restore_operation"
                  WHERE "phase" IN ('preparing','database_committed','failed_after_commit')
                ) AS "active"`,
              );
              durableRestoring = restoreRows[0]?.active === true;
            }
            const restoreActive = sessionRows[0]?.active === true || durableRestoring;
            const durableOwner = restoreActive
              ? { status: 'restoring' }
              : jobOwner;
            durableMaintenanceMemo = {
              expiresAt: Date.now() + 1000,
              value: durableOwner
                ? {
                    mode: 'restore' as const,
                  }
                : undefined,
            };
          } catch {
            // During psql DDL phases the catalog itself can be momentarily
            // unavailable. Fail closed for API/media traffic, but health checks
            // were excluded above so the container is not restarted mid-restore.
            durableMaintenanceMemo = {
              expiresAt: Date.now() + 1000,
              value: { mode: 'restore' },
            };
          }
        }
        maintenance = durableMaintenanceMemo.value;
      }
      if (maintenance?.mode && request.method !== 'OPTIONS') {
        const isRead = request.method === 'GET' || request.method === 'HEAD';
        const isBackupRead = isRead && pathname.startsWith('/api/admin/backup');
        const apiOrMediaRequest =
          pathname.startsWith('/api/') || pathname.startsWith('/uploads/');
        // Only restore blocks. Full backup is online (MVCC snapshot):
        // blocking writes 503'd login/order for the whole snapshot.
        const shouldBlock =
          apiOrMediaRequest &&
          !isBackupRead &&
          !isHealthRead &&
          maintenance.mode === 'restore';

        if (shouldBlock) {
          reply.header('Retry-After', '30');
          return reply.code(503).send({
            statusCode: 503,
            message: 'Restore in progress; retry shortly',
          });
        }
      }
      if (
        pathname.startsWith('/uploads/') &&
        (request.method === 'POST' || request.method === 'PUT')
      ) {
        const contentType = request.headers['content-type'];
        if (contentType && !contentType.startsWith('image/')) {
          console.warn(
            `Non-image upload attempt: ${request.method} ${request.url} (${contentType})`,
          );
        }
      }
    });

  await app.register(fastifyStatic, {
    root: join(process.cwd(), 'uploads'),
    prefix: '/uploads/',
    // Local restore can atomically replace bytes at the same media URL. Do not
    // instruct browsers/CDNs to pin that path for a year. This 1h TTL is for
    // ORIGINALS — derivatives get the long immutable TTL in setHeaders below.
    maxAge: 60 * 60 * 1000,
    immutable: false,
    // SECURITY (2026-10-25, F15): /uploads/ serves user-controlled files
    // (incl. stored HTML/SVG) from the API origin. Sandbox + nosniff mean
    // a stored HTML file can never run scripts or be sniffed into an
    // executable type in a visitor's browser, even if one slips past the
    // MIME-only extension rule.
    setHeaders: (res, filePath) => {
      res.header('Content-Security-Policy', 'sandbox');
      res.header('X-Content-Type-Options', 'nosniff');
      // Speed Plan P4: derivatives are generated bytes keyed by media id
      // (`uploads/derivatives/<mediaId>/<size>.webp|jpg`) — a media change
      // produces a new media id / URL, so a derivative URL's bytes never
      // change in place. They can safely be pinned for a year, immutable.
      // (@fastify/static invokes setHeaders after its own Cache-Control is
      // applied, so this overrides the 1h default for this subtree only.)
      // Originals keep the 1h TTL above: the restore concern in the comment
      // on maxAge applies to them, because a restore can replace an
      // original's bytes at the same URL.
      const normalized = String(filePath).replace(/\\/g, '/');
      if (normalized.includes('/derivatives/')) {
        res.header('Cache-Control', 'public, max-age=31536000, immutable');
      }
    },
  });
  await app.register(fastifyStatic, {
    // The on-disk layout is public/assets/<...> and the public URL space is
    // /assets/<...> — the root must be the assets folder itself. Pointing it
    // at public/ instead shifted every URL to /assets/assets/<...> and made
    // /assets/logos/* 404 (the bundled gateway/courier logos never loaded).
    root: join(process.cwd(), 'public', 'assets'),
    prefix: '/assets/',
    maxAge: 365 * 24 * 60 * 60 * 1000,
    immutable: true,
    decorateReply: false,
  });
  await app.register(cookie);
  await app.register(multipart, {
    limits: {
      fileSize: 50 * 1024 * 1024, // 50MB
    },
  });

  app.enableCors({
    origin: process.env['CORS_ORIGIN']
      ? process.env['CORS_ORIGIN'].split(',').map((o) => o.trim())
      : [
          'http://localhost:5173',
          'http://localhost:3000',
          'https://mac.riaz.com.bd',
        ],
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-correlation-id'],
    maxAge: 86400,
  });

  app
    .getHttpAdapter()
    .getInstance()
    .addHook('onResponse', async (request, reply) => {
      await clearActiveWriteMarker(String(request.id));
      // Structured access log (Phase 8 Stage 2 item 19). This hook runs
      // outside the middleware ALS scope, so tenant/request ids are read
      // off the raw request/response instead of the mixin: TenantMiddleware
      // stashes tenantId on the raw request, CorrelationIdMiddleware echoes
      // the request id as the x-correlation-id response header.
      const durationMs = Number(reply.elapsedTime.toFixed(0));
      const requestPath = request.url.split(/[?#]/, 1)[0];
      // Round 8 logging overhead: successful machine probes (compose
      // healthcheck every 30s, metrics scrapes) are not access-log
      // signal — they drown real traffic and each line pays pino
      // serialisation + the secret-redact path walk. Failures
      // (status >= 400, e.g. degraded readiness 503) still log, and
      // the health controller logs dependency errors itself.
      if (
        reply.statusCode < 400 &&
        (requestPath.startsWith('/api/health') ||
          requestPath === '/metrics')
      ) {
        return;
      }
      const requestId =
        reply.getHeader('x-correlation-id') || String(request.id);
      const tenantId = (request.raw as { tenantId?: string }).tenantId;
      const rootLogger = PinoLogger.root;
      if (rootLogger) {
        rootLogger.info(
          {
            service: 'backend',
            requestId: String(requestId),
            ...(tenantId ? { tenantId } : {}),
            method: request.method,
            path: requestPath,
            statusCode: reply.statusCode,
            durationMs,
          },
          'request completed',
        );
      } else {
        console.log(
          `${request.method} ${requestPath} ${reply.statusCode} ${durationMs}ms`,
        );
      }
    });
  app
    .getHttpAdapter()
    .getInstance()
    .addHook('onRequestAbort', async (request) => {
      await clearActiveWriteMarker(String(request.id));
    });

  app.useGlobalFilters(new GlobalExceptionFilter());
  // /metrics is root-level (outside /api) so the edge never proxies it to
  // tenants; see MetricsController.
  app.setGlobalPrefix('api', {
    exclude: ['/', { path: 'metrics', method: RequestMethod.GET }],
  });

  // Phase 8 Stage 2 item 20: Bull Board queue dashboard (superadmin-only).
  await registerBullBoard(app);

  // Phase 3 central-auth cutover: the Fastify BA hijack that used to
  // live here (main.ts:431-686, the onRequest hook that intercepted
  // /api/better-auth/*, resolved the tenant from Host, and ran the
  // tenant BA handler in-process) is RETIRED. Caddy now proxies
  // /api/better-auth/* to the central auth service on every host, so
  // the hijack has no traffic in the deployed stack — and the frontends
  // are BA-only, so a hijack-level rollback would serve no client.
  // Each of its 13 behaviours (H1-H13) has an explicit new home; the
  // table lives in the Phase 3 evidence
  // (central-auth-phase3-backend-verify/BUILD-SUMMARY.md).

  // Socket.IO (Unified Inbox realtime): Redis adapter for rooms/presence
  // across replicas; in-memory fallback when Redis is unconfigured.
  const redisIoAdapter = new InboxRedisIoAdapter(app);
  await redisIoAdapter.connectToRedis();
  app.useWebSocketAdapter(redisIoAdapter);

  const port = process.env['PORT'] || 4000;
  await app.listen(port, '0.0.0.0');

  console.log(`Server running on http://localhost:${port}`);
  console.log(
    `[bootstrap] WORKER_MODE=${workerMode} — queue processors ` +
      `${workerMode === 'api' ? 'NOT registered in this process (api mode)' : 'registered'}`,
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
process.on('unhandledRejection', (reason) => {
  console.error(
    '[FATAL] Unhandled Rejection:',
    reason instanceof Error ? reason.message : reason,
  );
});
process.on('uncaughtException', (error) => {
  console.error('[FATAL] Uncaught Exception:', error.message);
});
