// Central-redirect OAuth — social session handoff (plan §4.2).
//
// The central auth host (auth.em.commercians.com /
// auth.staging.em.commercians.com) is where providers redirect after
// sign-in. The session BA creates there lives on the CENTRAL host, so
// it cannot be used on a tenant host — this plugin bridges it:
//
//   GET /api/better-auth/social/landing?rt=<return-to>   (central host)
//     → validates the return-to tenant URL, mints a one-time
//       SocialHandoff code bound to (user, org, return-to), redirects
//       to the tenant host's consume endpoint.
//   GET /api/better-auth/social/consume?code=...          (tenant host)
//     → claims the code ONCE, mints a FRESH tenant session, redirects
//       to the original return-to URL.
//
// Mobile app (packing app, plan §4.2 app flow): the app has no tenant
// host, so its return-to is the marker URL
// `https://<central-host>/auth/social/app-return`. The landing mints an
// app code (returnTo `'app'`, sentinel org `'platform'`) and redirects
// to the app's custom scheme `ecomate://auth/social?code=...`; the app
// exchanges the code for a session token via
// `POST /api/better-auth/social/app-exchange` (JSON, no cookie).
// Errors and Cancel links bounce to the same scheme with
// `?error=...` so the system-browser flow always resolves back to
// the app instead of hanging.
//
// Security (§7): the return-to URL is validated against the tenant
// registry (allowlist only — a raw URL is never echoed); the code is
// single-use (atomic claim), 5-minute TTL, stored hashed; the consuming
// host must be a host of the code's org; a non-member's session carries
// no activeOrganizationId and authorizes nothing on staff routes —
// route authorisation stays with the tenant backend's guards, exactly
// as today (customers are plain users with no org membership).
//
// This is NOT the impersonation bridge (impersonation-handoff.ts):
// that flow is operator-initiated and requires owner membership;
// this flow is user-initiated after a provider sign-in and must keep
// customer social sign-up working.
import { randomBytes, createHash } from 'node:crypto';
import { createAuthEndpoint } from '@better-auth/core/api';
import { APIError } from '@better-auth/core/error';
import { getAuthoritativeSessionFromCtx } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import type { PrismaClient } from './generated/prisma/index.js';
import type { AuthServiceConfig } from './config.js';
import { forwardedClientIp, trustedProxyRanges } from './client-ip.js';
import type { TenantRegistry } from './tenant-registry.js';
import {
  claimSocialHandoff,
  createSocialHandoff,
  resolveServiceTableDeps,
  sweepSocialHandoffs,
  type ServiceTableDeps,
} from './database/service-tables.js';
import {
  directReadDeps,
  findMemberId,
  findOrganizationSlugById,
  findUserById,
} from './database/direct-reads.js';

// Social providers configured in auth-options.ts. A provider NOT in
// this list can never be started from a tenant login (the branding
// endpoint only advertises configured providers), so the start page
// rejects anything else.
export const SOCIAL_PROVIDERS = ['google', 'github', 'facebook'] as const;
export type SocialProvider = (typeof SOCIAL_PROVIDERS)[number];

// Mobile-app return-to (plan §4.2 app flow). The packing app has no
// tenant host of its own, so its return-to is a MARKER URL on the
// CENTRAL host — the exact path /auth/social/app-return. The landing
// treats this rt as "hand the session back to the app": it mints a
// one-time app code and redirects straight to the app's custom scheme
// (ecomate://auth/social?code=...), and the app exchanges the code
// for a session token (POST /social/app-exchange). The token itself
// never travels in a URL. Any other central-host path still fails
// closed, and the marker carries no session data.
export const APP_RETURN_PATH = '/auth/social/app-return';
export const APP_CALLBACK_SCHEME = 'ecomate';
export const APP_HANDOFF_RETURN_TO = 'app';

/** The URL the app's system-browser flow ends on: the one-time app
 * code travels here, never the session token. */
export function appCallbackUrl(code: string): string {
  return `${APP_CALLBACK_SCHEME}://auth/social?code=${code}`;
}

export function appCallbackErrorUrl(error: string): string {
  return `${APP_CALLBACK_SCHEME}://auth/social?error=${error}`;
}

