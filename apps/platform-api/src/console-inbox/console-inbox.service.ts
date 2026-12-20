import {
  BadGatewayException,
  ConflictException,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { PlatformRequestUser } from '../auth/current-platform-user.decorator';
import { RedisRateLimitService } from '../common/rate-limit/redis-rate-limit.service';
import { TenantRefreshService } from '../common/tenant-refresh.service';
import { correlationHeaders } from '../observability/request-context';
import { PlatformPrismaService } from '../prisma/prisma.service';
import {
  ClosureFlagsService,
  InjectClosureFlags,
  InjectPlatformDatabase,
  PLATFORM_CLOSURE_REGISTRY,
  PlatformDatabaseService,
  mintSystemContext,
  type PlatformClosureKey,
  type PlatformPurpose,
} from '../database';
import { ensureSystemTenantRow } from './console-inbox.drizzle';

/**
 * Console (sales & support) inbox — platform side.
 *
 * The conversations themselves live in the tenant backend's Unified
 * Inbox, scoped to ONE platform-owned system tenant ("EcoMate
 * Support", slug `ecomate-support`, `Tenant.isSystem = true`). This
 * service owns that tenant's lifecycle (ensured idempotently on first
 * use) and proxies operator / public-live-chat traffic to the tenant
 * backend's `/internal/console-inbox/*` surface. The backend trusts
 * the call because of the shared service token, and scopes every
 * query to `x-system-tenant-id` — the console never sends a tenant id
 * of its own, so an operator can never reach a customer tenant's
 * inbox through this path.
 *
 * The system tenant is NOT a customer: it has no plan, subscription,
 * domains or invoices, is excluded from tenant list / metrics /
 * usage / billing / lifecycle sweeps (`isSystem: false` filters), and
 * reaches the tenant backend only through the internal registry,
 * which grants it SYSTEM_TENANT_FEATURES with no quota
 * and no blocking (see InternalController.registry).
 */

export const SYSTEM_TENANT_SLUG = 'ecomate-support';
export const SYSTEM_TENANT_NAME = 'EcoMate Support';
export const SYSTEM_TENANT_FEATURES = [
  'admin_unified_inbox',
  'storefront',
  'inbox_facebook',
  'inbox_instagram',
  'inbox_whatsapp',
  'inbox_tiktok',
  'inbox_website_chat',
] as const;

const FORWARD_TIMEOUT_MS = 15_000;

/**
 * Public live-chat abuse bounds (per IP, sliding windows on the
 * shared Redis limiter — the public-leads pattern). Status/message
 * polling is generous because the landing widget polls; starting a
 * conversation and posting are the spam vectors, so they are tight.
 */
const PUBLIC_LIMITS = {
  status: { limit: 120, windowMs: 60_000 },
  start: { limit: 10, windowMs: 10 * 60_000 },
  profile: { limit: 30, windowMs: 60_000 },
  readMessages: { limit: 240, windowMs: 60_000 },
  postMessage: { limit: 60, windowMs: 60_000 },
} as const;

export type PublicLiveChatAction = keyof typeof PUBLIC_LIMITS;

export interface ProxyResult {
  status: number;
  body: unknown;
}

function apiBase(): string {
  // Same convention as tenant-lifecycle.service.ts: TENANT_BACKEND_URL
  // may or may not carry the /api suffix; normalise to with-/api.
  const configured = (
    process.env.TENANT_BACKEND_URL || 'http://tenant-api:4000/api'
  ).replace(/\/+$/, '');
  return configured.endsWith('/api') ? configured : `${configured}/api`;
}

function systemTenantOwnerEmail(): string {
  return (
    process.env.PLATFORM_ADMIN_EMAIL?.trim().toLowerCase() ||
    'support@ecomate.bd'
  );
}

/** Serialise a Nest @Query() object back into a query string. */
export function toQueryString(
  query?: Record<string, unknown> | null,
): string {
  if (!query) return '';
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) params.append(key, String(item));
    } else if (typeof value === 'object') {
      // Nested qs-style params (e.g. filter[status]=OPEN) arrive as
      // objects under Fastify's querystring parser; re-emit them in
      // the same bracket form the backend parser expects.
      for (const [subKey, subValue] of Object.entries(
        value as Record<string, unknown>,
      )) {
        if (subValue === undefined || subValue === null) continue;
        params.append(`${key}[${subKey}]`, String(subValue));
      }
    } else {
      params.append(key, String(value));
    }
  }
  const serialized = params.toString();
  return serialized ? `?${serialized}` : '';
}

