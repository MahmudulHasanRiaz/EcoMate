// Phase 3 central-auth cutover — HTTP client for the central auth service.
//
// The tenant backend NEVER reads the auth database (`ecomate_auth`)
// directly (§3.4). Every central-auth fact it needs — session verification,
// org membership, user CRUD — comes over HTTP to the auth service's
// internal URL, with the tenant Host header forwarded so the service
// resolves its baseURL against an allowed host (an unknown Host makes
// the service fail closed with 500 `auth_handler_error` — proven live in
// the Phase 3 probe; the guard therefore always sends the tenant Host,
// never `auth:4200`).
//
// Session verification uses `node:http(s)` rather than fetch because the
// Host header must be set explicitly and undici forbids setting it.
//
// Env: AUTH_INTERNAL_URL first, AUTH_SERVICE_URL fallback, default
// `http://auth:4200` (the compose service name). INTERNAL_SERVICE_SECRET
// is the shared service secret, reused for the /internal/* calls.
import { createHash } from 'node:crypto';
import {
  correlationHeaders,
} from '../common/middleware/correlation-id.middleware';
import * as http from 'node:http';
import * as https from 'node:https';
import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { type UserRole } from '../database/shared-types';
import { getTenantContext, tenantCompound } from '../tenancy/tenant-context';

/** The getSession response shape the guard depends on (BA 1.7.28). */
export interface CentralSession {
  session: {
    id: string;
    userId: string;
    expiresAt: string;
    token?: string;
    /** Active org for this session (NOT a membership gate — see the guard). */
    activeOrganizationId?: string | null;
    /** Central user id of the operator when this session is impersonated. */
    impersonatedBy?: string | null;
    [key: string]: unknown;
  };
  user: {
    id: string;
    email: string;
    emailVerified: boolean;
    name: string;
    role?: string | null;
    platformRole?: string | null;
    twoFactorEnabled?: boolean;
    [key: string]: unknown;
  };
}

export interface CentralUser {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  role: string | null;
  platformRole: string | null;
  createdAt: string;
  organizationId?: string;
  orgRole?: string | null;
}

/** Tenant staff org role → backend UserRole (D5/D12; customers are never members). */
export const ORG_ROLE_TO_USER_ROLE: Record<string, UserRole> = {
  owner: 'superadmin',
  admin: 'admin',
  cashier: 'cashier',
  packing_assistant: 'packing_assistant',
  employee: 'employee',
};

/** Backend UserRole → tenant staff org role (null = no membership, i.e. customer). */
export const USER_ROLE_TO_ORG_ROLE: Record<string, string | null> = {
  superadmin: 'owner',
  admin: 'admin',
  cashier: 'cashier',
  packing_assistant: 'packing_assistant',
  employee: 'employee',
  customer: null,
};

export function mapOrgRoleToUserRole(orgRole: string): UserRole | null {
  return ORG_ROLE_TO_USER_ROLE[orgRole] ?? null;
}

export function mapUserRoleToOrgRole(role: string): string | null {
  if (role in USER_ROLE_TO_ORG_ROLE) {
    return USER_ROLE_TO_ORG_ROLE[role] as string | null;
  }
  return null;
}

interface HttpResult {
  status: number;
  text: string;
  json: any;
}

