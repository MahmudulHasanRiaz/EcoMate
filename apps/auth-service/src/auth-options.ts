// Better Auth options builder - pure: no Prisma client import, no env reads.
// Split out of src/auth.ts so `npx auth generate` can load these exact
// options with a scratch adapter (memory) without importing the production
// Prisma client (which does not exist until `prisma generate` runs).
// The schema this produces is therefore the schema the service boots with.
import { randomBytes } from 'node:crypto';
import type { BetterAuthOptions } from 'better-auth';
import { verifyPassword } from 'better-auth/crypto';
import { organization } from 'better-auth/plugins/organization';
import { admin } from 'better-auth/plugins/admin';
import { defaultStatements as adminDefaultStatements } from 'better-auth/plugins/admin/access';
import { genericOAuth } from 'better-auth/plugins/generic-oauth';
import { createAccessControl } from 'better-auth/plugins/access';
import {
  adminAc,
  defaultStatements,
  ownerAc,
} from 'better-auth/plugins/organization/access';
import { twoFactor } from 'better-auth/plugins/two-factor';
import { emailOTP } from 'better-auth/plugins/email-otp';
import { phoneNumber } from 'better-auth/plugins/phone-number';
import { APIError } from '@better-auth/core/error';
import { createAuthMiddleware } from '@better-auth/core/api';
import { createHMAC } from '@better-auth/utils/hmac';
import { deleteSessionCookie } from 'better-auth/cookies';
import bcrypt from 'bcryptjs';
import type { AuthServiceConfig } from './config.js';
import type { Mailer } from './mailer.js';
import type { SmsSender } from './sms-sender.js';
import type { PrismaClient } from './generated/prisma/index.js';
import {
  makeOrganizationLimitChecker,
} from './org-limits.js';
import { createImpersonationHandoffPlugin } from './impersonation-handoff.js';
import { createSocialHandoffPlugin } from './social-handoff.js';
import { getFakeIdpEmail } from './test-fake-idp.js';
import type { TenantRegistry } from './tenant-registry.js';
import type { ServiceTableDeps } from './database/service-tables.js';
import { directReadDeps, findUserByEmail } from './database/direct-reads.js';

// ---------------------------------------------------------------------------
// Organization roles (D11=A dynamic access control; D4=A staff only members)
// ---------------------------------------------------------------------------
// The org-plugin defaults (owner/admin/member) are insufficient for EcoMate:
// tenant staff roles are owner, admin, cashier, packing_assistant, employee
// (the backend UserRole enum minus `customer` — customers are plain users,
// never org members). Owner = full control; admin = everything except org
// delete; staff roles = membership only (coarse gates — the backend's
// computeEffectivePermissions stays authoritative for permissions, and
// AccessPreset maps to per-org organizationRole rows in Phase 2).
const statement = createAccessControl(defaultStatements);
const staffRole = statement.newRole({
  organization: [],
  member: [],
  invitation: [],
  team: [],
  ac: ['read'],
});

// ---------------------------------------------------------------------------
// Admin plugin roles (Q7 — narrow custom role map, design §1.4)
// ---------------------------------------------------------------------------
// "operator" may ONLY impersonate. No role may list/ban/delete/set-role/
// set-password/revoke. "admin" is deliberately NOT defined: a user row
// with role "admin" authorizes nothing (fail-closed — has-permission.mjs
// resolves roles via the map; an unknown role string authorizes nothing).
// adminUserIds is NEVER set: has-permission.mjs grants EVERY admin
// permission to any id listed there, bypassing roles entirely.
// Break-glass recovery is a direct DB update of user.role per runbook.
const adminAccess = createAccessControl(adminDefaultStatements);
const operatorRole = adminAccess.newRole({
  user: ['impersonate'],
  session: [],
});
const plainUserRole = adminAccess.newRole({ user: [], session: [] });

// Trust-device cookie name (twoFactor plugin constant —
// plugins/two-factor/constant.mjs; NOT an exported subpath, so the literal
// is used here with the source cited). Trust-device max age is the plugin
// default: 2592e3 s (30 days, plugins/two-factor/index.mjs).
const TRUST_DEVICE_COOKIE_NAME = 'trust_device';
const TRUST_DEVICE_MAX_AGE = 2592e3;