@Injectable()
export class ConsoleInboxService {
  private readonly logger = new Logger(ConsoleInboxService.name);
  /** In-flight / resolved ensure, cached per process (id never changes). */
  private systemTenantPromise: Promise<{ id: string; slug: string }> | null =
    null;

  constructor(
    private readonly prisma: PlatformPrismaService,
    private readonly rateLimit: RedisRateLimitService,
    // @Optional: specs construct this service without the refresh
    // push; creation still works, the backend picks the tenant up on
    // its next registry poll.
    @Optional() private readonly refresh?: TenantRefreshService,
    // P12-C console-inbox.writes dual-path (flag OFF/unregistered
    // = Prisma below; lazy pool, construction never connects).
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    @Optional()
    @InjectClosureFlags()
    private readonly closureFlags?: ClosureFlagsService,
  ) {}

  private ensureEnabled(): boolean {
    return !!(
      this.platformDb &&
      this.closureFlags &&
      'console-inbox.writes' in PLATFORM_CLOSURE_REGISTRY &&
      this.closureFlags.isEnabled(
        'console-inbox.writes' as PlatformClosureKey,
      )
    );
  }

  /**
   * Idempotently ensure the system tenant exists and is ACTIVE.
   * Cached after the first success; a failure clears the cache so the
   * next request retries instead of replaying the error forever.
   */
  ensureSystemTenant(): Promise<{ id: string; slug: string }> {
    if (!this.systemTenantPromise) {
      this.systemTenantPromise = this.doEnsureSystemTenant().catch(
        (error) => {
          this.systemTenantPromise = null;
          throw error;
        },
      );
    }
    return this.systemTenantPromise;
  }

  private async doEnsureSystemTenant(): Promise<{
    id: string;
    slug: string;
  }> {
    if (this.ensureEnabled()) {
      // P12-C whole-op ensure (advisory-locked exactly-once,
      // D1 audit only when created/reactivated — sentinel
      // rollback on no-write/conflict). Refresh push post-commit.
      let result;
      try {
        result = await this.platformDb!.withPlatform(
          mintSystemContext({
            job: 'console-inbox-ensure',
            purpose: 'console-inbox.write' as PlatformPurpose,
            operationClass: 'write',
          }),
          async (tx) => {
            const ensured = await ensureSystemTenantRow(tx, {
              slug: SYSTEM_TENANT_SLUG,
              name: SYSTEM_TENANT_NAME,
              ownerEmail: systemTenantOwnerEmail(),
              now: new Date(),
            });
            if (!ensured.wrote) {
              throw Object.assign(new Error('no write'), {
                value: ensured,
              });
            }
            return ensured;
          },
          {
            audit: (ensured) => ({
              action:
                ensured.wrote === 'created'
                  ? 'console-inbox.system-tenant.create'
                  : 'console-inbox.system-tenant.reactivate',
              entity: 'Tenant',
              entityId: ensured.id,
              tenantId: ensured.id,
              after: { slug: ensured.slug, status: 'ACTIVE' },
            }),
          },
        );
      } catch (err) {
        const value = (err as { value?: unknown })?.value;
        if (!value || typeof value !== 'object') throw err;
        result = value as typeof result;
      }
      if (result.conflict) {
        throw new ConflictException(
          `Tenant slug "${SYSTEM_TENANT_SLUG}" is already used by a non-system tenant; console inbox is unavailable until this is resolved`,
        );
      }
      if (result.wrote === 'created') {
        this.logger.log(
          `Created system tenant ${result.id} (${SYSTEM_TENANT_SLUG}) for the console inbox`,
        );
        void this.refresh?.pushRefresh(SYSTEM_TENANT_SLUG);
      } else if (result.wrote === 'reactivated') {
        this.logger.warn(
          `System tenant ${result.id} was ${result.previousStatus}; restored to ACTIVE`,
        );
        void this.refresh?.pushRefresh(SYSTEM_TENANT_SLUG);
      }
      return { id: result.id, slug: result.slug };
    }
    const existing = await this.prisma.tenant.findUnique({
      where: { slug: SYSTEM_TENANT_SLUG },
      select: { id: true, slug: true, isSystem: true, status: true },
    });
    if (existing) {
      if (!existing.isSystem) {
        // A real customer tenant owns the slug. Never hijack it:
        // fail closed and let an operator resolve the collision.
        throw new ConflictException(
          `Tenant slug "${SYSTEM_TENANT_SLUG}" is already used by a non-system tenant; console inbox is unavailable until this is resolved`,
        );
      }
      if (existing.status !== 'ACTIVE') {
        await this.prisma.tenant.update({
          where: { id: existing.id },
          data: { status: 'ACTIVE', deletedAt: null, suspendedAt: null },
        });
        this.logger.warn(
          `System tenant ${existing.id} was ${existing.status}; restored to ACTIVE`,
        );
        void this.refresh?.pushRefresh(SYSTEM_TENANT_SLUG);
      }
      return { id: existing.id, slug: existing.slug };
    }

    try {
      const created = await this.prisma.tenant.create({
        data: {
          slug: SYSTEM_TENANT_SLUG,
          name: SYSTEM_TENANT_NAME,
          status: 'ACTIVE',
          isSystem: true,
          ownerEmail: systemTenantOwnerEmail(),
        },
        select: { id: true, slug: true },
      });
      this.logger.log(
        `Created system tenant ${created.id} (${SYSTEM_TENANT_SLUG}) for the console inbox`,
      );
      // Push a registry refresh so the tenant backend learns the new
      // tenant (and its forced features) now, not on its next poll.
      void this.refresh?.pushRefresh(SYSTEM_TENANT_SLUG);
      return created;
    } catch (error) {
      // Concurrent first use in another replica won the create race
      // (slug unique). Re-read and continue with the winner's row.
      if ((error as { code?: string })?.code === 'P2002') {
        this.systemTenantPromise = null;
        return this.ensureSystemTenant();
      }
      throw error;
    }
  }

