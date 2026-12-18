// Plain Node http server around the Better Auth WHATWG handler.
//
// Shape (spike-proven): `auth.handler(Request)` — the same rebuild the
// backend's Fastify hijack does — instead of `toNodeHandler`, because the
// wrapper needs the request body and the response status for the lockout
// accounting, the list-sessions shaping, and the crash guard.
//
// Crash guard (Phase 0 production blocker, mandatory): with no `fallback`
// host configured, an unknown Host makes Better Auth THROW. An unwrapped
// handler turns that into an unhandled rejection that kills the whole
// Node process (proven twice in the Phase 0 spike). This wrapper catches
// every handler throw, answers **500**, increments the unknown-host
// metric, and keeps serving. Deviation from the spike note (which
// recommended 403): this brief specifies 500, so 500 it is — the
// fail-closed property (no auth performed) is identical either way.
//
// Also in this wrapper (never in Better Auth itself):
// - sign-in account lockout (src/lockout.ts) + per-IP sign-in / MFA
//   challenge guards (src/ip-limits.ts),
// - stripping raw session `token`s from list-sessions responses (the
//   service must never expose them to a browser client),
// - structured request + audit logs, /health, /metrics.
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import type { PrismaClient } from './generated/prisma/index.js';
import type { betterAuth } from 'better-auth';
import type { AuthServiceConfig } from './config.js';
import { logger } from './logger.js';
import { metrics } from './metrics.js';
import {
  checkLockout,
  clearLockout,
  recordFailedSignIn,
} from './lockout.js';
import { IpLimiter } from './ip-limits.js';
import { maskPhone } from './sms-sender.js';
import { handleImpersonationIssue } from './impersonation-issue.js';
import { SOCIAL_PROVIDERS, validateReturnTo } from './social-handoff.js';
import { renderSocialStartPage, renderTwoFactorPage } from './social-pages.js';
import {
  handleCreateInternalUser,
  handleDeleteInternalUser,
  handleGetInternalUserByEmail,
  handleGetInternalUserById,
  handleListUserSessions,
  handleProvisionOrganization,
  handleResetUserMfa,
  handleRevokeAllUserSessions,
  handleRevokeUserSession,
  handleGetMembership,
  handleGetUserAccount,
  handleListMemberships,
  handleRoleSync,
  handleSearchInternalUsers,
  handleUpdateInternalUser,
} from './internal-routes.js';
import type { TenantRegistry } from './tenant-registry.js';
import { resolveClientIp, trustedProxyRanges } from './client-ip.js';
import type { ServiceTableDeps } from './database/service-tables.js';
import {
  directReadDeps,
  findUserByEmailInsensitive,
  findUserIdByEmailInsensitive,
} from './database/direct-reads.js';
import { useDrizzleAuthClosure } from './database/flags.js';

export type AuthInstance = ReturnType<typeof betterAuth>;

export interface ServerDeps {
  auth: AuthInstance;
  prisma: PrismaClient;
  config: AuthServiceConfig;
  /**
   * Live tenant registry (Phase 3). When present the server refreshes
   * it on a 60 s timer so the allowedHosts sync converges even with no
   * auth traffic (a lazy-only refresh could never run for a host that
   * 500s at baseURL resolution). The timer is unref'd and stops when
   * the server closes.
   */
  registry?: TenantRegistry | null;
  /** Boot-snapshot service-table deps (packet 33 D); absent = Prisma. */
  serviceTables?: ServiceTableDeps;
}

const BASE_PATH = '/api/better-auth';
const SIGN_IN_PATH = '/sign-in/email';
// D7 flip: OTP sign-in shares the per-IP sign-in pacing (see below).
const OTP_SIGN_IN_PATH = '/sign-in/email-otp';
// SMS gateway phase: phone-OTP verify shares the same pacing — a
// successful verify clears the IP's failures, failed verifies count
// toward the block, never toward the DB account lockout.
const SMS_OTP_VERIFY_PATH = '/phone-number/verify';
// OTP-send user-existence gate (Bug 2, 2026-11-30): the two endpoints
// that mail an OTP code. See the gate before dispatch.
const OTP_SEND_PATHS = new Set([
  '/email-otp/send-verification-otp',
  '/email-otp/request-password-reset',
]);
const MFA_CHALLENGE_PATHS = new Set([
  '/two-factor/verify-totp',
  '/two-factor/verify-backup-code',
]);

const LOCKED_MESSAGE =
  'Account is temporarily locked due to too many failed login attempts. Please try again later.';

function getClientIp(
  req: http.IncomingMessage,
  trustedProxies: string[] = [],
): string {
  // Trusted-proxy walk (Caddy appends its peer to X-Forwarded-For;
  // leftmost entries are client-forgeable). Taking the first entry
  // let a client rotate the per-IP sign-in/MFA buckets and poison
  // lockout/audit IPs at will. AUTH_TRUSTED_PROXIES adds an upstream
  // proxy's ranges (same list Better Auth walks).
  const ranges = trustedProxyRanges(
    { AUTH_TRUSTED_PROXIES: trustedProxies.join(',') },
    'AUTH_TRUSTED_PROXIES',
  );
  const ip = resolveClientIp(
    req.socket.remoteAddress,
    req.headers['x-forwarded-for'],
    ranges,
  );
  return ip === '0.0.0.0' ? 'unknown' : ip;
}