const CENTRAL_HOSTS: readonly string[] = [
  'auth.em.commercians.com',
  'auth.staging.em.commercians.com',
];

// Tenant login surfaces a return-to URL may point at (plan §4.2 step
// 2): admin dashboard, POS, storefront account, storefront home, and
// the console login page (the console return-to lands on /login so a
// failed social flow shows its banner there). Anything else (e.g.
// /settings, /api/*, a random path) is rejected — the handoff only
// ever lands a user on a login surface.
const RETURN_TO_PATHS: readonly string[] = [
  '/',
  '/admin',
  '/pos',
  '/account',
  '/login',
];

// Handoff rows minted for a CONSOLE return-to carry this sentinel
// instead of a tenant UUID: the console has no organization, and the
// SocialHandoff.organizationId column is a plain string (not a FK),
// so no migration is needed. Consume mints a plain operator session
// for these rows (no activeOrganizationId, no membership check).
export const CONSOLE_SOCIAL_ORG_ID = 'platform';

const CODE_BYTES = 32;
const CODE_RE = /^[0-9a-f]{64}$/;

export function generateSocialHandoffCode(): string {
  return randomBytes(CODE_BYTES).toString('hex');
}

export function hashSocialHandoffCode(code: string): string {
  return createHash('sha256').update(code).digest('hex');
}

/**
 * Validate a return-to URL against the tenant registry (§7 S1, §0.1).
 * Returns the normalized return-to (full URL), its host, and the org id
 * the host belongs to — or null when anything fails. Fail CLOSED:
 * unknown host, non-HTTPS, non-login path, registry unavailable, or a
 * return-to pointing at the central host itself all return null. The
 * tenant identity is carried in the flow (registry lookup at mint
 * time), never in pre-registered per-tenant provider data — a tenant
 * created today works with zero config on either side.
 *
 * Console return-tos are the one exception to the registry lookup:
 * the SaaS console host (config.consoleHosts) is not a tenant host,
 * so the registry can never resolve it — but a social sign-in that
 * started on the console must land back on the console. Console hosts
 * are an explicit allowlist and need no registry at all; their rows
 * carry CONSOLE_SOCIAL_ORG_ID instead of a tenant UUID.
 */
export async function validateReturnTo(
  raw: string | null | undefined,
  registry: TenantRegistry | null,
  consoleHosts: readonly string[] = [],
): Promise<{
  returnTo: string;
  host: string;
  organizationId: string;
  /** True only for the mobile app's marker return-to (central host,
   * exact app-return path) — the landing hands the session back to
   * the app instead of a tenant consume. */
  appReturn: boolean;
} | null> {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (url.searchParams.has('code') || url.searchParams.has('token')) return null;
  const host = url.hostname.toLowerCase();
  if (!host) return null;
  // The central host is not a tenant — a return-to there would loop,
  // with ONE exception: the mobile app's marker return-to (exact
  // path, central host only). Any other central-host path still
  // fails closed.
  if (CENTRAL_HOSTS.includes(host)) {
    if (url.pathname === APP_RETURN_PATH) {
      return {
        returnTo: url.toString(),
        host,
        organizationId: CONSOLE_SOCIAL_ORG_ID,
        appReturn: true,
      };
    }
    return null;
  }
  const path = url.pathname;
  if (!RETURN_TO_PATHS.some((p) => (p === '/' ? path === '/' : path === p || path.startsWith(`${p}/`)))) return null;
  // Console return-to: allowlisted host, no registry, sentinel org.
  if (consoleHosts.some((h) => h.toLowerCase() === host)) {
    return { returnTo: url.toString(), host, organizationId: CONSOLE_SOCIAL_ORG_ID, appReturn: false };
  }
  if (!registry) return null;
  const organizationId = await registry.getTenantIdForHost(host);
  if (!organizationId) return null;
  return { returnTo: url.toString(), host, organizationId, appReturn: false };
}

/** Consume-side host check (§7 S4): is this host a host of this org?
 * Mirrors the impersonation consume's check (impersonation-handoff.ts
 * step 6) except the last branch: where impersonation warning-accepts
 * a non-subdomain host with no registry (dev parity), social consume
 * FAILS CLOSED — a custom-domain consume without registry verification
 * is exactly the hole this check exists for. */
