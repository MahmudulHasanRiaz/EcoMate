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
import type { TenantRegistry } from './tenant-registry.js';

// Social providers configured in auth-options.ts. A provider NOT in
// this list can never be started from a tenant login (the branding
// endpoint only advertises configured providers), so the start page
// rejects anything else.
export const SOCIAL_PROVIDERS = ['google', 'github', 'facebook'] as const;
export type SocialProvider = (typeof SOCIAL_PROVIDERS)[number];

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
): Promise<{ returnTo: string; host: string; organizationId: string } | null> {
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
  // The central host is not a tenant — a return-to there would loop.
  if (host === 'auth.em.commercians.com' || host === 'auth.staging.em.commercians.com') return null;
  const path = url.pathname;
  if (!RETURN_TO_PATHS.some((p) => (p === '/' ? path === '/' : path === p || path.startsWith(`${p}/`)))) return null;
  // Console return-to: allowlisted host, no registry, sentinel org.
  if (consoleHosts.some((h) => h.toLowerCase() === host)) {
    return { returnTo: url.toString(), host, organizationId: CONSOLE_SOCIAL_ORG_ID };
  }
  if (!registry) return null;
  const organizationId = await registry.getTenantIdForHost(host);
  if (!organizationId) return null;
  return { returnTo: url.toString(), host, organizationId };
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
): Promise<boolean> {
  const normalized = host.toLowerCase();
  // Console handoff (sentinel org): the console host is not a tenant
  // host — it is valid iff it is an allowlisted console host.
  if (organizationId === CONSOLE_SOCIAL_ORG_ID) {
    return consoleHosts.some((h) => h.toLowerCase() === normalized);
  }
  // Proof A — tenant subdomain: <slug>.<tenantPrimaryDomain> where the
  // org slug matches the DB row (works with no registry available).
  const suffix = `.${tenantPrimaryDomain.toLowerCase()}`;
  if (normalized.endsWith(suffix)) {
    const slug = normalized.slice(0, -suffix.length);
    const org = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: { slug: true },
    });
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
): Promise<string> {
  const code = generateSocialHandoffCode();
  await prisma.socialHandoff.create({
    data: {
      codeHash: hashSocialHandoffCode(code),
      userId,
      organizationId,
      returnTo,
      expiresAt: new Date(Date.now() + ttlSeconds * 1000),
    },
  });
  return code;
}

/** Purge handoff rows older than 30 days (audit retention). */
export async function socialHandoffSweeper(prisma: PrismaClient): Promise<number> {
  const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const deleted = await prisma.socialHandoff.deleteMany({
    where: { createdAt: { lt: cutoff } },
  });
  return deleted.count;
}

export interface SocialHandoffPluginDeps {
  prisma: PrismaClient;
  config: AuthServiceConfig;
  registry: TenantRegistry | null;
}

const FAIL_PATH = '/admin/sign-in?error=social_failed';

export function createSocialHandoffPlugin(deps: SocialHandoffPluginDeps) {
  const { prisma, config, registry } = deps;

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
        valid.returnTo,
      );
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
      const fail = new URL(valid.returnTo);
      const safe = rawError && /^[a-z0-9_-]{1,64}$/i.test(rawError)
        ? rawError
        : 'social_failed';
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
      const claimed = await prisma.socialHandoff.updateMany({
        where: { codeHash, usedAt: null, expiresAt: { gt: now } },
        data: {
          usedAt: now,
          consumedIp: ctx.headers?.get('x-forwarded-for') ?? null,
          consumedUserAgent: ctx.headers?.get('user-agent') ?? null,
        },
      });
      if (claimed.count !== 1) {
        // Expired, already used, or unknown — replay protection (§7 S3).
        throw ctx.redirect(failTarget);
      }
      const row = await prisma.socialHandoff.findUnique({
        where: { codeHash },
      });
      if (!row) {
        throw ctx.redirect(failTarget);
      }
      const host = (ctx.headers?.get('host') ?? '').split(':')[0].toLowerCase();
      if (!host || !(await isHostOfOrganization(host, row.organizationId, prisma, registry, config.tenantPrimaryDomain, config.consoleHosts))) {
        // Cross-tenant isolation (§7 S4): a code for tenant A never
        // yields a session on tenant B. The code is already consumed
        // (marked used) — it cannot be retried on the right host
        // either, which is the fail-closed choice.
        throw ctx.redirect(failTarget);
      }
      const user = await prisma.user.findUnique({ where: { id: row.userId } });
      if (!user || user.banned) {
        throw ctx.redirect(failTarget);
      }
      // activeOrganizationId only for actual members (§7 S4): a
      // non-member's session carries no active org — it authorizes
      // nothing on staff routes (the backend guard re-checks
      // membership live per request), while customer social sign-up
      // keeps working through the CustomerProfile path.
      const member = await prisma.member.findFirst({
        where: { userId: row.userId, organizationId: row.organizationId },
        select: { id: true },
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
    },
  };
}