function parseJson(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

@Injectable()
export class CentralAuthClient {
  /** Session-verification cache: token hash → { session | null, expiresAt }. */
  private readonly sessionCache = new Map<
    string,
    { session: CentralSession | null; expiresAt: number }
  >();
  /**
   * Org-membership cache (token-hash + org + user). The guard checks
   * membership on EVERY staff request and dashboard/channel pages fire
   * many parallel queries, while BA rate-limits per IP+path and every
   * server-to-server call shares the backend's one bucket (100/min) —
   * uncached, a normal page burst 429s and every widget fails. Positive
   * AND negative 45 s (same as the session cache), in-flight dedupe,
   * and a positive entry may be served stale for up to 5 min when the
   * upstream is unavailable (429/5xx/transport) instead of failing
   * every request. A demotion therefore takes effect within 45 s
   * normally, 5 min worst case during an auth outage.
   *
   * Negative TTL raised 5 s → 45 s (2026-12-10 API-style audit): a
   * signed-in non-member (customer, or staff of another tenant) hitting
   * staff routes otherwise re-asks upstream every 5 s against the
   * shared 100/min bucket. Security trade-off, accepted: there is NO
   * grant-flow invalidation of this cache (grants happen in the auth
   * service / platform-api, this cache is backend-process-local), so a
   * user who was checked as a non-member and is then granted
   * membership may keep getting "not a member" for up to 45 s — the
   * same bound a demotion already had via the positive TTL, and only
   * when a negative entry was cached before the grant. A negative
   * entry is never stale-served past its TTL: on upstream failure it
   * fails closed like an uncached check.
   */
  private readonly memberCache = new Map<
    string,
    { role: string | null; expiresAt: number; staleUntil: number }
  >();
  private readonly memberInflight = new Map<
    string,
    Promise<string | null>
  >();
  private readonly orgListCache = new Map<
    string,
    {
      orgs: Array<{ id: string; slug?: string; name?: string }>;
      expiresAt: number;
      staleUntil: number;
    }
  >();
  private readonly orgListInflight = new Map<
    string,
    Promise<Array<{ id: string; slug?: string; name?: string }>>
  >();
  /**
   * Bulk org-member cache (identity collapse 2026-12-07): the users /
   * customers list endpoints resolve every row's role from ONE
   * /internal/memberships call instead of N single-row lookups. Same
   * TTL shape as the org list (45 s positive, 5 s empty, 5 min stale
   * on upstream failure) — a demotion takes effect within 45 s normally.
   */
  private readonly memberListCache = new Map<
    string,
    {
      members: Array<{ userId: string; role: string }>;
      expiresAt: number;
      staleUntil: number;
    }
  >();
  private readonly memberListInflight = new Map<
    string,
    Promise<Array<{ userId: string; role: string }>>
  >();
  /** Linked-account id cache (facebook etc.): stable data, 60 s TTL. */
  private readonly linkedAccountCache = new Map<
    string,
    { accountId: string | null; expiresAt: number }
  >();
  private readonly logger = new Logger(CentralAuthClient.name);
  // Reuse upstream sockets: node:http's default agent opens a fresh TCP
  // connection per call, adding handshake latency to every cold-cache
  // session/membership check on the guard hot path.
  private readonly httpAgent = new http.Agent({ keepAlive: true, maxSockets: 32 });
  private readonly httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 32 });
  private readonly sessionInflight = new Map<string, Promise<CentralSession | null>>();

  private baseUrl(): string {
    const raw =
      process.env['AUTH_INTERNAL_URL'] ||
      process.env['AUTH_SERVICE_URL'] ||
      'http://auth:4200';
    return raw.replace(/\/+$/, '');
  }

  private internalSecret(): string | undefined {
    return process.env['INTERNAL_SERVICE_SECRET'];
  }

  /**
   * Resolve the current tenant id for org calls (ALS → DEFAULT_TENANT_ID
   * → test-only fallback, same chain as tenantCompound). Throws when
   * none resolves — the guard must never call the service with a
   * wrong/empty org id.
   */
  resolveTenantIdForOrg(): string {
    return tenantCompound({}).tenantId;
  }

  /** The tenant Host to forward (ALS canonical host, else the request host). */
  tenantHost(fallbackHost?: string): string | undefined {
    return getTenantContext()?.canonicalHost ?? fallbackHost;
  }

  private request(
    path: string,
    opts: {
      method?: string;
      cookie?: string;
      host?: string;
      body?: unknown;
      internal?: boolean;
      timeoutMs?: number;
    },
  ): Promise<HttpResult> {
    const url = new URL(this.baseUrl() + path);
    const isHttps = url.protocol === 'https:';
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (opts.cookie) {
      headers['Cookie'] = opts.cookie;
    }
    // The tenant Host is what the service resolves its baseURL against;
    // without it the service 500s on unknown hosts (auth_handler_error).
    if (opts.host) {
      headers['Host'] = opts.host;
      // Better Auth 1.7.28 origin check (validateOrigin): a non-GET call
      // carrying a session cookie with neither Origin nor Referer is
      // rejected 403 MISSING_OR_NULL_ORIGIN. Server-to-server calls have
      // no browser Origin, so send the tenant origin explicitly — it is
      // trusted by the auth service via the live trustedOrigins registry
      // (tenant subdomain origins). Local hosts use http, the rest https.
      const hostNoPort = opts.host.split(':')[0];
      const scheme =
        hostNoPort === 'localhost' || hostNoPort === '127.0.0.1'
          ? 'http'
          : 'https';
      headers['Origin'] = `${scheme}://${opts.host}`;
    }
    if (opts.internal && this.internalSecret()) {
      headers['x-platform-service-token'] = this.internalSecret() as string;
    }
    // Correlation propagation: auth adopts x-correlation-id as its
    // request id, so one id traces backend/platform -> auth.
    Object.assign(headers, correlationHeaders());
    let bodyText: string | undefined;
    if (opts.body !== undefined) {
      bodyText = JSON.stringify(opts.body);
      headers['Content-Type'] = 'application/json';
    }
    const timeoutMs = opts.timeoutMs ?? 10_000;
    return new Promise<HttpResult>((resolve, reject) => {
      const req = (isHttps ? https : http).request(
        {
          hostname: url.hostname,
          port: url.port ? Number(url.port) : isHttps ? 443 : 80,
          path: url.pathname + url.search,
          method: opts.method ?? 'GET',
          headers,
          agent: isHttps ? this.httpsAgent : this.httpAgent,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            resolve({
              status: res.statusCode ?? 0,
              text,
              json: parseJson(text),
            });
          });
        },
      );
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error('central-auth request timed out'));
      });
      req.on('error', reject);
      if (bodyText !== undefined) req.write(bodyText);
      req.end();
    });
  }

  private sessionTokenFromCookie(cookie: string | undefined): string | null {
    if (!cookie) return null;
    for (const part of cookie.split(';')) {
      const trimmed = part.trim();
      if (
        trimmed.startsWith('__Secure-better-auth.session_token=') ||
        trimmed.startsWith('better-auth.session_token=')
      ) {
        return decodeURIComponent(trimmed.split('=')[1] ?? '');
      }
    }
    return null;
  }

  private cacheKey(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  /**
   * Verify a BA session against the central service.
   *
   * Returns the session, or null when there is no session / the token is
   * invalid (5 s negative cache). Throws ServiceUnavailableException on
   * transport/5xx failure — the guard fails CLOSED on outage, and an
   * outage is never cached. `disableCookieCache=true` on every call:
   * the guard computes roles + impersonation on every request, so every
   * verification is a sensitive check and must not read the 300 s
   * cookie cache (BA 1.7.28 honours the param over HTTP).
   *
   * `session_data` alone never authenticates: without a session-token
   * cookie there is no upstream call and the result is null (proven live:
   * session_data alone returns `{ session: null }`).
   */
  async getSession(
    cookie: string | undefined,
    host: string | undefined,
  ): Promise<CentralSession | null> {
    const token = this.sessionTokenFromCookie(cookie);
    if (!cookie || !token) return null;
    const key = this.cacheKey(token);
    const cached = this.sessionCache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.session;
    }
    if (cached) this.sessionCache.delete(key);
    const inflight = this.sessionInflight.get(key);
    if (inflight) return inflight;
    const promise = this.fetchSession(cookie, host, key).finally(() =>
      this.sessionInflight.delete(key),
    );
    this.sessionInflight.set(key, promise);
    return promise;
  }

  private async fetchSession(
    cookie: string,
    host: string | undefined,
    key: string,
  ): Promise<CentralSession | null> {
    let result: HttpResult;
    try {
      result = await this.request(
        '/api/better-auth/get-session?disableCookieCache=true',
        { cookie, host },
      );
    } catch (err) {
      throw new ServiceUnavailableException(
        `Central auth service unavailable: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (result.status >= 500 || result.status === 429) {
      // 429 is an upstream limit, not an expired session — never cache
      // it as a null session or the guard 401s a signed-in user.
      throw new ServiceUnavailableException({
        statusCode: 503,
        code: 'AUTH_UPSTREAM_UNAVAILABLE',
        message: 'Central auth service unavailable',
      });
    }
    const session =
      result.json && typeof result.json === 'object' && result.json.session
        ? (result.json as CentralSession)
        : null;
    // Positive TTL 45 s; negative (null session) 5 s. Outages are never
    // cached (the throw above bypasses this write).
    const ttlMs = session ? 45_000 : 5_000;
    this.sessionCache.set(key, {
      session,
      expiresAt: Date.now() + ttlMs,
    });
    return session;
  }

  /**
   * List the orgs the session user belongs to (BA organization/list).
   * Returns [] on 401 (no session); throws ServiceUnavailableException
   * on transport/429/5xx/other non-200. Cached like membership (see
   * memberCache) so a burst cannot 429 the shared upstream bucket.
   */
  async listOrganizations(
    cookie: string | undefined,
    host: string | undefined,
  ): Promise<Array<{ id: string; slug?: string; name?: string }>> {
    const token = this.sessionTokenFromCookie(cookie);
    if (!token) return this.fetchOrganizations(cookie, host);
    const key = this.cacheKey(token);
    const cached = this.orgListCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.orgs;
    const inflight = this.orgListInflight.get(key);
    if (inflight) return inflight;
    const promise = this.fetchOrganizations(cookie, host)
      .then((orgs) => {
        this.orgListCache.set(key, {
          orgs,
          expiresAt: Date.now() + (orgs.length ? 45_000 : 5_000),
          staleUntil: Date.now() + 300_000,
        });
        return orgs;
      })
      .catch((err) => {
        if (cached && cached.orgs.length && cached.staleUntil > Date.now()) {
          return cached.orgs;
        }
        throw err;
      })
      .finally(() => this.orgListInflight.delete(key));
    this.orgListInflight.set(key, promise);
    return promise;
  }

  private async fetchOrganizations(
    cookie: string | undefined,
    host: string | undefined,
  ): Promise<Array<{ id: string; slug?: string; name?: string }>> {
    let result: HttpResult;
    try {
      result = await this.request(
        '/api/better-auth/organization/list?disableCookieCache=true',
        { cookie, host },
      );
    } catch (err) {
      throw new ServiceUnavailableException(
        `Central auth service unavailable: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (result.status === 401) return [];
    if (result.status !== 200 || !Array.isArray(result.json)) {
      this.logger.warn(
        `organization/list upstream HTTP ${result.status}`,
      );
      throw new ServiceUnavailableException({ statusCode: 503, code: 'AUTH_UPSTREAM_UNAVAILABLE', message: 'Central auth service unavailable' });
    }
    return result.json as Array<{ id: string; slug?: string; name?: string }>;
  }

  /**
   * Fetch one org's membership for a user (BA get-full-organization).
   * Returns the member's org role, or null when the user is not a member
   * (400 unknown org / 403 not-a-member). Throws ServiceUnavailableException
   * on transport/429/5xx/other non-200 — membership is a sensitive check
   * and must fail closed, never be treated as "not a member". Cached +
   * in-flight deduped (see memberCache): the guard calls this on every
   * staff request and parallel page queries must not 429 upstream.
   */
  async getOrganizationMember(
    cookie: string | undefined,
    host: string | undefined,
    orgId: string,
    userId: string,
  ): Promise<string | null> {
    const token = this.sessionTokenFromCookie(cookie);
    if (!token) return this.fetchOrganizationMember(cookie, host, orgId, userId);
    const key = `${this.cacheKey(token)}:${orgId}:${userId}`;
    const cached = this.memberCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.role;
    const inflight = this.memberInflight.get(key);
    if (inflight) return inflight;
    const promise = this.fetchOrganizationMember(cookie, host, orgId, userId)
      .then((role) => {
        this.memberCache.set(key, {
          role,
          // 45 s both ways — see memberCache comment (grant delay ≤45 s).
          expiresAt: Date.now() + 45_000,
          staleUntil: Date.now() + 300_000,
        });
        return role;
      })
      .catch((err) => {
        // Upstream unavailable (incl. 429): a recently-proven membership
        // beats failing every dashboard/channel request; bounded stale.
        if (cached?.role && cached.staleUntil > Date.now()) return cached.role;
        throw err;
      })
      .finally(() => this.memberInflight.delete(key));
    this.memberInflight.set(key, promise);
    return promise;
  }

  private async fetchOrganizationMemberInternal(
    orgId: string,
    userId: string,
  ): Promise<string | null | undefined> {
    if (!this.internalSecret()) return undefined;
    let result: HttpResult;
    try {
      result = await this.request(
        `/internal/membership?organizationId=${encodeURIComponent(orgId)}&userId=${encodeURIComponent(userId)}`,
        { internal: true },
      );
    } catch {
      return undefined; // fall back to BA path below
    }
    if (result.status === 200) {
      return typeof result.json?.role === 'string' ? result.json.role : null;
    }
    if (result.status === 404) return undefined; // older auth-service
    throw new ServiceUnavailableException({ statusCode: 503, code: 'AUTH_UPSTREAM_UNAVAILABLE', message: 'Central auth service unavailable' });
  }

  /**
   * Single member role via the internal endpoint (no session cookie
   * needed — service-to-service). Identity collapse (2026-12-07): the
   * tenant DB stores no role, so staff-role checks in service code
   * (deactivate/reactivate/remove, customer-vs-staff) resolve the role
   * here. Fail-closed: no secret, 404 (older auth-service) or any
   * upstream failure throws ServiceUnavailable — a role check must
   * never be treated as "not a member".
   */
  async getMemberRoleInternal(
    orgId: string,
    userId: string,
  ): Promise<string | null> {
    const role = await this.fetchOrganizationMemberInternal(orgId, userId);
    if (role === undefined) {
      throw new ServiceUnavailableException(
        'Central auth service cannot resolve org membership (missing INTERNAL_SERVICE_SECRET or auth-service predates /internal/membership)',
      );
    }
    return role;
  }

  /**
   * Every member row of one org (userId + org role) via the internal
   * bulk endpoint. Identity collapse (2026-12-07): list endpoints
   * resolve roles from this ONE call instead of a lookup per profile.
   * Cached + in-flight deduped like the org list. A 404 means the
   * auth-service predates the endpoint — fail closed with a clear
   * deploy-order message (deploy auth-service first); never silently
   * return [] or a list would show every staff member as a customer.
   */
  async listOrganizationMembersInternal(
    orgId: string,
  ): Promise<Array<{ userId: string; role: string }>> {
    const cached = this.memberListCache.get(orgId);
    if (cached && cached.expiresAt > Date.now()) return cached.members;
    const inflight = this.memberListInflight.get(orgId);
    if (inflight) return inflight;
    const promise = this.fetchOrganizationMembersInternal(orgId)
      .then((members) => {
        this.memberListCache.set(orgId, {
          members,
          expiresAt: Date.now() + (members.length ? 45_000 : 5_000),
          staleUntil: Date.now() + 300_000,
        });
        return members;
      })
      .catch((err) => {
        if (cached && cached.members.length && cached.staleUntil > Date.now()) {
          return cached.members;
        }
        throw err;
      })
      .finally(() => this.memberListInflight.delete(orgId));
    this.memberListInflight.set(orgId, promise);
    return promise;
  }

  private async fetchOrganizationMembersInternal(
    orgId: string,
  ): Promise<Array<{ userId: string; role: string }>> {
    if (!this.internalSecret()) {
      throw new ServiceUnavailableException(
        'Central auth service cannot list org members (INTERNAL_SERVICE_SECRET is not configured)',
      );
    }
    let result: HttpResult;
    try {
      result = await this.request(
        `/internal/memberships?organizationId=${encodeURIComponent(orgId)}`,
        { internal: true },
      );
    } catch (err) {
      throw new ServiceUnavailableException(
        `Central auth service unavailable: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (result.status === 404) {
      throw new ServiceUnavailableException(
        'Central auth service predates /internal/memberships — deploy the auth-service before the backend',
      );
    }
    if (result.status !== 200 || !Array.isArray(result.json?.members)) {
      this.logger.warn(
        `internal/memberships upstream HTTP ${result.status}`,
      );
      throw new ServiceUnavailableException({ statusCode: 503, code: 'AUTH_UPSTREAM_UNAVAILABLE', message: 'Central auth service unavailable' });
    }
    return (result.json.members as Array<{ userId: string; role: string }>)
      .filter((m) => typeof m?.userId === 'string' && typeof m?.role === 'string');
  }

  /**
   * Linked-account id for one provider (e.g. facebook → Meta fb_login_id).
   * Identity collapse (2026-12-07): the tenant DB dropped its Better Auth
   * account table, so the tracking identity resolver reads the central
   * linked account here. 404 → null (most users have no such account).
   * Cached 60 s — linked accounts are stable data.
   */
  async getCentralLinkedAccount(
    userId: string,
    providerId: string,
  ): Promise<string | null> {
    const key = `${userId}:${providerId}`;
    const cached = this.linkedAccountCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.accountId;
    let result: HttpResult;
    try {
      result = await this.request(
        `/internal/users/${encodeURIComponent(userId)}/accounts?providerId=${encodeURIComponent(providerId)}`,
        { internal: true },
      );
    } catch (err) {
      throw new ServiceUnavailableException(
        `Central auth service unavailable: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (result.status === 404) {
      this.linkedAccountCache.set(key, { accountId: null, expiresAt: Date.now() + 60_000 });
      return null;
    }
    if (result.status !== 200 || typeof result.json?.accountId !== 'string') {
      throw new ServiceUnavailableException(
        `Central auth service error while trying to fetch linked account (HTTP ${result.status})`,
      );
    }
    const accountId = result.json.accountId as string;
    this.linkedAccountCache.set(key, { accountId, expiresAt: Date.now() + 60_000 });
    return accountId;
  }

  private async fetchOrganizationMember(
    cookie: string | undefined,
    host: string | undefined,
    orgId: string,
    userId: string,
  ): Promise<string | null> {
    // Single-row internal lookup first: get-full-organization returns
    // EVERY member of the tenant, so its cost grows with staff count.
    const internal = await this.fetchOrganizationMemberInternal(orgId, userId);
    if (internal !== undefined) return internal;
    let result: HttpResult;
    try {
      result = await this.request(
        `/api/better-auth/organization/get-full-organization?organizationId=${encodeURIComponent(orgId)}&disableCookieCache=true`,
        { cookie, host },
      );
    } catch (err) {
      throw new ServiceUnavailableException(
        `Central auth service unavailable: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (result.status === 400 || result.status === 403) return null;
    if (result.status !== 200 || !result.json?.members) {
      this.logger.warn(
        `organization/get-full-organization upstream HTTP ${result.status}`,
      );
      throw new ServiceUnavailableException({ statusCode: 503, code: 'AUTH_UPSTREAM_UNAVAILABLE', message: 'Central auth service unavailable' });
    }
    const member = (result.json.members as Array<{
      userId: string;
      role: string;
    }>).find((m) => m.userId === userId);
    return member?.role ?? null;
  }

  /**
   * Change the current user's password on the central service (BA
   * change-password). Forwards the session cookie + tenant Host so the
   * service authenticates the caller. `revokeOtherSessions: true` is
   * passed explicitly — BA's default is NOT to revoke (verified in the
   * 1.7.28 dist), and the old hijack revoked other sessions on password
   * change (H10). BA 400 → BadRequest, 401 → Unauthorized, 5xx/transport
   * → ServiceUnavailable.
   */
  async changeCentralPassword(
    cookie: string | undefined,
    host: string | undefined,
    currentPassword: string,
    newPassword: string,
  ): Promise<void> {
    let result: HttpResult;
    try {
      result = await this.request('/api/better-auth/change-password', {
        method: 'POST',
        cookie,
        host,
        body: {
          currentPassword,
          newPassword,
          revokeOtherSessions: true,
        },
      });
    } catch (err) {
      throw new ServiceUnavailableException(
        `Central auth service unavailable: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (result.status === 200 || result.status === 204) return;
    if (result.status === 401) {
      throw new UnauthorizedException('Current session is not valid');
    }
    if (result.status === 400) {
      throw new BadRequestException(
        result.json?.message ?? 'Password change failed',
      );
    }
    throw new ServiceUnavailableException(
      `Central auth service error (HTTP ${result.status})`,
    );
  }

  /**
   * Password-reset email via the central Better Auth forget-password
   * endpoint (identity collapse 2026-12-07: the tenant AuthService
   * forgot-password/OTP flow is deleted — resets go through central
   * auth, which owns the password). Anti-enumeration: an unknown email
   * is a silent success (BA returns 200 for unknown emails; a 404 here
   * is treated the same, never leaked). The tenant host is forwarded so
   * the reset link points at the tenant, not the internal service URL.
   */
  async requestCentralPasswordReset(
    email: string,
    host?: string,
  ): Promise<void> {
    let result: HttpResult;
    try {
      result = await this.request('/api/better-auth/forget-password', {
        method: 'POST',
        host,
        body: { email },
      });
    } catch (err) {
      throw new ServiceUnavailableException(
        `Central auth service unavailable: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (result.status === 200 || result.status === 204) return;
    if (result.status === 404) return; // unknown email: silent success
    if (result.status === 400) {
      throw new BadRequestException(
        result.json?.message ?? 'Password reset request failed',
      );
    }
    throw new ServiceUnavailableException(
      `Central auth service error (HTTP ${result.status})`,
    );
  }

  // --- Internal user CRUD (service-to-service, x-platform-service-token) ---

  async createCentralUser(input: {
    email: string;
    name: string;
    password?: string;
    emailVerified?: boolean;
    organizationId?: string;
    orgRole?: string;
  }): Promise<CentralUser> {
    const result = await this.request('/internal/users', {
      method: 'POST',
      internal: true,
      body: input,
    });
    this.assertInternalOk(result, 201, 'create central user');
    return result.json as CentralUser;
  }

  async updateCentralUser(
    id: string,
    input: {
      name?: string;
      email?: string;
      password?: string;
      emailVerified?: boolean;
      organizationId?: string;
      orgRole?: string | null;
    },
  ): Promise<CentralUser> {
    const result = await this.request(
      `/internal/users/${encodeURIComponent(id)}`,
      { method: 'PATCH', internal: true, body: input },
    );
    this.assertInternalOk(result, 200, 'update central user');
    return result.json as CentralUser;
  }

  async deleteCentralUser(id: string): Promise<void> {
    const result = await this.request(
      `/internal/users/${encodeURIComponent(id)}`,
      { method: 'DELETE', internal: true },
    );
    if (result.status === 404) return;
    this.assertInternalOk(result, 200, 'delete central user');
  }

  async getCentralUserById(id: string): Promise<CentralUser | null> {
    const result = await this.request(
      `/internal/users/${encodeURIComponent(id)}`,
      { method: 'GET', internal: true },
    );
    if (result.status === 404) return null;
    this.assertInternalOk(result, 200, 'fetch central user');
    return result.json as CentralUser;
  }

  async getCentralUserByEmail(email: string): Promise<CentralUser | null> {
    const result = await this.request(
      `/internal/users/by-email?email=${encodeURIComponent(email)}`,
      { method: 'GET', internal: true },
    );
    if (result.status === 404) return null;
    this.assertInternalOk(result, 200, 'fetch central user by email');
    return result.json as CentralUser;
  }

  async searchCentralUsers(
    query: string,
    limit = 20,
  ): Promise<Array<{ id: string; name: string; email: string }>> {
    const result = await this.request(
      `/internal/users/search?q=${encodeURIComponent(query)}&limit=${limit}`,
      { method: 'GET', internal: true },
    );
    this.assertInternalOk(result, 200, 'search central users');
    return (result.json?.users ?? []) as Array<{
      id: string;
      name: string;
      email: string;
    }>;
  }

  private assertInternalOk(
    result: HttpResult,
    expected: number,
    action: string,
  ): void {
    if (result.status === expected) return;
    if (result.status >= 500) {
      throw new ServiceUnavailableException(
        `Central auth service error while trying to ${action} (HTTP ${result.status})`,
      );
    }
    const message =
      result.json?.error ?? result.json?.message ?? `HTTP ${result.status}`;
    throw new Error(`Failed to ${action}: ${message}`);
  }
}