export function buildAuthOptions(deps: {
  config: AuthServiceConfig;
  database: BetterAuthOptions['database'];
  mailer: Mailer;
  /**
   * Phone-OTP SMS sender (src/sms-sender.ts). Optional only for the
   * schema-generation context (auth-generate.config.ts), where no
   * request ever runs — there it defaults to a no-op and the plugin
   * still registers its schema (User.phoneNumber fields). The
   * production server MUST pass a real sender; without one, phone
   * OTP codes are issued but no SMS is ever sent.
   */
  smsSender?: SmsSender | null;
  /** Prisma client for org-limit counting + handoff rows. Undefined only
   * in the schema-generation context (auth-generate.config.ts), where no
   * request ever runs — the org-limit checker then fails closed. */
  prisma?: PrismaClient | null;
  /**
   * Live platform tenant registry (Phase 3 swap). Null when the
   * platform-api is not reachable from this service (no
   * AUTH_PLATFORM_API_URL / INTERNAL_SERVICE_SECRET) — trustedOrigins
   * then stays on the config allowlist alone and the consume host
   * check stays on the Phase 1 rules. Undefined only in the
   * schema-generation context.
   */
  registry?: TenantRegistry | null;
  /** Boot-snapshot dual-path deps (auth.direct-reads / org-limits). */
  serviceTables?: ServiceTableDeps;
}): BetterAuthOptions {
  const { config, database, mailer, prisma, registry, serviceTables } = deps;
  // No-op SMS sender for the schema-generation context only (see the
  // smsSender dep comment). Production always passes a real sender.
  const smsSender: SmsSender =
    deps.smsSender ?? { sendPhoneOtp: async () => {} };

  return {
    // Top-level appName sets the TOTP issuer (spike-proven: without it the
    // issuer falls back to "Better Auth"). Matches the console's current
    // otpauth issuer "EcoMate".
    appName: 'EcoMate',
    secret: config.secret,
    // Dynamic baseURL, NO fallback (Q1 decided: omit — fail closed).
    // Unknown hosts throw BetterAuthError; the HTTP server wraps the
    // handler and answers 500 without killing the process (Phase 0 crash
    // finding). Do NOT add a fallback host.
    baseURL: {
      allowedHosts: config.allowedHosts,
      protocol: config.baseProtocol,
    },
    basePath: '/api/better-auth',
    // TrustedOrigins — Phase 3 registry swap (survey §11). The origin
    // is trusted iff its host is EITHER in the config allowlist
    // (AUTH_TRUSTED_HOSTS: platform hosts + dev hosts) OR in the live
    // platform tenant registry (tenant subdomains + VERIFIED/ACTIVE
    // custom domains, fetched from GET /internal/tenants/registry and
    // cached 60 s — see src/tenant-registry.ts). The allowlist stays as
    // the base layer because the console/platform hosts are not tenant
    // domains and never appear in the registry. A registry outage
    // degrades to the allowlist alone (last-good snapshot while one
    // exists); custom-domain origins then fail closed until the
    // registry answers again. Never echo the request origin blindly.
    trustedOrigins: async (request) => {
      const origin = request?.headers.get('origin');
      if (!origin) return [];
      let host: string;
      try {
        host = new URL(origin).host;
      } catch {
        return [];
      }
      // Strip any port for comparison against bare-host entries, but also
      // accept exact host:port matches (local dev).
      const bareHost = host.split(':')[0];
      const allowed = config.trustedHosts.some(
        (h) => h === host || h === bareHost,
      );
      if (allowed) return [origin];
      if (registry && (await registry.isRegisteredHost(bareHost))) {
        return [origin];
      }
      return [];
    },
    advanced: {
      trustedProxyHeaders: true,
      // Client-IP resolution for BA's own rate limiting (Phase 1 §5
      // finding 3 — CLOSED by this block + the Caddy X-Forwarded-For
      // forwarding; without a resolvable IP BA falls back to one shared
      // per-path bucket). `ipAddressHeaders` restates BA's default
      // (["x-forwarded-for"]) explicitly so the contract is visible.
      // `trustedProxies` (AUTH_TRUSTED_PROXIES) lets BA walk a
      // multi-value forwarded chain past the upstream proxy's hops —
      // required when Cloudflare fronts Caddy (it appends its edge IP,
      // making the header multi-value); with no trusted proxies only a
      // single-value header is trusted, which is exactly what Caddy
      // sends as the direct edge. See src/tenant-registry.ts header +
      // README "Rate limiting" for the deployment rule.
      ipAddress: {
        ipAddressHeaders: ['x-forwarded-for'],
        ...(config.trustedProxies.length > 0
          ? { trustedProxies: config.trustedProxies }
          : {}),
      },
      // disableOriginCheck: FALSE, explicitly. BA 1.7.28 defaults
      // skipOriginCheck to TRUE whenever NODE_ENV=test
      // (dist/context/create-context.mjs:211, isTest() = NODE_ENV==="test"
      // || TEST env, @better-auth/core/dist/env/env-impl.mjs:37). Our
      // smoke/test servers run under NODE_ENV=test, which silently
      // disabled the whole origin/CSRF gate (verified 2026-11-26: evil
      // Origin + evil callbackURL both returned 200 until this flag was
      // set). Fail closed: the check is on in every environment.
      disableOriginCheck: false,
      useSecureCookies: true,
      defaultCookieAttributes: {
        sameSite: 'lax',
        httpOnly: true,
        secure: true,
      },
      // crossSubDomainCookies: OFF (default). One host-only cookie per
      // origin; separate logins per origin (D14=A).
      // cookiePrefix: default ("better-auth").
    },
    database,
    emailAndPassword: {
      enabled: true,
      // A password reset must kill every session (closes the §1.6 gap:
      // the custom OTP reset never revoked BA sessions).
      revokeSessionsOnPasswordReset: true,
      // Reset-link TTL: 15 minutes — preserves the current custom OTP
      // reset window (auth.service.ts forgot-password: expiresAt now+15m).
      // Q5 resolution: BA default is 3600s (dist/api/routes/password.mjs:73
      // `resetPasswordTokenExpiresIn || 3600`); set explicitly to 900.
      resetPasswordTokenExpiresIn: 900,
      // requireEmailVerification: FALSE — preserved behaviour. Today the
      // legacy login never checks emailVerified (auth.service.ts login has
      // no emailVerified gate; register sets emailVerified:false and the
      // user can sign in immediately). Do not newly block sign-in for
      // unverified users.
      requireEmailVerification: false,
      password: {
        // Dispatching verify (migration pattern, plan §3.7): stored hashes
        // starting with `$2` are bcrypt (console operators, bcrypt-12) and
        // verify with bcryptjs.compare; everything else verifies with BA's
        // default scrypt verify. `hash` is deliberately NOT overridden, so
        // new/changed passwords become scrypt and the fleet converges.
        verify: async ({ hash, password }) => {
          if (hash.startsWith('$2')) {
            return bcrypt.compare(password, hash);
          }
          return verifyPassword({ hash, password });
        },
      },
      sendResetPassword: async ({ user, url }) => {
        await mailer.sendResetPasswordEmail(user.email, url);
      },
    },
    emailVerification: {
      sendVerificationEmail: async ({ user, url }) => {
        await mailer.sendVerificationEmail(user.email, url);
      },
      // Verification-link TTL: 24 hours — preserves the current custom
      // EMAIL_VERIFICATION OTP window (auth.service.ts: 24h). BA default
      // is 3600s (dist/api/routes/email-verification.mjs:14); set explicitly.
      expiresIn: 60 * 60 * 24,
    },
    socialProviders: {
      // D9=B: BA built-in OAuth, configured from env. Empty id/secret =
      // disabled (same shape as the backend today). Constraint (Phase 0):
      // providers forbid wildcard redirect URIs, so social works only on
      // a fixed host set — per-tenant-subdomain callbacks are not
      // registerable; scope the later login UI accordingly.
      google: {
        clientId: config.social.google.clientId,
        clientSecret: config.social.google.clientSecret,
      },
      github: {
        clientId: config.social.github.clientId,
        clientSecret: config.social.github.clientSecret,
      },
      facebook: {
        clientId: config.social.facebook.clientId,
        clientSecret: config.social.facebook.clientSecret,
      },
    },
    account: {
      accountLinking: {
        enabled: true,
        // Existing EcoMate users are emailVerified=false by design
        // (requireEmailVerification is false above; legacy registration
        // never verified). BA 1.7 defaults requireLocalEmailVerified
        // to true, so a first Google/GitHub sign-in for EVERY existing
        // user was rejected `account_not_linked` and bounced back to
        // the login page (live 2026-12-19). The provider must still
        // assert a verified email (no trustedProviders), so linking
        // only happens on a provider-verified email match; BA then
        // marks the local email verified.
        requireLocalEmailVerified: false,
      },
    },
    session: {
      expiresIn: 60 * 60 * 24 * 7, // 7d (D3=A)
      updateAge: 60 * 60 * 24, // 1d sliding refresh
      freshAge: 60 * 60 * 24, // 1d freshness gate for sensitive endpoints
      cookieCache: { enabled: true, maxAge: 300, strategy: 'compact' },
    },
    user: {
      additionalFields: {
        // D5=A: console operator role (SUPERADMIN/BILLING/SUPPORT/READONLY)
        // on the central user. input:false — never client-settable; the
        // databaseHooks below are the second layer (same pattern as the
        // backend's role stripping).
        platformRole: { type: 'string', required: false, input: false },
      },
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => {
            const { platformRole: _platformRole, ...rest } = user as Record<
              string,
              unknown
            >;
            return { data: rest };
          },
        },
        update: {
          before: async (user, ctx) => {
            // SUPERADMIN self-disable guard (Phase 4 §5 decision, Boss
            // 2026-11-26: server-side enforcement, NOT UI-only). The
            // twoFactor plugin's POST /two-factor/disable calls
            // internalAdapter.updateUser(id, { twoFactorEnabled: false })
            // AFTER password validation
            // (dist/plugins/two-factor/index.mjs:250-270), and BA's
            // disable endpoint does not know platformRole — so without
            // this a SUPERADMIN could remove their own MFA with a direct
            // API call even though the console UI hides the button.
            // databaseHooks.user.update.before is the seam that runs on
            // that call: updateUser routes through updateWithHooks
            // (dist/db/internal-adapter.mjs:681 ->
            // dist/db/with-hooks.mjs:40-78), and a throw here aborts the
            // update before any write.
            //
            // Acts ONLY when BOTH hold: the update sets
            // twoFactorEnabled:false AND the endpoint context is
            // /two-factor/disable. The hook receives only the update
            // data (no `where`), so the target is the session user —
            // the disable endpoint always targets its own session user
            // (resolved below via the authoritative session, populated
            // by sensitiveSessionMiddleware before the handler runs).
            // The operator reset endpoint
            // (POST /internal/users/:id/mfa/reset) writes via Prisma
            // directly and never reaches this hook, so it is unaffected
            // by design. Fail OPEN when there is no endpoint/session
            // context: without a session the endpoint itself 401s in
            // sensitiveSessionMiddleware before any DB write, so a
            // missing context can only mean an in-process call from
            // trusted server code (no such caller exists today).
            const data = user as Record<string, unknown>;
            if (
              data['twoFactorEnabled'] === false &&
              ctx?.path === '/two-factor/disable'
            ) {
              // AuthContext carries no typed `session` field (it is
              // attached at runtime by getSessionFromCtx) — read it via
              // a narrow cast, same pattern as Q11's twoFactorEnabled
              // cast above.
              const sessionUserId = (
                ctx.context as unknown as {
                  session?: { user?: { id?: string } } | null;
                }
              ).session?.user?.id;
              if (sessionUserId) {
                // internalAdapter.findUserById returns the core User
                // type, which omits plugin/additional fields —
                // platformRole is a D5 additional field, so read it via
                // a narrow cast.
                const target = (await ctx.context.internalAdapter.findUserById(
                  sessionUserId,
                )) as { id: string; platformRole?: string | null } | null;
                if (target?.platformRole === 'SUPERADMIN') {
                  throw APIError.from('FORBIDDEN', {
                    code: 'SUPERADMIN_MFA_DISABLE_FORBIDDEN',
                    message:
                      'Super admins cannot disable two-factor authentication. Ask another super admin to reset it from the console.',
                  });
                }
              }
            }
            const { platformRole: _platformRole, ...rest } = data;
            return { data: rest };
          },
        },
      },
      session: {
        create: {
          // Q11 — social sign-in TOTP gate (design §3). The twoFactor
          // plugin gates ONLY credential sign-ins (signInPaths), and the
          // OAuth callback never sets newSession and never returns
          // normally (it throws a redirect), so no hooks.after point
          // exists. The interception point that DOES run is
          // databaseHooks.session.create.before (db/with-hooks.mjs): a
          // throw aborts the insert, so no session row ever exists
          // between the challenge and the code.
          //
          // Acts ONLY when ctx.path starts with "/callback/" (the OAuth
          // callback route pattern, api/dispatch.mjs:225). Does not fire
          // for credential sign-in (the plugin's own after-hook owns
          // that path), for /two-factor/verify-totp's own session
          // creation (challenge completion), for admin impersonation,
          // or for session creation with no endpoint context.
          before: async (session, ctx) => {
            const path = ctx?.path ?? null;
            if (!ctx || !path) return; // no endpoint ctx: allow
            if (!path.startsWith('/callback/')) return;
            // internalAdapter.findUserById returns the core User type,
            // which omits plugin fields — twoFactorEnabled is a
            // twoFactor-plugin field, so read it via a narrow cast.
            const user = (await ctx.context.internalAdapter.findUserById(
              session.userId,
            )) as { id: string; twoFactorEnabled?: boolean } | null;
            if (!user?.twoFactorEnabled) return;
            // Trust-device (mandatory — §3.4): replicate the plugin's
            // readSignInTwoFactorState (plugins/two-factor/index.mjs:30-53)
            // with this session's user. A TOTP user on a trusted device
            // is not re-challenged — social login must not be harsher
            // than password login for the same user/device. Any failure
            // of the check itself fails CLOSED (challenge, don't allow).
            let trusted = false;
            try {
              const trustCookie = ctx.context.createAuthCookie(
                TRUST_DEVICE_COOKIE_NAME,
                { maxAge: TRUST_DEVICE_MAX_AGE },
              );
              const signed = await ctx.getSignedCookie(
                trustCookie.name,
                ctx.context.secret,
              );
              if (signed) {
                const [token, trustIdentifier] = signed.split('!');
                if (token && trustIdentifier) {
                  const expected = await createHMAC(
                    'SHA-256',
                    'base64urlnopad',
                  ).sign(
                    ctx.context.secret,
                    `${user.id}!${trustIdentifier}`,
                  );
                  if (token === expected) {
                    const record =
                      await ctx.context.internalAdapter.findVerificationValue(
                        trustIdentifier,
                      );
                    trusted =
                      !!record &&
                      record.value === user.id &&
                      new Date(record.expiresAt).getTime() > Date.now();
                  }
                }
              }
            } catch {
              trusted = false;
            }
            if (trusted) return;
            // Mint the challenge EXACTLY like the plugin's credential
            // after-hook (plugins/two-factor/index.mjs:330-375): a 2fa-*
            // verification value holding the user id + an attempts
            // counter, and the signed two_factor cookie (600 s).
            const maxAge = 600; // == twoFactorCookieMaxAge default
            const identifier = `2fa-${randomBytes(10).toString('hex')}`;
            const expiresAt = new Date(Date.now() + maxAge * 1000);
            await ctx.context.internalAdapter.createVerificationValue({
              value: user.id,
              identifier,
              expiresAt,
            });
            await ctx.context.internalAdapter.createVerificationValue({
              value: '0',
              identifier: `2fa-attempts-${identifier}`,
              expiresAt,
            });
            const cookie = ctx.context.createAuthCookie('two_factor', {
              maxAge,
            });
            await ctx.setSignedCookie(
              cookie.name,
              identifier,
              ctx.context.secret,
              cookie.attributes,
            );
            // Clear any pre-existing session cookie (2026-12-01:
            // Boss's console Google login failed with 'TOTP not
            // enabled' for EVERY code — his Android browser already
            // held a live session for ANOTHER account, and BA's
            // verifyTwoFactor prefers ctx.context.session over the
            // two_factor challenge cookie, so verify looked up the
            // wrong user's twoFactor row and threw TOTP_NOT_ENABLED
            // before any code comparison. The email-OTP after-hook
            // below already does this (deleteSessionCookie) when it
            // mints a challenge; the social hook must too, or the
            // stale cookie survives into the verify request. Only
            // the cookie is expired — the stale DB session row is
            // left alone; its cookie is gone, so it can no longer
            // shadow a challenge. Same `as never` cast as below:
            // the middleware ctx is wider than the
            // GenericEndpointContext deleteSessionCookie expects.)
            deleteSessionCookie(ctx as never, true);
            throw APIError.from('FORBIDDEN', {
              code: 'TWO_FACTOR_REQUIRED',
              message: 'Two-factor authentication is required',
            });
          },
        },
      },
      account: {
        delete: {
          // H4 — email-OTP sign-in must NEVER delete a password account.
          // `signInEmailOTP` (dist/plugins/email-otp/routes.mjs) calls
          // BA's `revokeUnprovenAccountAccess` when the user row has
          // `emailVerified: false`: it DELETES every account row
          // (including the credential/password account) and ALL
          // sessions, then flips `emailVerified: true`. A user who
          // never verified their email would LOSE their password on
          // first OTP login. The migration backfill (script 01 marks
          // migrated users verified; POST /internal/users defaults new
          // users to verified) narrows the blast radius but cannot
          // cover rows created outside those paths — so this hook is
          // the enforcement seam: `deleteAccount` routes through
          // `deleteWithHooks` (dist/db/internal-adapter.mjs:578 ->
          // dist/db/with-hooks.mjs:deleteWithHooks), and a throw here
          // aborts the revocation BEFORE any account row, session, or
          // the emailVerified flip is written.
          //
          // Scope is deliberately narrow: ONLY the email-OTP sign-in
          // endpoint (ctx.path === '/sign-in/email-otp', the sole
          // caller of revoke in this service — the magic-link plugin
          // is not enabled; extend the path list if it ever is), ONLY
          // for a user who is unverified AND holds a credential
          // account. Any account row of such a user is blocked, not
          // just the credential row: revoke deletes in list order, so
          // letting an OAuth row through first would partially wipe
          // the user before the credential row throws. An unverified
          // user with NO credential account is untouched (deleting
          // unproven access is the correct BA behaviour there), and
          // every other account deletion — unlink, admin delete-user —
          // has a different ctx.path and passes through. No endpoint
          // context (an in-process call from trusted server code)
          // also passes: revoke is only ever entered from an endpoint
          // dispatch, which always carries ctx.path.
          //
          // Effect: OTP sign-in for such a user answers 403
          // EMAIL_NOT_VERIFIED with an explicit message instead of
          // silently destroying the password account. The OTP itself
          // is already consumed by then (atomicVerifyOTP runs first),
          // so the user requests a fresh code after verifying — via
          // password sign-in + verification link, or the OTP password
          // reset, which does NOT call revoke and flips verified on
          // success.
          before: async (account, ctx) => {
            if (ctx?.path !== '/sign-in/email-otp') return;
            const user = await ctx.context.internalAdapter.findUserById(
              account.userId,
            );
            if (!user || user.emailVerified) return;
            const credential =
              await ctx.context.internalAdapter.findCredentialAccount(
                user.id,
              );
            if (!credential) return;
            throw APIError.from('FORBIDDEN', {
              code: 'EMAIL_NOT_VERIFIED',
              message:
                'Email not verified. OTP sign-in is disabled until the email is verified — sign in with your password or reset it first; your password account is unchanged.',
            });
          },
        },
      },
    },
    // --- Root after-hooks -------------------------------------------------
    // Email-OTP sign-in TOTP gate for CONSOLE OPERATORS (2026-11-30).
    // BA 1.7.28's twoFactor plugin gates ONLY credential sign-ins: its
    // after-hook matcher is signInPaths = { /sign-in/email,
    // /sign-in/username, /sign-in/phone-number }
    // (dist/plugins/two-factor/index.mjs) — /sign-in/email-otp is NOT
    // in it, and the emailOTP plugin's signInEmailOTP creates a session
    // directly (dist/plugins/email-otp/routes.mjs) with no 2FA check.
    // A naive console email-OTP wiring would therefore sign a
    // TOTP-enabled operator in WITHOUT the second factor. The tenant
    // side accepts that by design (mailbox OTP is itself the
    // possession proof, and the same mailbox already resets the
    // password without TOTP), but console operators MUST still prove
    // TOTP after either first factor.
    //
    // This after-hook replicates the plugin's credential after-hook
    // for /sign-in/email-otp, OPERATOR-ONLY: when the just-signed-in
    // user has twoFactorEnabled, the session (and its cookies,
    // including the cookie-cached session data) is deleted, the 2fa
    // challenge is minted, and the response becomes the same 200
    // { twoFactorRedirect: true, twoFactorMethods: ['totp'] } the
    // password flow returns — so the console's existing
    // isBaTwoFactorChallenge detection + code step work unchanged,
    // and server.ts IP accounting sees a 200 (challenge), never a
    // failed sign-in. Trust-device is honored exactly like the
    // credential flow (Q11 pattern): a TOTP user on a trusted device
    // is not re-challenged. Tenant staff (no platformRole) are NOT
    // challenged here, locking in the documented tenant behaviour;
    // a global hook would also break the packing app's email-OTP
    // sign-in for any TOTP-enabled packing assistant.
    // Root hooks are a single AuthMiddleware each (not the plugin's
    // { matcher, handler } array), so the path check lives inside.
    hooks: {
      after: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== '/sign-in/email-otp') return;
        const newSession = ctx.context.newSession;
        const userId = newSession?.user?.id;
        if (!newSession || !userId) return;
        const user = (await ctx.context.internalAdapter.findUserById(
          userId,
        )) as {
          id: string;
          twoFactorEnabled?: boolean;
          platformRole?: string | null;
        } | null;
        if (!user?.twoFactorEnabled) return;
        // Operators only: tenant staff sign in by mailbox OTP
        // alone by design (see above); operators are global
        // users with a platformRole, tenant members have none.
        if (!user.platformRole) return;
        // Trust-device (Q11 pattern, replicates the plugin's
        // readSignInTwoFactorState): a valid trust cookie means
        // no re-challenge. Any failure of the check fails CLOSED.
        let trusted = false;
        try {
          const trustCookie = ctx.context.createAuthCookie(
            TRUST_DEVICE_COOKIE_NAME,
            { maxAge: TRUST_DEVICE_MAX_AGE },
          );
          const signed = await ctx.getSignedCookie(
            trustCookie.name,
            ctx.context.secret,
          );
          if (signed) {
            const [token, trustIdentifier] = signed.split('!');
            if (token && trustIdentifier) {
              const expected = await createHMAC(
                'SHA-256',
                'base64urlnopad',
              ).sign(ctx.context.secret, `${user.id}!${trustIdentifier}`);
              if (token === expected) {
                const record =
                  await ctx.context.internalAdapter.findVerificationValue(
                    trustIdentifier,
                  );
                trusted =
                  !!record &&
                  record.value === user.id &&
                  new Date(record.expiresAt).getTime() > Date.now();
              }
            }
          }
        } catch {
          trusted = false;
        }
        if (trusted) return;
        // Mint the challenge EXACTLY like the plugin's credential
        // after-hook (plugins/two-factor/index.mjs:330-375):
        // delete the just-created session + its cookies, create
        // the 2fa-* verification values, set the signed
        // two_factor cookie, return the challenge shape.
        await ctx.context.internalAdapter.deleteSession(
          newSession.session.token,
        );
        // The middleware ctx is wider than the GenericEndpointContext
        // deleteSessionCookie expects, and two copies of
        // @better-auth/core live in the tree (1.7.29 vs 1.7.28) so even
        // an explicit GenericEndpointContext import resolves to the
        // wrong copy — same class of mismatch as the `as never` casts
        // in impersonation-handoff.ts / social-handoff.ts; the
        // runtime value is the endpoint context it requires.
        deleteSessionCookie(ctx as never, true);
        ctx.context.setNewSession(null);
        const maxAge = 600; // == twoFactorCookieMaxAge default
        const identifier = `2fa-${randomBytes(10).toString('hex')}`;
        const expiresAt = new Date(Date.now() + maxAge * 1000);
        await ctx.context.internalAdapter.createVerificationValue({
          value: user.id,
          identifier,
          expiresAt,
        });
        await ctx.context.internalAdapter.createVerificationValue({
          value: '0',
          identifier: `2fa-attempts-${identifier}`,
          expiresAt,
        });
        const cookie = ctx.context.createAuthCookie('two_factor', {
          maxAge,
        });
        await ctx.setSignedCookie(
          cookie.name,
          identifier,
          ctx.context.secret,
          cookie.attributes,
        );
        return ctx.json({
          twoFactorRedirect: true,
          twoFactorMethods: ['totp'],
        });
      }),
    },
    // Rate limiting — BA 1.7.28 built-ins, configured explicitly.
    // Source: dist/context/create-context.mjs:170-175 (enabled defaults to
    // isProduction, window 10s, max 100) and
    // dist/api/rate-limiter/index.mjs:305-321 (built-in special rules:
    // sign-in/sign-up/change-password/change-email 3/10s;
    // request-password-reset/send-verification-email 3/60s).
    // Values chosen (each at least as strict as the strictest current path):
    // - general: 100/min per IP+path (BA default window is 10s; 60s stated
    //   explicitly so the window is visible in config, not a default).
    // - /sign-in/email + /sign-up/email: 10/min per IP — exact tenant
    //   hijack-limiter parity (10 attempts/IP/endpoint/min). The 15-min
    //   block the rolling window cannot express is added by the server
    //   wrapper (src/ip-limits.ts) + the account lockout (src/lockout.ts).
    // - /request-password-reset + /send-verification-email: 3/60s — BA
    //   built-in default, restated explicitly.
    // - /email-otp/* + /sign-in/email-otp: the emailOTP plugin registers
    //   its own 3/60s rules per path (dist/plugins/email-otp/index.mjs
    //   `rateLimit`), which OVERRIDE BA's default special rules
    //   (rate-limiter/index.mjs: plugin rules win over defaults, and
    //   customRules below win over plugin rules). The two VERIFY paths
    //   are raised to 10/60s in customRules (see there) so the
    //   configured allowedAttempts: 5 is reachable; the SEND paths keep
    //   the plugin's 3/60s.
    // - /two-factor/*: NOT overridden — the plugin's own 3/10s rule
    //   (dist/plugins/two-factor/index.mjs:389-395) stays, plus the
    //   server-side 10/10-min per-IP challenge cap (platform parity) and
    //   the plugin account lockout below.
    // Rate-limit storage is BA's default (memory for a single instance;
    // see README "Scaling notes").
    rateLimit: {
      enabled: true,
      window: 60,
      max: 100,
      customRules: {
        '/sign-in/email': { window: 60, max: 10 },
        // Q11 finding (measured 2026-11-26): BA's DEFAULT special rule
        // (dist/api/rate-limiter/index.mjs:305-312) caps EVERY /sign-in/*
        // path without a custom rule at 3 requests per 10 s — and the
        // bucket is shared (no client IP is resolvable in this setup, so
        // getIP falls back to one bucket per path). Social sign-in needs
        // the same 10/min budget as credential sign-in, or the second
        // social login inside 10 s 429s. Parity rule, not a relaxation.
        '/sign-in/social': { window: 60, max: 10 },
        '/sign-up/email': { window: 60, max: 10 },
        '/request-password-reset': { window: 60, max: 3 },
        '/send-verification-email': { window: 60, max: 3 },
        '/impersonation/consume': { window: 60, max: 20 },
        // Central-redirect OAuth (plan §7 S9): the handoff endpoints
        // are code-claiming surfaces — 20/60s parity with
        // /impersonation/consume. Guessing stays bounded by the
        // single-use claim + 5-min TTL (a wrong code consumes
        // nothing; a right code works exactly once).
        '/social/landing': { window: 60, max: 20 },
        '/social/consume': { window: 60, max: 20 },
        '/social/app-exchange': { window: 60, max: 20 },
        // D7 flip — OTP verify paths (override the plugin's own 3/60
        // rules, which would 429 a user on their 4th guess and make the
        // configured allowedAttempts: 5 unreachable within a minute).
        // 10/60 = parity with /sign-in/email. Guessing stays bounded by
        // allowedAttempts 5 per OTP (5th wrong guess consumes it; the
        // next verify answers 403 TOO_MANY_ATTEMPTS) + the per-IP
        // sign-in pacing in src/server.ts (10 failures/60 s → 15-min
        // block). Send paths keep the plugin's 3/60 (sending mail is
        // the expensive operation; resend rotates the OTP).
        '/sign-in/email-otp': { window: 60, max: 10 },
        '/email-otp/reset-password': { window: 60, max: 10 },
        // Phone OTP (plugin registers its own 10/60s rules for
        // /phone-number* — customRules win over plugin rules, same as
        // the email-OTP pair above). SEND stays 3/60 (sending an SMS
        // is the expensive operation — same shape as the email send
        // paths); VERIFY is raised to 10/60 so the configured
        // allowedAttempts: 5 is reachable within a minute.
        '/phone-number/send-otp': { window: 60, max: 3 },
        '/phone-number/verify': { window: 60, max: 10 },
        // Server-to-server session/org reads: the tenant backend calls
        // these on (nearly) every staff request from ONE source IP, so
        // the general 100/min bucket is shared by every tenant/user and
        // a normal dashboard burst 429s all widgets. Authenticated
        // read-only paths; the backend also caches membership 45 s and
        // dedupes in-flight calls. 600/min still bounds abuse.
        '/get-session': { window: 60, max: 600 },
        '/organization/list': { window: 60, max: 600 },
        '/organization/get-full-organization': { window: 60, max: 600 },
      },
    },
    plugins: [
      organization({
        // Function form (Q9, design §2): return true when the limit is
        // reached — the docs wording is correct, not inverted (SOURCE:
        // dist/plugins/organization/routes/crud-org.mjs:61 — the
        // function form blocks when the awaited return is truthy; the
        // scaffold's "reads inverted — untested" comment was wrong).
        // Shared with the provisioning path via src/org-limits.ts.
        organizationLimit: makeOrganizationLimitChecker(
          prisma,
          {
            platformApiUrl: config.platformApiUrl,
            internalSecret: config.internalServiceSecret,
            fallback: config.organizationLimit,
          },
          serviceTables,
        ),
        // Staff only are members (D4=A); 100 is plenty. Default, explicit.
        membershipLimit: config.membershipLimit,
        allowUserToCreateOrganization: false,
        creatorRole: 'owner',
        // BA org invitation default is 48h (vs platform operator invites
        // 72h) — stated explicitly; the copy difference is a Phase 4
        // comms item (Q12).
        invitationExpiresIn: 60 * 60 * 48,
        dynamicAccessControl: { enabled: true },
        // Teams OFF — no team concept in EcoMate today.
        ac: statement,
        roles: {
          owner: ownerAc,
          admin: adminAc,
          cashier: staffRole,
          packing_assistant: staffRole,
          employee: staffRole,
        },
      }),
      twoFactor({
        // TOTP 6 digits / 30 s — matches the current hand-rolled console
        // TOTP exactly (HMAC-SHA1, 6, 30s, ±1 window).
        totpOptions: { digits: 6, period: 30 },
        backupCodeOptions: {
          amount: 10,
          length: 10,
          // Q6 resolution: BA 1.7.28's DEFAULT is already "encrypted"
          // (dist/plugins/two-factor/index.mjs:60
          // `storeBackupCodes: "encrypted"` merged under user options).
          // Set explicitly so a future default change cannot silently
          // switch backup codes to plaintext storage.
          storeBackupCodes: 'encrypted',
        },
        // TOTP account lockout: 10 consecutive failed verifications lock
        // the account for 15 min (900 s). Source:
        // dist/plugins/two-factor/verify-two-factor.mjs:120-128
        // (defaults: enabled, maxFailedAttempts 10, durationSeconds 900).
        // Matches the platform Redis mfa:verify limiter (10/10 min per
        // user) and the 15-min lockout shape; set explicitly.
        accountLockout: {
          enabled: true,
          maxFailedAttempts: 10,
          durationSeconds: 900,
        },
      }),
      // Email OTP login + password reset (D7 FLIP, Boss 2026-11-26 ~16:26:
      // "Ha, plugin diye OTP firiye anaw"). D7 was decided B (BA native
      // reset links) WITHOUT the plugin ever being evaluated — the
      // correction is OTP via the `emailOTP` plugin, which covers sign-in
      // (`/sign-in/email-otp`), email verification and password reset
      // (`/email-otp/request-password-reset` + `/email-otp/reset-password`)
      // in BA 1.7.28 (docs: better-auth.com/docs/plugins/email-otp).
      //
      // Options (match the old proven custom OTP UX where BA allows):
      // - otpLength 6, expiresIn 900 s (old reset OTP lived 15 min; BA
      //   default is 300 s).
      // - allowedAttempts 5 (old flow consumed all live OTPs at 5 failures;
      //   BA default is 3). At the limit the endpoint answers 403
      //   TOO_MANY_ATTEMPTS and the OTP stays consumed — the BA equivalent
      //   of the old behaviour (see routes.mjs atomicVerifyOTP).
      // - storeOTP "encrypted" (BA default is "plain" — never ship plain;
      //   encrypted with the BA secret, same key family as the twoFactor
      //   backup codes, which are also stored encrypted).
      // - disableSignUp TRUE (mandatory): OTP login must NEVER auto-create
      //   users — signup is the controlled SaaS flow. An unknown email on
      //   /sign-in/email-otp answers INVALID_OTP (BA returns the same
      //   error as a wrong code, so no enumeration).
      // - resendStrategy "rotate" (BA default): every resend issues a new
      //   OTP and the previous one stops working.
      // - changeEmail NOT enabled: email change stays out of scope.
      // - overrideDefaultEmailVerification UNSET (false): email
      //   verification stays LINK-based. The EMAIL_VERIFICATION OTP
      //   decision is still open for Phase 5 (Phase 3 report §2) — the
      //   plugin CAN send `email-verification` OTPs, but nothing in the
      //   UI calls it and the default verification flow is untouched.
      //
      // PASSWORD-REMOVAL GOTCHA (verified in BA 1.7.28 source, NOT docs
      // prose): `signInEmailOTP` (routes.mjs) calls
      // `revokeUnprovenAccountAccess` when the user row has
      // `emailVerified: false` — it DELETES every account row (including
      // the credential/password account) and ALL sessions, then flips
      // `emailVerified: true`. A migrated tenant user who never verified
      // their email would LOSE their password on first OTP login. The
      // fix is TWO layers: (1) migration time — script 01 marks every
      // migrated tenant user `emailVerified: true` (existing trusted
      // users who have been logging in — legacy login never gated on
      // emailVerified — see scripts/01-migrate-tenant-users.ts header),
      // and `POST /internal/users` defaults new centrally-created users
      // to `emailVerified: true` for the same reason; (2) enforcement
      // in-code — the `databaseHooks.account.delete.before` guard above
      // (H4) throws 403 EMAIL_NOT_VERIFIED instead of letting the
      // revocation delete a credential account, so even a row created
      // outside those paths can never lose its password to OTP sign-in.
      // The reset-password OTP endpoint does NOT call that helper (it
      // only flips emailVerified after a successful reset), so a reset
      // never removes a password by itself.
      emailOTP({
        otpLength: 6,
        expiresIn: 900,
        allowedAttempts: 5,
        storeOTP: 'encrypted',
        disableSignUp: true,
        resendStrategy: 'rotate',
        sendVerificationOTP: async ({ email, otp, type }) => {
          // Defense in depth for the server.ts OTP-send gate (Bug 2,
          // 2026-11-30): Better Auth never calls this callback for an
          // unknown email (it answers generic success first), so this
          // check normally never fires — it exists so a future BA
          // version that does call it cannot mail a code to a
          // nonexistent account. `prisma` is null only in the
          // schema-generation context, where no request ever runs.
          if (prisma) {
            const user = await findUserByEmail(
              directReadDeps(prisma, serviceTables),
              email,
            );
            if (!user) {
              throw APIError.from('BAD_REQUEST', {
                code: 'USER_NOT_FOUND',
                message: 'No account with this email.',
              });
            }
          }
          await mailer.sendVerificationOTP(email, otp, type);
        },
      }),
      // Phone OTP login (Round 3 widget, SMS gateway phase).
      // Endpoints: POST /phone-number/send-otp, POST /phone-number/verify
      // (verifies the code AND creates a session — the client calls
      // authClient.phoneNumber.verify, NOT signIn.phoneNumber, which is
      // password-based). Options mirror the email OTP flow where BA
      // allows: otpLength 6, expiresIn 900 s (15 min), allowedAttempts 5.
      //
      // - NO signUpOnVerification: verify of an unknown phone answers
      //   400 PHONE_NUMBER_NOT_EXIST — OTP login must NEVER auto-create
      //   users, same as disableSignUp on the email side.
      // - NO storeOTP option exists on this plugin in BA 1.7.28 (unlike
      //   emailOTP): `issuePhoneNumberOTP` (routes.mjs) stores the code
      //   PLAINTEXT in the verification table (`value: `${code}:0``).
      //   Accepted knowingly — codes live 15 min, are single-use, and
      //   the DB is the trust boundary — but it is a real asymmetry vs
      //   the encrypted email OTPs; revisit when BA adds encrypted
      //   phone-OTP storage (do NOT "fix" it by wrapping verifyOTP —
      //   issuance/storage happens before verification either way).
      // - NO sendPasswordResetOTP: phone password reset is out of scope
      //   (the /phone-number/request-password-reset endpoint then
      //   answers {status: true} without sending anything — verified
      //   in BA 1.7.28 routes.mjs, fail-closed by omission).
      // - phoneNumberValidator: BD mobile only, +880 E.164
      //   (+8801[3-9]XXXXXXXX) — the widget builds exactly this shape
      //   from the +880 field; anything else answers 400
      //   INVALID_PHONE_NUMBER before a code is issued.
      // - sendOTP: the plugin issues a code for ANY number with no user
      //   check (routes.mjs sendPhoneNumberOTP) — the SMS-burn gate
      //   lives in the sender (src/sms-sender.ts): tenant resolved from
      //   the request Origin, user must exist, user must be a member of
      //   that tenant; otherwise no SMS is spent and the endpoint still
      //   answers success (anti-enumeration).
      // - TOTP: OTP-verify bypasses TOTP by design, same as email OTP —
      //   the OTP itself is the second factor for this sign-in.
      phoneNumber({
        otpLength: 6,
        expiresIn: 900,
        allowedAttempts: 5,
        phoneNumberValidator: async (phoneNumber) =>
          /^\+8801[3-9]\d{8}$/.test(phoneNumber),
        sendOTP: async ({ phoneNumber, code }, ctx) => {
          // Endpoint ctx exposes headers directly (same pattern as
          // src/impersonation-handoff.ts: ctx.headers?.get(...)).
          const origin = ctx?.headers?.get('origin') ?? undefined;
          await smsSender.sendPhoneOtp(phoneNumber, code, origin);
        },
      }),
      // Admin plugin (Q7, design §1): narrow custom roles — "operator"
      // may ONLY impersonate; "user" holds nothing; there is NO "admin"
      // role in the map (fail-closed). adminUserIds stays UNSET forever.
      // The raw /admin/* HTTP endpoints are edge-blocked in src/server.ts
      // except POST /admin/stop-impersonating; the plugin's power is
      // reachable only in-process (issue handler) and via stop.
      // Who holds role="operator": console operators with platformRole ∈
      // {SUPERADMIN, SUPPORT} — set at Phase 2 migration, maintained by
      // POST /internal/users/role-sync. Break-glass is a direct DB role
      // update per runbook, never adminUserIds.
      admin({
        roles: { operator: operatorRole, user: plainUserRole },
        adminRoles: ['operator'],
        defaultRole: 'user',
        // adminUserIds: NEVER set (see above).
        impersonationSessionDuration: config.impersonationTtlSeconds,
      }),
      // D8 handoff — consume endpoint (design §4.4). Only wired when a
      // Prisma client exists (production/test); the schema-generation
      // context has none and never serves a request. The registry is
      // threaded through for the custom-domain host check (null =
      // Phase 1 host rules).
      ...(prisma
        ? [createImpersonationHandoffPlugin({ prisma, config, registry, serviceTables })]
        : []),
      // Central-redirect OAuth (plan §4.2) — social session handoff:
      // the central callback lands on /social/landing, the tenant
      // host claims the code at /social/consume. Same wiring rule as
      // the impersonation plugin above (no Prisma client in the
      // schema-generation context). The registry is threaded through
      // for the return-to allowlist (null = fail closed).
      ...(prisma
        ? [createSocialHandoffPlugin({ prisma, config, registry: registry ?? null, serviceTables })]
        : []),
      // TEST-ONLY fake generic-OAuth IdP for the Q11 tests (config.fakeIdp
      // is populated only under NODE_ENV=test with AUTH_FAKE_IDP_* set).
      // Never enabled in production.
      ...(config.fakeIdp
        ? [
            genericOAuth({
              config: [
                {
                  providerId: 'fakeidp',
                  clientId: 'fake-client',
                  clientSecret: 'fake-secret',
                  authorizationUrl: config.fakeIdp.authorizationUrl,
                  tokenUrl: config.fakeIdp.tokenUrl,
                  scopes: ['openid', 'email', 'profile'],
                  getUserInfo: async () => {
                    const email = getFakeIdpEmail();
                    return {
                      id: `fakeidp-${email}`,
                      email,
                      name: 'Fake User',
                      emailVerified: true,
                    };
                  },
                },
              ],
            }),
          ]
        : []),
      // NOT enabled in Phase 1 (deliberate seams — see README):
      // - bearer / JWT plugins: Phase 0 verdict — HTTP getSession is the
      //   design; bearer is transport-only, JWT+JWKS local verify is not
      //   adopted.
    ],
  };
}