export async function isHostOfOrganization(
  host: string,
  organizationId: string,
  prisma: PrismaClient,
  registry: TenantRegistry | null,
  tenantPrimaryDomain: string,
  consoleHosts: readonly string[] = [],
  serviceTables?: ServiceTableDeps,
): Promise<boolean> {
  const normalized = host.toLowerCase();
  // Console handoff (sentinel org): the console host is not a tenant
  // host — it is valid iff it is an allowlisted console host.
  if (organizationId === CONSOLE_SOCIAL_ORG_ID) {
    return consoleHosts.some((h) => h.toLowerCase() === normalized);
  }
  // Proof A — tenant subdomain: <slug>.<base> where the org slug matches
  // the DB row (works with no registry available). The base is the LIVE
  // registry primaryDomain when the registry has one, else the env
  // value — the same order the impersonation issue/consume sides use, so
  // a staging (`staging.faah.net`) host is proven by the strict rule.
  const registryBase = registry ? await registry.getPrimaryBaseDomain() : null;
  const primaryBase = (registryBase ?? tenantPrimaryDomain).trim().toLowerCase();
  const suffix = primaryBase ? `.${primaryBase}` : '';
  if (suffix && normalized.endsWith(suffix)) {
    const slug = normalized.slice(0, -suffix.length);
    const org = await findOrganizationSlugById(
      directReadDeps(prisma, serviceTables),
      organizationId,
    );
    return !!org && org.slug === slug;
  }
  // Proof B — registry host list (custom domains).
  if (!registry) return false;
  const hosts = await registry.getTenantHosts(organizationId);
  return hosts?.has(normalized) ?? false;
}

/**
 * Mint a handoff row for an already-authenticated central user.
 * Returns the raw code (shown to nobody except inside the consume
 * redirect URL); only the hash is stored.
 */
export async function mintSocialHandoff(
  prisma: PrismaClient,
  ttlSeconds: number,
  userId: string,
  organizationId: string,
  returnTo: string,
  serviceTables?: ServiceTableDeps,
): Promise<string> {
  const code = generateSocialHandoffCode();
  // Closure auth.social-handoff (packet 33 D, flag OFF = exact Prisma).
  await createSocialHandoff(resolveServiceTableDeps(prisma, serviceTables), {
    codeHash: hashSocialHandoffCode(code),
    userId,
    organizationId,
    returnTo,
    expiresAt: new Date(Date.now() + ttlSeconds * 1000),
  });
  return code;
}

/** Purge handoff rows older than 30 days (audit retention). */
export async function socialHandoffSweeper(
  prisma: PrismaClient,
  serviceTables?: ServiceTableDeps,
): Promise<number> {
  const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  return sweepSocialHandoffs(
    resolveServiceTableDeps(prisma, serviceTables),
    cutoff,
  );
}

export interface SocialHandoffPluginDeps {
  prisma: PrismaClient;
  config: AuthServiceConfig;
  registry: TenantRegistry | null;
  /** Boot-snapshot service-table deps (packet 33 D); absent = Prisma. */
  serviceTables?: ServiceTableDeps;
}

const FAIL_PATH = '/admin/sign-in?error=social_failed';