  /** Operator proxy: forwards with the operator identity headers. */
  async forwardOperator(input: {
    method: string;
    path: string;
    query?: Record<string, unknown> | null;
    body?: unknown;
    operator?: PlatformRequestUser;
  }): Promise<ProxyResult> {
    const operator = input.operator;
    return this.forward({
      ...input,
      extraHeaders: {
        ...(operator?.id ? { 'x-operator-id': operator.id } : {}),
        ...(operator?.name ? { 'x-operator-name': operator.name } : {}),
        ...(operator?.role ? { 'x-operator-role': operator.role } : {}),
        ...(operator?.email ? { 'x-operator-email': operator.email } : {}),
      },
    });
  }

  /**
   * Public live-chat proxy: per-IP rate limit first (public-leads
   * pattern), then forward WITHOUT any operator identity — the
   * visitor session is whatever the backend issued in the body/query
   * (conversation id + visitor token), never a platform credential.
   */
  async forwardPublic(input: {
    action: PublicLiveChatAction;
    ip?: string;
    method: string;
    path: string;
    query?: Record<string, unknown> | null;
    body?: unknown;
  }): Promise<ProxyResult> {
    const { limit, windowMs } = PUBLIC_LIMITS[input.action];
    await this.rateLimit.assert(
      `live-chat:${input.action}:ip:${input.ip || 'unknown'}`,
      limit,
      windowMs,
      'Too many live-chat requests from this address. Please try again later.',
    );
    return this.forward(input);
  }

  private async forward(input: {
    method: string;
    path: string;
    query?: Record<string, unknown> | null;
    body?: unknown;
    extraHeaders?: Record<string, string>;
  }): Promise<ProxyResult> {
    const secret = process.env.INTERNAL_SERVICE_SECRET;
    if (!secret) {
      throw new ServiceUnavailableException(
        'INTERNAL_SERVICE_SECRET is not configured; console inbox is unavailable',
      );
    }
    const tenant = await this.ensureSystemTenant();
    const method = input.method.toUpperCase();
    const path = input.path.replace(/^\/+/, '');
    const url = `${apiBase()}/internal/console-inbox/${path}${toQueryString(input.query)}`;
    const hasBody =
      method !== 'GET' &&
      method !== 'DELETE' &&
      input.body !== undefined &&
      input.body !== null;

    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          ...(hasBody ? { 'content-type': 'application/json' } : {}),
          'x-platform-service-token': secret,
          'x-system-tenant-id': tenant.id,
          ...correlationHeaders(),
          ...(input.extraHeaders ?? {}),
        },
        ...(hasBody ? { body: JSON.stringify(input.body) } : {}),
        signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `Console inbox forward ${method} ${path} failed: ${message}`,
      );
      throw new BadGatewayException(
        `Console inbox backend unavailable: ${message}`,
      );
    }

    const text = await response.text().catch(() => '');
    let body: unknown = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = { message: text };
      }
    }
    // Status and body pass through verbatim (201 creates, 4xx
    // validation/conflict from the backend, …) — the controller
    // sends them as-is instead of Nest re-wrapping.
    return { status: response.status, body };
  }
}