function parseJsonBody(raw: Buffer): Record<string, unknown> | null {
  if (raw.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(raw.toString('utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Round 8: request bodies were buffered with NO size cap — a single
 * client could stream unbounded bytes into memory. Auth payloads
 * (credentials, OTP, internal user/org writes) are small JSON; 5 MiB
 * is generous headroom (e.g. a base64 profile image) while bounding
 * per-request memory. Oversize answers 413, never a truncated parse.
 */
export const MAX_BODY_BYTES = 5 * 1024 * 1024;

export class BodyTooLargeError extends Error {
  constructor() {
    super('request body too large');
    this.name = 'BodyTooLargeError';
  }
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new BodyTooLargeError());
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

interface AuditRule {
  event: string;
  statuses?: number[];
}

const AUDIT_RULES: Record<string, AuditRule> = {
  '/sign-up/email': { event: 'auth.sign_up' },
  '/sign-in/email': { event: 'auth.sign_in' },
  // D7 flip: OTP sign-in + OTP reset audited under their own events.
  '/sign-in/email-otp': { event: 'auth.sign_in_otp' },
  // SMS gateway phase: phone-OTP send + verify audited under their own
  // events. The phone number is recorded MASKED (see the audit block
  // below) — never the full number.
  '/phone-number/send-otp': { event: 'auth.sms_otp.sent' },
  '/phone-number/verify': { event: 'auth.sign_in_sms_otp' },
  '/email-otp/send-verification-otp': {
    event: 'auth.otp.sent',
  },
  '/email-otp/request-password-reset': {
    event: 'auth.password_reset_otp.requested',
  },
  '/email-otp/reset-password': {
    event: 'auth.password_reset_otp.completed',
  },
  '/request-password-reset': { event: 'auth.password_reset.requested' },
  '/reset-password': { event: 'auth.password_reset.completed' },
  '/organization/create': { event: 'auth.organization.created' },
  '/organization/set-active': { event: 'auth.organization.set_active' },
  '/two-factor/enable': { event: 'auth.totp.enabled' },
  '/two-factor/verify-totp': { event: 'auth.totp.verified' },
  '/two-factor/verify-backup-code': { event: 'auth.totp.backup_code_verified' },
  '/two-factor/disable': { event: 'auth.totp.disabled' },
  '/revoke-session': { event: 'auth.session.revoked' },
  '/revoke-sessions': { event: 'auth.sessions.revoked' },
  '/revoke-other-sessions': { event: 'auth.other_sessions.revoked' },
  // D8 stop-impersonating: the wrapper parses the 200 response body for
  // user.id (the restored admin) and includes it as actorId (below).
  '/admin/stop-impersonating': { event: 'auth.impersonation.stopped' },
};

export function createServer(deps: ServerDeps): http.Server {
  const { auth, prisma, config, registry, serviceTables } = deps;

  // Tenant-registry background refresh (Phase 3): keeps the trustedOrigins
  // snapshot and the allowedHosts sync fresh independent of request
  // traffic. Stops when the server closes; unref'd so tests that forget
  // to close still exit.
  if (registry) {
    registry.startAutoRefresh();
  }

  // Per-IP guards (in-memory; see src/ip-limits.ts for the scaling note).
  const ipSignIn = new IpLimiter({
    maxFailures: config.ipSignIn.maxFailures,
    windowSeconds: config.ipSignIn.windowSeconds,
    blockMinutes: config.ipSignIn.blockMinutes,
  });
  const ipMfa = new IpLimiter({
    maxFailures: config.ipMfaChallenge.maxAttempts,
    windowSeconds: config.ipMfaChallenge.windowSeconds,
    // The MFA cap blocks for the rest of its window (platform parity:
    // 10 attempts per 10 min — the block length equals the window).
    blockMinutes: Math.ceil(config.ipMfaChallenge.windowSeconds / 60),
  });

  const server = http.createServer((req, res) => {
    void (async () => {
      const startedAt = Date.now();
      // Correlation propagation (launch-gap audit 2026-12-10): honour
      // the caller's x-correlation-id (backend/platform internal
      // clients send it) so one id traces a request across services;
      // x-request-id keeps precedence for existing callers. Only
      // bounded, header-safe ids are adopted — anything else gets a
      // fresh UUID (log/header injection defence).
      const inboundId = (name: string): string | undefined => {
        const value = req.headers[name];
        return typeof value === 'string' &&
          /^[A-Za-z0-9._-]{1,128}$/.test(value)
          ? value
          : undefined;
      };
      const requestId =
        inboundId('x-request-id') ??
        inboundId('x-correlation-id') ??
        randomUUID();
      const method = (req.method || 'GET').toUpperCase();
      const rawUrl = req.url || '/';
      let pathname = '/';
      try {
        pathname = new URL(rawUrl, 'http://internal').pathname;
      } catch {
        pathname = rawUrl.split('?')[0];
      }

      const sendJson = (
        status: number,
        body: unknown,
        extraHeaders: Record<string, string> = {},
      ): void => {
        const payload = Buffer.from(JSON.stringify(body), 'utf8');
        res.writeHead(status, {
          'content-type': 'application/json',
          'content-length': payload.length,
          'x-request-id': requestId,
          'x-correlation-id': requestId,
          ...extraHeaders,
        });
        res.end(payload);
        metrics.observeRequest(routeLabel(pathname), status);
        logger.info('http.request', {
          requestId,
          method,
          route: routeLabel(pathname),
          status,
          ms: Date.now() - startedAt,
        });
      };

      const sendHtml = (status: number, html: string, route: string): void => {
        const payload = Buffer.from(html, 'utf8');
        res.writeHead(status, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': payload.length,
          'x-request-id': requestId,
          'x-correlation-id': requestId,
        });
        res.end(payload);
        metrics.observeRequest(route, status);
        logger.info('http.request', {
          requestId,
          method,
          route,
          status,
          ms: Date.now() - startedAt,
        });
      };

      // --- Non-auth operational endpoints -------------------------------
      if (pathname === '/health' && method === 'GET') {
        try {
          // Packet 36 D: probe the live BA database path. Adapter
          // closure ON -> scoped Drizzle pool SELECT 1 (fail closed
          // 503 if unwired); OFF -> exact Prisma $queryRaw as before.
          if (useDrizzleAuthClosure('auth.adapter', serviceTables?.env)) {
            if (!serviceTables?.authDb) {
              throw new Error(
                'auth.adapter flag is ON but no AuthDrizzleDb was supplied',
              );
            }
            await serviceTables.authDb.rawQuery('SELECT 1');
          } else {
            await prisma.$queryRaw`SELECT 1`;
          }
          sendJson(200, { status: 'ok', db: 'ok' });
        } catch (err) {
          logger.error('health.db_unreachable', {
            requestId,
            error: String(err),
          });
          sendJson(503, { status: 'degraded', db: 'error' });
        }
        return;
      }
      if (pathname === '/metrics' && method === 'GET') {
        const body = metrics.renderPrometheus();
        res.writeHead(200, {
          'content-type': 'text/plain; version=0.0.4',
          'content-length': Buffer.byteLength(body),
          'x-request-id': requestId,
          'x-correlation-id': requestId,
        });
        res.end(body);
        metrics.observeRequest('/metrics', 200);
        return;
      }

      // Request body + headers (needed by /internal/* AND by BA dispatch).
      const hasBody = method === 'POST' || method === 'PUT' || method === 'PATCH';
      let rawBody: Buffer;
      try {
        rawBody = hasBody ? await readBody(req) : Buffer.alloc(0);
      } catch (err) {
        if (err instanceof BodyTooLargeError) {
          sendJson(413, { error: 'body_too_large' });
          return;
        }
        throw err;
      }
      const jsonBody = hasBody ? parseJsonBody(rawBody) : null;
      const email =
        typeof jsonBody?.email === 'string' ? jsonBody.email : undefined;
      const phoneNumber =
        typeof jsonBody?.phoneNumber === 'string'
          ? jsonBody.phoneNumber
          : undefined;
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          for (const v of value) headers.append(name, v);
        } else {
          headers.set(name, value);
        }
      }
      const ip = getClientIp(req, config.trustedProxies);

      // --- Internal service routes (NOT Better Auth endpoints) -----------
      // Plain routes handled before BA dispatch. Caddy 404s /internal/*
      // on the auth host; only platform-api and the tenant backend call
      // these on the internal URL. Each handler enforces the internal
      // secret + direct private peer itself (503 when unconfigured).
      // The three original routes are POST-only (as before); the Phase 3
      // /internal/users/* routes take GET/PATCH/DELETE as well, and read
      // query params + the :id path segment (parsed below).
      if (pathname.startsWith('/internal/')) {
        const query = Object.fromEntries(
          new URL(req.url ?? '/', 'http://localhost').searchParams,
        );
        const peerAddress = req.socket.remoteAddress;
        const internalReq = { body: jsonBody, headers, ip, requestId, query, peerAddress };
        if (pathname === '/internal/membership' && method === 'GET') {
          const result = await handleGetMembership({ prisma, config, serviceTables }, internalReq);
          sendJson(result.status, result.json);
          return;
        }
        if (pathname === '/internal/memberships' && method === 'GET') {
          const result = await handleListMemberships({ prisma, config, serviceTables }, internalReq);
          sendJson(result.status, result.json);
          return;
        }
        const userAccountMatch = pathname.match(
          /^\/internal\/users\/([^/]+)\/accounts$/,
        );
        if (userAccountMatch && method === 'GET') {
          const result = await handleGetUserAccount(
            { prisma, config, serviceTables },
            {
              ...internalReq,
              params: { userId: decodeURIComponent(userAccountMatch[1]) },
            },
          );
          sendJson(result.status, result.json);
          return;
        }
        // Phase 3 user CRUD (tenant backend; internal secret).
        if (pathname === '/internal/users' && method === 'POST') {
          const result = await handleCreateInternalUser(
            { prisma, config, serviceTables },
            internalReq,
          );
          sendJson(result.status, result.json);
          return;
        }
        if (pathname === '/internal/users/by-email' && method === 'GET') {
          const result = await handleGetInternalUserByEmail(
            { prisma, config, serviceTables },
            internalReq,
          );
          sendJson(result.status, result.json);
          return;
        }
        if (pathname === '/internal/users/search' && method === 'GET') {
          const result = await handleSearchInternalUsers(
            { prisma, config, serviceTables },
            internalReq,
          );
          sendJson(result.status, result.json);
          return;
        }
        // Phase 4 session routes (must precede the single-segment
        // /internal/users/:id match below — these have more segments).
        const sessionsMatch = pathname.match(
          /^\/internal\/users\/([^/]+)\/sessions$/,
        );
        if (sessionsMatch && method === 'GET') {
          const result = await handleListUserSessions(
            { prisma, config, serviceTables },
            {
              ...internalReq,
              params: { userId: decodeURIComponent(sessionsMatch[1]) },
            },
          );
          sendJson(result.status, result.json);
          return;
        }
        const sessionMatch = pathname.match(
          /^\/internal\/users\/([^/]+)\/sessions\/([^/]+)$/,
        );
        if (sessionMatch && method === 'DELETE') {
          const result = await handleRevokeUserSession(
            { prisma, config, serviceTables },
            {
              ...internalReq,
              params: {
                userId: decodeURIComponent(sessionMatch[1]),
                sessionId: decodeURIComponent(sessionMatch[2]),
              },
            },
          );
          sendJson(result.status, result.json);
          return;
        }
        const userIdMatch = pathname.match(/^\/internal\/users\/([^/]+)$/);
        if (userIdMatch) {
          const userReq = {
            ...internalReq,
            params: { userId: decodeURIComponent(userIdMatch[1]) },
          };
          if (method === 'GET') {
            const result = await handleGetInternalUserById(
              { prisma, config, serviceTables },
              userReq,
            );
            sendJson(result.status, result.json);
            return;
          }
          if (method === 'PATCH') {
            const result = await handleUpdateInternalUser(
              { prisma, config, serviceTables },
              userReq,
            );
            sendJson(result.status, result.json);
            return;
          }
          if (method === 'DELETE') {
            const result = await handleDeleteInternalUser(
              { prisma, config, serviceTables },
              userReq,
            );
            sendJson(result.status, result.json);
            return;
          }
        }
        if (method !== 'POST') {
          sendJson(404, { error: 'not_found' });
          return;
        }
        const internalReqPost = { body: jsonBody, headers, ip, requestId, peerAddress };
        if (pathname === '/internal/impersonation/issue') {
          const result = await handleImpersonationIssue(
            { auth, prisma, config, registry: deps.registry, serviceTables },
            internalReqPost,
          );
          sendJson(result.status, result.json, result.headers);
          return;
        }
        if (pathname === '/internal/users/role-sync') {
          const result = await handleRoleSync(
            { prisma, config, serviceTables },
            { body: jsonBody, headers, requestId, peerAddress },
          );
          sendJson(result.status, result.json);
          return;
        }
        // Phase 4: unified MFA reset + revoke-all-sessions (POST-only,
        // user id in the path).
        const mfaResetMatch = pathname.match(
          /^\/internal\/users\/([^/]+)\/mfa\/reset$/,
        );
        if (mfaResetMatch) {
          const result = await handleResetUserMfa(
            { prisma, config, serviceTables },
            {
              body: jsonBody,
              headers,
              requestId,
              peerAddress,
              params: { userId: decodeURIComponent(mfaResetMatch[1]) },
            },
          );
          sendJson(result.status, result.json);
          return;
        }
        const revokeAllMatch = pathname.match(
          /^\/internal\/users\/([^/]+)\/sessions\/revoke-all$/,
        );
        if (revokeAllMatch) {
          const result = await handleRevokeAllUserSessions(
            { prisma, config, serviceTables },
            {
              body: jsonBody,
              headers,
              requestId,
              peerAddress,
              params: { userId: decodeURIComponent(revokeAllMatch[1]) },
            },
          );
          sendJson(result.status, result.json);
          return;
        }
        if (pathname === '/internal/organizations/provision') {
          const result = await handleProvisionOrganization(
            { prisma, config, serviceTables },
            { body: jsonBody, headers, requestId, peerAddress },
          );
          sendJson(result.status, result.json);
          return;
        }
        sendJson(404, { error: 'not_found' });
        return;
      }

      // --- Central-redirect OAuth pages (plan §4.2) ----------------------
      // Served from the CENTRAL host — the request's own Host header IS
      // the central host (Caddy routes the whole host to this service),
      // so the callback/error URLs below are built from it, never from
      // config. Both pages take a return-to validated against the tenant
      // registry only; anything unvalidated answers 400 JSON (never a
      // redirect to an untrusted URL).
      if (method === 'GET' && pathname === '/auth/social/start') {
        const params = new URL(rawUrl, 'http://internal').searchParams;
        const provider = params.get('provider') ?? '';
        const valid = await validateReturnTo(params.get('rt'), registry ?? null, config.consoleHosts);
        if (
          !(SOCIAL_PROVIDERS as readonly string[]).includes(provider) ||
          !valid
        ) {
          sendJson(400, { error: 'invalid_request' });
          return;
        }
        const host = req.headers.host ?? '';
        const callbackURL = `https://${host}/api/better-auth/social/landing?rt=${encodeURIComponent(valid.returnTo)}`;
        const errorCallbackURL = `https://${host}/api/better-auth/social/error?rt=${encodeURIComponent(valid.returnTo)}`;
        const providerLabel =
          provider === 'github'
            ? 'GitHub'
            : provider === 'facebook'
              ? 'Facebook'
              : 'Google';
        sendHtml(
          200,
          renderSocialStartPage({
            provider,
            providerLabel,
            callbackURL,
            errorCallbackURL,
            returnTo: valid.returnTo,
          }),
          '/auth/social/start',
        );
        return;
      }
      if (method === 'GET' && pathname === '/auth/two-factor') {
        const params = new URL(rawUrl, 'http://internal').searchParams;
        const valid = await validateReturnTo(params.get('rt'), registry ?? null, config.consoleHosts);
        if (!valid) {
          sendJson(400, { error: 'invalid_request' });
          return;
        }
        sendHtml(
          200,
          renderTwoFactorPage({ returnTo: valid.returnTo }),
          '/auth/two-factor',
        );
        return;
      }
      if (method === 'GET' && pathname === '/auth/social/app-return') {
        // Mobile-app marker return-to (plan §4.2 app flow): the browser
        // only ever lands here from a Cancel link on the start or 2FA
        // page — the successful flow never navigates here (the landing
        // redirects straight to the app's custom scheme). Bounce back
        // to the app so the system-browser flow resolves instead of
        // hanging on a 404.
        res.writeHead(302, {
          Location: 'ecomate://auth/social?error=cancelled',
          'x-request-id': requestId,
          'x-correlation-id': requestId,
        });
        res.end();
        metrics.observeRequest('/auth/social/app-return', 302);
        logger.info('http.request', {
          requestId,
          method,
          route: '/auth/social/app-return',
          status: 302,
          ms: Date.now() - startedAt,
        });
        return;
      }

      if (!pathname.startsWith(BASE_PATH)) {
        sendJson(404, { error: 'not_found' });
        return;
      }

      const endpoint = pathname.slice(BASE_PATH.length) || '/';
      const route = routeLabel(pathname);

      // --- Pre-checks ----------------------------------------------------
      if (method === 'POST' && endpoint === SIGN_IN_PATH && email) {
        const lockout = await checkLockout(prisma, email, serviceTables);
        if (lockout.locked && lockout.lockedUntil) {
          const retryAfter = Math.max(
            1,
            Math.ceil((lockout.lockedUntil.getTime() - Date.now()) / 1000),
          );
          logger.audit('auth.sign_in.blocked_locked', {
            requestId,
            email,
            retryAfter,
          });
          res.writeHead(429, {
            'content-type': 'application/json',
            'retry-after': String(retryAfter),
            'x-request-id': requestId,
            'x-correlation-id': requestId,
          });
          res.end(JSON.stringify({ code: 'ACCOUNT_LOCKED', message: LOCKED_MESSAGE }));
          metrics.observeRequest(route, 429);
          logger.info('http.request', {
            requestId,
            method,
            route,
            status: 429,
            ms: Date.now() - startedAt,
          });
          return;
        }
        if (ipSignIn.isBlocked(ip)) {
          logger.audit('auth.sign_in.blocked_ip', { requestId, ip });
          sendJson(429, {
            code: 'TOO_MANY_REQUESTS',
            message: 'Too many requests. Please try again later.',
          });
          return;
        }
      }
      // D7 flip — OTP sign-in pacing: a blocked IP is blocked for OTP
      // sign-in too (same 10-failures/60 s → 15-min block bucket as
      // password sign-in). Deliberately NO account-lockout pre-check
      // here: the OTP is mailbox proof, so a password-failure lockout
      // must not block this recovery path — and OTP failures must not
      // write DB lockout rows (an attacker guessing OTPs could otherwise
      // lock the victim out of OTP login as well). Guessing is bounded
      // by the plugin instead: allowedAttempts 5 per OTP + the plugin's
      // own 3/60 s per-path rate limit (see auth-options.ts).
      if (method === 'POST' && endpoint === OTP_SIGN_IN_PATH && email) {
        if (ipSignIn.isBlocked(ip)) {
          logger.audit('auth.sign_in_otp.blocked_ip', { requestId, ip });
          sendJson(429, {
            code: 'TOO_MANY_REQUESTS',
            message: 'Too many requests. Please try again later.',
          });
          return;
        }
      }
      // SMS gateway phase — phone-OTP verify pacing: same bucket as
      // email OTP sign-in (10 failures/60 s -> 15-min block). Deliberately
      // NO account-lockout pre-check here either: OTP failures must not
      // write DB lockout rows (an attacker guessing OTPs could otherwise
      // lock the victim out of OTP login as well). Guessing is bounded
      // by the plugin: allowedAttempts 5 per OTP + the plugin's own
      // 3/60 s per-path rate limit (see auth-options.ts).
      if (
        method === 'POST' &&
        endpoint === SMS_OTP_VERIFY_PATH &&
        phoneNumber
      ) {
        if (ipSignIn.isBlocked(ip)) {
          logger.audit('auth.sign_in_sms_otp.blocked_ip', {
            requestId,
            ip,
          });
          sendJson(429, {
            code: 'TOO_MANY_REQUESTS',
            message: 'Too many requests. Please try again later.',
          });
          return;
        }
      }
      if (method === 'POST' && MFA_CHALLENGE_PATHS.has(endpoint)) {
        if (ipMfa.isBlocked(ip)) {
          logger.audit('auth.totp.blocked_ip', { requestId, ip, route });
          sendJson(429, {
            code: 'TOO_MANY_REQUESTS',
            message: 'Too many requests. Please try again later.',
          });
          return;
        }
        // Count the attempt before dispatch (platform parity: the cap is
        // on attempts, not on failures).
        ipMfa.record(ip);
      }

      // Q11 kill-switch (AUTH_SOCIAL_TOTP_STRICT, design §3): when on,
      // social sign-in for a TOTP-enabled user is rejected HERE, before
      // redirecting to the provider — but only when the request carries
      // `loginHint` with the user's email (the only point the user is
      // identifiable pre-callback; BA's sign-in/social body accepts
      // loginHint, dist/api/routes/sign-in.mjs:106). Without a loginHint
      // the user cannot be identified yet, so the request proceeds and
      // the callback hook remains the gate. Users without TOTP are
      // unaffected in either mode.
      if (
        method === 'POST' &&
        endpoint === '/sign-in/social' &&
        config.socialTotpStrict &&
        typeof jsonBody?.loginHint === 'string'
      ) {
        const hintUser = await findUserByEmailInsensitive(
          directReadDeps(prisma, serviceTables),
          jsonBody.loginHint,
        );
        if (hintUser?.twoFactorEnabled) {
          logger.audit('auth.social_totp.strict_rejected', {
            requestId,
            email: jsonBody.loginHint,
          });
          sendJson(403, {
            code: 'TWO_FACTOR_REQUIRED',
            message:
              'Two-factor authentication is required. Sign in with email and password.',
          });
          return;
        }
      }

      // Q7 edge gate (design §1.5): raw /admin/* HTTP endpoints are
      // blocked (404 + audit — do not confirm the surface exists) EXCEPT
      // POST /admin/stop-impersonating, which browsers need on the tenant
      // host. In-process auth.api.* calls are unaffected (they never pass
      // through server.ts).
      if (endpoint === '/admin' || endpoint.startsWith('/admin/')) {
        if (!(method === 'POST' && endpoint === '/admin/stop-impersonating')) {
          logger.audit('auth.admin_blocked', {
            requestId,
            route: endpoint,
            ip,
          });
          sendJson(404, { error: 'not_found' });
          return;
        }
      }

      // OTP-send user-existence gate (Bug 2, 2026-11-30): Better
      // Auth's emailOTP endpoints answer generic `{success: true}`
      // for an unknown email (anti-enumeration — the plugin deletes
      // the issued OTP and never calls our sendVerificationOTP), so
      // a mistyped email strands the user on the OTP screen with a
      // code that will never arrive. The product decision is to fail
      // fast instead: an OTP send for an email with no account
      // answers 400 `USER_NOT_FOUND` with a plain message, so the
      // app shows it and stays on the login screen (the user fixes
      // the typo there instead of waiting for a code). This
      // deliberately trades a small amount of account-enumeration
      // protection for correctness. The check MUST live here, before
      // dispatch: BA short-circuits unknown emails before our
      // sendVerificationOTP callback ever runs (email-otp routes.mjs
      // sendVerificationOTP / requestPasswordResetEmailOTP), so a
      // check inside that callback cannot produce the 400 — the
      // callback still re-checks (auth-options.ts, defense in
      // depth) in case a future BA version calls it for an unknown
      // user. In-process auth.api.* calls are unaffected (they never
      // pass through server.ts).
      if (method === 'POST' && OTP_SEND_PATHS.has(endpoint) && email) {
        const otpUser = await findUserIdByEmailInsensitive(
          directReadDeps(prisma, serviceTables),
          email,
        );
        if (!otpUser) {
          logger.audit('auth.otp.unknown_email', { requestId, email });
          sendJson(400, {
            code: 'USER_NOT_FOUND',
            message: 'No account with this email.',
          });
          return;
        }
      }

      // --- Dispatch to Better Auth ---------------------------------------
      const scheme =
        typeof req.headers['x-forwarded-proto'] === 'string'
          ? req.headers['x-forwarded-proto'].split(',')[0].trim()
          : (req.socket as { encrypted?: boolean }).encrypted
            ? 'https'
            : 'http';
      const host = req.headers.host || 'localhost';
      let response: Response;
      try {
        const init: RequestInit = { method, headers };
        if (hasBody && rawBody.length > 0) {
          init.body = new Uint8Array(rawBody);
        }
        const request = new Request(`${scheme}://${host}${rawUrl}`, init);
        response = await auth.handler(request);
      } catch (err) {
        // Unknown Host (fail-closed, no auth performed) AND any other
        // handler throw: answer 500, stay alive. Never leak internals.
        const message = err instanceof Error ? err.message : String(err);
        if (/allowed hosts/i.test(message)) {
          metrics.observeUnknownHost();
          logger.warn('auth.unknown_host', { requestId, host, route });
        } else {
          logger.error('auth.handler_error', { requestId, route, error: message });
        }
        sendJson(500, { error: 'auth_handler_error' });
        return;
      }

      // --- Response shaping + accounting ---------------------------------
      let bodyBuffer = Buffer.from(await response.arrayBuffer());
      const status = response.status;

      // JSON-API error hardening (roadmap 2026-12-05, social sign-in):
      // a request that sent an application/json body must NEVER receive
      // an empty or non-JSON error body back. BA's own 4xx/5xx answers
      // are JSON, but an unmapped provider throw or a degraded BA path
      // could produce an empty/text error — and the central social
      // start / 2FA pages parse the body, so raw HTML/empty errors
      // surfaced as SyntaxError text to users. Rewrite such bodies to
      // the same crash-guard JSON, keeping the status. Redirects (3xx)
      // and success bodies pass through untouched.
      let hardenedJsonError = false;
      const requestIsJsonApi =
        hasBody &&
        String(req.headers['content-type'] ?? '').includes('application/json');
      if (requestIsJsonApi && status >= 400) {
        let isJsonBody = false;
        try {
          isJsonBody =
            response.headers
              .get('content-type')
              ?.includes('application/json') === true &&
            JSON.parse(bodyBuffer.toString('utf8')) !== null &&
            typeof JSON.parse(bodyBuffer.toString('utf8')) === 'object';
        } catch {
          isJsonBody = false;
        }
        if (!isJsonBody) {
          logger.error('auth.handler_non_json_error', {
            requestId,
            route,
            status,
            contentType: response.headers.get('content-type') ?? '',
          });
          bodyBuffer = Buffer.from(
            JSON.stringify({ error: 'auth_handler_error' }),
            'utf8',
          );
          hardenedJsonError = true;
        }
      }

      // list-sessions returns raw session tokens — strip them before any
      // browser client can see them. The backend contract (README):
      // session revoke-by-id must be resolved server-side via auth.api;
      // tokens are never exposed to clients.
      if (endpoint === '/list-sessions' && status === 200) {
        try {
          const parsed: unknown = JSON.parse(bodyBuffer.toString('utf8'));
          if (Array.isArray(parsed)) {
            let stripped = 0;
            for (const entry of parsed) {
              if (entry && typeof entry === 'object' && 'token' in entry) {
                delete (entry as Record<string, unknown>).token;
                stripped += 1;
              }
            }
            if (stripped > 0) {
              metrics.observeListSessionsStripped(stripped);
              bodyBuffer = Buffer.from(JSON.stringify(parsed), 'utf8');
            }
          }
        } catch {
          // Non-JSON body: pass through untouched.
        }
      }

      // Sign-in lockout accounting (tenant parity).
      if (method === 'POST' && endpoint === SIGN_IN_PATH && email) {
        if (status === 200) {
          await clearLockout(prisma, email, serviceTables);
          ipSignIn.reset(ip);
        } else if (status === 401) {
          const after = await recordFailedSignIn(prisma, email, config, serviceTables);
          ipSignIn.record(ip);
          if (after.locked) {
            logger.audit('auth.sign_in.locked_out', {
              requestId,
              email,
              failedAttempts: after.failedAttempts,
            });
          }
        }
      }

      // D7 flip — OTP sign-in IP accounting: a successful OTP sign-in
      // clears the IP's failure history (same as password sign-in); a
      // failed OTP verification (400 INVALID_OTP / 403 TOO_MANY_ATTEMPTS)
      // counts toward the per-IP block, but NEVER toward the DB account
      // lockout (see the pre-check note above).
      if (method === 'POST' && endpoint === OTP_SIGN_IN_PATH && email) {
        if (status === 200) {
          ipSignIn.reset(ip);
        } else if (status === 400 || status === 403) {
          ipSignIn.record(ip);
        }
      }

      // SMS gateway phase — phone-OTP verify IP accounting: same shape
      // as email OTP sign-in above (200 clears, 400/403 counts, NEVER
      // the DB account lockout — see the pre-check note above).
      if (
        method === 'POST' &&
        endpoint === SMS_OTP_VERIFY_PATH &&
        phoneNumber
      ) {
        if (status === 200) {
          ipSignIn.reset(ip);
        } else if (status === 400 || status === 403) {
          ipSignIn.record(ip);
        }
      }

      // Audit log (auth security events from day one).
      const rule = method === 'POST' ? AUDIT_RULES[endpoint] : undefined;
      if (rule) {
        const fields: Record<string, unknown> = {
          requestId,
          route,
          status,
        };
        if (email) fields.email = email;
        // Phone-OTP audit: masked number only, never the full number.
        if (phoneNumber) fields.phoneNumber = maskPhone(phoneNumber);
        if (
          endpoint === '/sign-in/email' ||
          endpoint === '/sign-in/email-otp' ||
          endpoint === '/phone-number/verify'
        ) {
          fields.outcome = status === 200 ? 'success' : 'failure';
        }
        // MFA verify audit must carry the REASON (2026-12-09: Boss's
        // console login showed 'Invalid code' while the audit event
        // name 'auth.totp.verified' implied success — the event fires
        // for every attempt, and without the BA error code nobody
        // could tell INVALID_CODE from INVALID_TWO_FACTOR_COOKIE).
        // errorCode is BA's machine code from the JSON error body
        // (never the submitted code, never a secret). Cookie SHAPE
        // (names only) distinguishes the stale-session shadowing case
        // (session cookie present → BA verifies THAT user's row) from
        // the challenge-cookie path.
        if (MFA_CHALLENGE_PATHS.has(endpoint)) {
          fields.outcome = status === 200 ? 'success' : 'failure';
          if (status >= 400) {
            try {
              const parsed: unknown = JSON.parse(
                bodyBuffer.toString('utf8'),
              );
              const code =
                parsed &&
                typeof parsed === 'object' &&
                'code' in parsed &&
                typeof parsed.code === 'string'
                  ? parsed.code
                  : undefined;
              if (code) fields.errorCode = code;
            } catch {
              // Non-JSON error body: outcome + status still recorded.
            }
          }
          const cookieNames = String(req.headers.cookie ?? '')
            .split(';')
            .map((part) => part.split('=')[0].trim())
            .filter(Boolean);
          fields.hasSessionCookie = cookieNames.some((name) =>
            name.endsWith('session_token'),
          );
          fields.hasTwoFactorCookie = cookieNames.some((name) =>
            name.endsWith('two_factor'),
          );
        }
        if (endpoint === '/admin/stop-impersonating' && status === 200) {
          // The restored admin is the actor: parse user.id from the 200 body.
          try {
            const parsed: unknown = JSON.parse(bodyBuffer.toString('utf8'));
            const actorId =
              parsed &&
              typeof parsed === 'object' &&
              'user' in parsed &&
              parsed.user &&
              typeof parsed.user === 'object' &&
              'id' in parsed.user
                ? parsed.user.id
                : undefined;
            if (typeof actorId === 'string') fields.actorId = actorId;
          } catch {
            // Non-JSON body: no actorId, audit still records the stop.
          }
        }
        logger.audit(rule.event, fields);
      }

      // Copy the response back to Node.
      const outHeaders: Record<string, string | string[]> = {
        'x-request-id': requestId,
        'x-correlation-id': requestId,
      };
      response.headers.forEach((value, name) => {
        if (name.toLowerCase() === 'set-cookie') return; // handled below
        if (hardenedJsonError && name.toLowerCase() === 'content-type') {
          return; // replaced below — the original type described the raw body
        }
        outHeaders[name] = value;
      });
      if (hardenedJsonError) {
        outHeaders['content-type'] = 'application/json';
      }
      const setCookie = response.headers.getSetCookie();
      if (setCookie.length > 0) outHeaders['set-cookie'] = setCookie;
      outHeaders['content-length'] = String(bodyBuffer.length);
      res.writeHead(status, outHeaders);
      res.end(bodyBuffer);

      metrics.observeRequest(route, status);
      logger.info('http.request', {
        requestId,
        method,
        route,
        status,
        ms: Date.now() - startedAt,
      });
    })().catch((err: unknown) => {
      // Last-resort guard: the server must never die on a request.
      logger.error('http.unhandled', {
        error: err instanceof Error ? err.message : String(err),
      });
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'internal_error' }));
      } else {
        res.end();
      }
    });
  });

  // Round 8 runtime bounds, aligned with the Fastify services:
  // keepAliveTimeout 72s (Node's 5s default is below Caddy's upstream
  // idle timeout, so pooled connections were reused after close);
  // headersTimeout 60s is Node's default slow-loris bound, made
  // explicit. requestTimeout stays at Node's 300s default.
  server.keepAliveTimeout = 72_000;
  server.headersTimeout = 60_000;

  server.on('close', () => {
    registry?.stopAutoRefresh();
  });

  return server;
}

/** Normalize a pathname to a bounded route label for logs/metrics. */
export function routeLabel(pathname: string): string {
  if (pathname === '/health') return '/health';
  if (pathname === '/metrics') return '/metrics';
  if (!pathname.startsWith(BASE_PATH)) return '/other';
  const endpoint = pathname.slice(BASE_PATH.length) || '/';
  // Keep only the first two segments (e.g. /organization/set-active);
  // deeper segments (ids, callbacks) collapse to keep cardinality bounded.
  const parts = endpoint.split('/').filter(Boolean);
  if (parts.length <= 2) return endpoint;
  return '/' + parts.slice(0, 2).join('/');
}