export function createSocialHandoffPlugin(deps: SocialHandoffPluginDeps) {
  const { prisma, config, registry } = deps;
  const serviceTables = resolveServiceTableDeps(prisma, deps.serviceTables);

  /**
   * Central-host landing: the provider callback lands here via
   * callbackURL. Requires a central session (created by BA's callback
   * on this host); mints the handoff code and redirects to the tenant
   * consume endpoint. No session → back to the tenant login with an
   * error flag (the user never authenticated).
   */
  const landing = createAuthEndpoint(
    '/social/landing',
    { method: 'GET', requireHeaders: true },
    async (ctx) => {
      const rt = ctx.query?.['rt'] as string | undefined;
      const valid = await validateReturnTo(rt, registry, config.consoleHosts);
      if (!valid) {
        throw new APIError('BAD_REQUEST', { message: 'invalid return-to URL' });
      }
      // Two copies of @better-auth/core exist in the tree (root 1.7.29 vs
      // the 1.7.28 better-auth pins exactly), so EndpointContext from one
      // copy is never assignable to GenericEndpointContext from the other.
      // Type-only cast — no runtime change.
      const session = await getAuthoritativeSessionFromCtx(ctx as never);
      if (!session?.user) {
        const fail = new URL(valid.returnTo);
        fail.searchParams.set('error', 'social_failed');
        throw ctx.redirect(fail.toString());
      }
      const code = await mintSocialHandoff(
        prisma,
        config.socialHandoffTtlSeconds,
        session.user.id,
        valid.organizationId,
        valid.appReturn ? APP_HANDOFF_RETURN_TO : valid.returnTo,
        serviceTables,
      );
      // Mobile-app return-to: the app has no tenant host to consume
      // on, so hand the one-time code straight back to the app's
      // custom scheme. The app exchanges the code for a session token
      // (POST /social/app-exchange) — the token itself never travels
      // in a URL, and the code is single-use with the same 5-minute
      // TTL as the web handoff.
      if (valid.appReturn) {
        throw ctx.redirect(appCallbackUrl(code));
      }
      // The consume URL carries the validated return-to back with it
      // (`rt`): consume failures redirect to THAT surface
      // (storefront /account, POS /pos) instead of the hardcoded admin
      // sign-in below — a customer whose code fails must land back on
      // the storefront login, not on the admin login.
      throw ctx.redirect(
        `https://${valid.host}/api/better-auth/social/consume?code=${code}&rt=${encodeURIComponent(valid.returnTo)}`,
      );
    },
  );

  /**
   * Central-host error landing: BA's redirectOnError lands here with
   * ?rt=...&error=<code>. TWO_FACTOR_REQUIRED (the session.create
   * .before TOTP gate, §7 S8) goes to the central 2FA page, which
   * resumes the flow after the code; any other error goes back to the
   * tenant login with the provider's error code (sanitized).
   */
  const errorLanding = createAuthEndpoint(
    '/social/error',
    { method: 'GET', requireHeaders: true },
    async (ctx) => {
      const rt = ctx.query?.['rt'] as string | undefined;
      const valid = await validateReturnTo(rt, registry, config.consoleHosts);
      if (!valid) {
        throw new APIError('BAD_REQUEST', { message: 'invalid return-to URL' });
      }
      const rawError = ctx.query?.['error'] as string | undefined;
      if (rawError === 'TWO_FACTOR_REQUIRED') {
        throw ctx.redirect(
          `/auth/two-factor?rt=${encodeURIComponent(valid.returnTo)}`,
        );
      }
      const safe = rawError && /^[a-z0-9_-]{1,64}$/i.test(rawError)
        ? rawError
        : 'social_failed';
      // Mobile-app return-to: the browser must leave for the app's
      // custom scheme (with only the sanitized error code) instead of
      // a web login page — otherwise the system-browser flow hangs
      // with no callback for the app to receive.
      if (valid.appReturn) {
        throw ctx.redirect(appCallbackErrorUrl(safe));
      }
      const fail = new URL(valid.returnTo);
      fail.searchParams.set('error', safe);
      throw ctx.redirect(fail.toString());
    },
  );

  /**
   * Tenant-host consume: claims the one-time code and mints a FRESH
   * tenant session (7-day, same as a password login). Mirrors the
   * impersonation consume's claim-then-read pattern; see
   * impersonation-handoff.ts.
   *
   * Failure landing: the caller carries its validated return-to in
   * `rt` (appended by the landing above) — failures redirect to THAT
   * surface with `?error=social_failed`, so a storefront customer
   * lands back on /account and a POS cashier back on /pos. `rt` is
   * re-validated with the same allowlist as landing/error (a forged
   * rt falls through to FAIL_PATH), and a missing rt — the old shape
   * — keeps the admin sign-in as the fallback.
   */
  const consume = createAuthEndpoint(
    '/social/consume',
    { method: 'GET', requireHeaders: true },
    async (ctx) => {
      const rtRaw = ctx.query?.['rt'] as string | undefined;
      const rtValid = await validateReturnTo(rtRaw, registry, config.consoleHosts);
      const failTarget = rtValid
        ? (() => {
            const u = new URL(rtValid.returnTo);
            u.searchParams.set('error', 'social_failed');
            return u.toString();
          })()
        : FAIL_PATH;
      const code = ctx.query?.['code'] as string | undefined;
      if (!code || !CODE_RE.test(code)) {
        throw ctx.redirect(failTarget);
      }
      const codeHash = hashSocialHandoffCode(code);
      const now = new Date();
      // Atomic claim: only one request can mark the code used.
      // Atomic claim via closure auth.social-handoff: OFF keeps the
      // exact updateMany+findUnique below-fold; ON folds to one
      // UPDATE..RETURNING (same observable result).
      const claimed = await claimSocialHandoff(serviceTables, {
        codeHash,
        now,
        // Audit IP: rightmost-trusted walk, never the raw
        // client-forgeable X-Forwarded-For chain.
        consumedIp: forwardedClientIp(
          ctx.headers?.get('x-forwarded-for'),
          trustedProxyRanges(
            { AUTH_TRUSTED_PROXIES: config.trustedProxies.join(',') },
            'AUTH_TRUSTED_PROXIES',
          ),
        ),
        consumedUserAgent: ctx.headers?.get('user-agent') ?? null,
      });
      if (claimed.count !== 1) {
        // Expired, already used, or unknown — replay protection (§7 S3).
        throw ctx.redirect(failTarget);
      }
      const row = claimed.row;
      if (!row) {
        throw ctx.redirect(failTarget);
      }
      const host = (ctx.headers?.get('host') ?? '').split(':')[0].toLowerCase();
      if (!host || !(await isHostOfOrganization(host, row.organizationId, prisma, registry, config.tenantPrimaryDomain, config.consoleHosts, serviceTables))) {
        // Cross-tenant isolation (§7 S4): a code for tenant A never
        // yields a session on tenant B. The code is already consumed
        // (marked used) — it cannot be retried on the right host
        // either, which is the fail-closed choice.
        throw ctx.redirect(failTarget);
      }
      const user = await findUserById(directReadDeps(prisma, serviceTables), row.userId);
      if (!user || user.banned) {
        throw ctx.redirect(failTarget);
      }
      // activeOrganizationId only for actual members (§7 S4): a
      // non-member's session carries no active org — it authorizes
      // nothing on staff routes (the backend guard re-checks
      // membership live per request), while customer social sign-up
      // keeps working through the CustomerProfile path.
      const member = await findMemberId(directReadDeps(prisma, serviceTables), {
        userId: row.userId,
        organizationId: row.organizationId,
      });
      const overrides = member ? { activeOrganizationId: row.organizationId } : {};
      const session = await ctx.context.internalAdapter.createSession(
        row.userId,
        false,
        overrides as never,
        true,
      );
      await setSessionCookie(
        ctx as never,
        { session, user } as never,
        false,
      );
      throw ctx.redirect(row.returnTo);
    },
  );

  /**
   * Mobile-app exchange: `POST /social/app-exchange { code }` →
   * `200 { token, cookieName, user }`. The packing app cannot receive a
   * cookie from the system browser, so it claims its one-time app code
   * here and stores the returned value itself — the app sends it back
   * as a `Cookie` header under `cookieName`, exactly like a password
   * sign-in.
   *
   * The returned `token` is the SIGNED session-cookie value
   * (`token.signature`, HMAC-SHA-256 with the auth secret), NOT the raw
   * session token: BA 1.7 reads the session cookie through
   * `getSignedCookie`, which rejects an unsigned value outright — a raw
   * token sent back as a cookie makes `/get-session` answer "no
   * session". The same signed value is also set as a `Set-Cookie`
   * header on this response (the app's session capture reads that
   * first); the body copy covers API clients that don't read it.
   *
   * Only codes minted for the app flow are accepted
   * (`returnTo = 'app'`, sentinel org `'platform'`): a web handoff
   * code presented here is rejected — and, like consume's wrong-host
   * case, it is already burned by the claim, which is the fail-closed
   * choice. The session is plain (no activeOrganizationId): the app
   * lists the user's orgs and sets the active one itself, exactly as
   * after a password/OTP sign-in.
   */
  const appExchange = createAuthEndpoint(
    '/social/app-exchange',
    { method: 'POST', requireHeaders: true },
    async (ctx) => {
      const body = ctx.body as { code?: unknown } | undefined;
      const code = typeof body?.code === 'string' ? body.code : '';
      if (!code || !CODE_RE.test(code)) {
        throw new APIError('BAD_REQUEST', { message: 'invalid or expired code' });
      }
      const codeHash = hashSocialHandoffCode(code);
      const now = new Date();
      // Atomic claim: only one request can mark the code used.
      // Atomic claim via closure auth.social-handoff: OFF keeps the
      // exact updateMany+findUnique below-fold; ON folds to one
      // UPDATE..RETURNING (same observable result).
      const claimed = await claimSocialHandoff(serviceTables, {
        codeHash,
        now,
        // Audit IP: rightmost-trusted walk, never the raw
        // client-forgeable X-Forwarded-For chain.
        consumedIp: forwardedClientIp(
          ctx.headers?.get('x-forwarded-for'),
          trustedProxyRanges(
            { AUTH_TRUSTED_PROXIES: config.trustedProxies.join(',') },
            'AUTH_TRUSTED_PROXIES',
          ),
        ),
        consumedUserAgent: ctx.headers?.get('user-agent') ?? null,
      });
      if (claimed.count !== 1) {
        // Expired, already used, or unknown — replay protection (§7 S3).
        throw new APIError('BAD_REQUEST', { message: 'invalid or expired code' });
      }
      const row = claimed.row;
      if (
        !row ||
        row.returnTo !== APP_HANDOFF_RETURN_TO ||
        row.organizationId !== CONSOLE_SOCIAL_ORG_ID
      ) {
        // Not an app code (e.g. a web handoff code): already burned by
        // the claim above, fail closed.
        throw new APIError('BAD_REQUEST', { message: 'invalid or expired code' });
      }
      const user = await findUserById(directReadDeps(prisma, serviceTables), row.userId);
      if (!user || user.banned) {
        throw new APIError('BAD_REQUEST', { message: 'invalid or expired code' });
      }
      const session = await ctx.context.internalAdapter.createSession(
        row.userId,
        false,
        {} as never,
        true,
      );
      const token = (session as { token?: unknown }).token;
      if (typeof token !== 'string' || token.length === 0) {
        throw new APIError('INTERNAL_SERVER_ERROR', { message: 'session creation failed' });
      }
      // Sign the token the way BA signs its session cookie
      // (`token.signature`); the raw token is rejected by getSignedCookie
      // on /get-session. setSignedCookie also drops the same value into
      // a Set-Cookie header for clients that read it.
      const cookieName = ctx.context.authCookies.sessionToken.name;
      const serialized = await ctx.setSignedCookie(
        cookieName,
        token,
        ctx.context.secret,
        ctx.context.authCookies.sessionToken.attributes,
      );
      const signedValue = serialized
        .split(';')[0]
        .slice(cookieName.length + 1);
      if (!signedValue || !signedValue.includes('.')) {
        throw new APIError('INTERNAL_SERVER_ERROR', { message: 'session creation failed' });
      }
      return ctx.json({
        token: signedValue,
        cookieName,
        user: { id: user.id, email: user.email, name: user.name ?? null },
      });
    },
  );

  return {
    id: 'social',
    // Endpoint KEYS must be globally unique across plugins: BA merges
    // all plugin endpoints into one name-keyed map (`getEndpoints` —
    // `{...acc, ...plugin.endpoints}`), so a second plugin with a
    // `consume` key silently OVERWRITES the first. The impersonation
    // plugin already owns `consume` — these keys are prefixed, while
    // the PATHS stay /social/landing, /social/error, /social/consume
    // (the path comes from createAuthEndpoint, not the key).
    endpoints: {
      socialLanding: landing,
      socialError: errorLanding,
      socialConsume: consume,
      socialAppExchange: appExchange,
    },
  };
}
