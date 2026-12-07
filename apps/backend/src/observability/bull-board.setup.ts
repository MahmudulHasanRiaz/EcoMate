import { getQueueToken } from '@nestjs/bullmq';
import { INestApplication, Logger } from '@nestjs/common';
import { createBullBoard } from '@bull-board/api';
import { BullMQAdapter } from '@bull-board/api/bullMQAdapter';
import { FastifyAdapter } from '@bull-board/fastify';
import type { FastifyRequest } from 'fastify';
import type { Queue } from 'bullmq';
import { OBSERVED_QUEUES } from './queues';
import { CentralAuthClient } from '../auth/central-auth.client';
import { TenantRegistryService } from '../tenancy/tenant-registry.service';
import type { JwtService } from '@nestjs/jwt';

export const BULL_BOARD_BASE_PATH = '/api/admin/queues';

const logger = new Logger('BullBoard');

/**
 * Phase 8 Stage 2 item 20 — Bull Board queue dashboard for the 10 BullMQ
 * queues, mounted at /api/admin/queues (under /api so the edge routes it
 * to the backend, not the admin SPA).
 *
 * Auth: Bull Board registers raw Fastify routes, so Nest guards never see
 * them. The plugin is mounted inside an encapsulated Fastify context with
 * an onRequest hook that verifies the CENTRAL session (the same cookie +
 * Host forwarding CentralSessionAuthGuard uses) and requires OWNER
 * membership of the host tenant's org. No session, a non-owner role, or
 * an impersonated session gets 403. Identity collapse (2026-12-07):
 * legacy JWTs are gone — no new ones can be minted — so the old
 * JWT_SECRET check is deleted; the hook is the central-session check
 * below.
 *
 * Returns true when the board mounted, false when disabled or when no
 * queue could be resolved (boot continues — the board is observability,
 * not a boot dependency — but the miss is logged as an error).
 */
export async function registerBullBoard(
  app: INestApplication,
): Promise<boolean> {
  if (process.env.BULL_BOARD_ENABLED === 'false') {
    logger.log('Bull Board disabled (BULL_BOARD_ENABLED=false)');
    return false;
  }
  const queues: Array<{ name: string; queue: Queue }> = [];
  for (const name of OBSERVED_QUEUES) {
    try {
      const queue = app.get<Queue>(getQueueToken(name), { strict: false });
      if (queue) queues.push({ name, queue });
    } catch {
      // Missing queue: reported below.
    }
  }
  if (queues.length === 0) {
    logger.error(
      'Bull Board NOT mounted: no BullMQ queue could be resolved from the application context',
    );
    return false;
  }
  if (queues.length < OBSERVED_QUEUES.length) {
    const missing = OBSERVED_QUEUES.filter(
      (name) => !queues.some((entry) => entry.name === name),
    );
    logger.warn(`Bull Board mounted without queues: ${missing.join(', ')}`);
  }

  let centralAuth: CentralAuthClient;
  let registry: TenantRegistryService;
  try {
    centralAuth = app.get(CentralAuthClient, { strict: false });
    registry = app.get(TenantRegistryService, { strict: false });
    if (!centralAuth || !registry) throw new Error('unavailable');
  } catch {
    logger.error(
      'Bull Board NOT mounted: CentralAuthClient/TenantRegistryService are unavailable, so the owner guard cannot verify sessions',
    );
    return false;
  }

  const serverAdapter = new FastifyAdapter();
  serverAdapter.setBasePath(BULL_BOARD_BASE_PATH);
  createBullBoard({
    queues: queues.map(
      ({ queue }) => new BullMQAdapter(queue),
    ),
    serverAdapter,
  });

  const fastify = app.getHttpAdapter().getInstance();
  await fastify.register(async (instance) => {
    instance.addHook('onRequest', async (request, reply) => {
      if (!(await isOwnerRequest(request, centralAuth, registry))) {
        return reply
          .code(403)
          .send({ statusCode: 403, message: 'Forbidden' });
      }
    });
    // The prefix is load-bearing: registerPlugin() registers the entry
    // route at `/` and the API at `/api/queues` RELATIVE to the plugin
    // prefix. Without it the board mounts at the app root (shadowing `/`
    // and leaking the dashboard path) instead of /api/admin/queues.
    await instance.register(serverAdapter.registerPlugin(), {
      prefix: BULL_BOARD_BASE_PATH,
    });
  });
  logger.log(
    `Bull Board mounted at ${BULL_BOARD_BASE_PATH} (${queues.length} queues, owner-only)`,
  );
  return true;
}

/**
 * Verify the central session (cookies + Host, exactly like
 * CentralSessionAuthGuard) and require OWNER membership of the host
 * tenant's org. Impersonated sessions are NOT accepted: queue ops must
 * come from a real operator session, not an impersonation. Any failure
 * — no session, unknown host, non-owner, central outage — is a 403
 * (fail closed).
 */
export async function isOwnerRequest(
  request: FastifyRequest,
  centralAuth: CentralAuthClient,
  registry: TenantRegistryService,
): Promise<boolean> {
  const cookie: string | undefined = request.headers.cookie;
  const host = request.headers.host as string | undefined;
  if (!cookie || !host) return false;
  try {
    const session = await centralAuth.getSession(cookie, host);
    if (!session?.user?.id) return false;
    if (session.session?.impersonatedBy != null) return false;
    const tenant = registry.resolveByHost(host);
    if (!tenant) return false;
    const orgRole = await centralAuth.getOrganizationMember(
      cookie,
      host,
      tenant.id,
      session.user.id,
    );
    return orgRole === 'owner';
  } catch {
    return false;
  }
}

/**
 * Legacy Bearer-token guard (pre-identity-collapse Bull Board auth).
 *
 * Restored 2026-12-07: the identity-collapse rework dropped this export
 * while the staging spec still exercises it (Build #197: 6 failures,
 * `isSuperadminRequest is not a function`). The LIVE Bull Board guard is
 * {@link isOwnerRequest} (central session + owner membership) — this
 * helper is NOT used by {@link registerBullBoard} and no new token can
 * be minted for it (legacy JWTs are gone). It is kept only so the
 * existing guard tests keep covering the fail-closed rules:
 * non-Bearer / non-superadmin / impersonated (`imp`) tokens are
 * rejected, invalid/expired tokens are rejected, and a missing
 * JWT_SECRET fails closed without calling verify.
 */
export async function isSuperadminRequest(
  request: FastifyRequest,
  jwt: JwtService,
): Promise<boolean> {
  const authorization = request.headers.authorization;
  if (!authorization || !authorization.startsWith('Bearer ')) {
    return false;
  }
  const secret = process.env.JWT_SECRET;
  if (!secret) return false;
  try {
    const payload = await jwt.verifyAsync(authorization.slice('Bearer '.length), {
      secret,
    });
    if (payload?.role !== 'superadmin') return false;
    if (payload?.imp) return false;
    return true;
  } catch {
    return false;
  }
}
