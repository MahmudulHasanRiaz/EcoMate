// Central auth service configuration — env-driven, no hardcoded secrets.
// Every value has a documented default; production fails closed when the
// secret or the database URL is missing.
import { randomUUID } from 'node:crypto';

export const DEFAULT_ALLOWED_HOSTS = [
  'faah.net',
  '*.faah.net',
  'em.commercians.com',
  // Central-redirect OAuth (plan §1/§2 G1): the central auth host itself
  // must resolve a baseURL — direct hits to auth.em.commercians.com /
  // auth.staging.em.commercians.com 500ed before this entry existed
  // (verified live 2026-11-29), because bare `em.commercians.com` does
  // not match its subdomains. One wildcard covers both environments.
  '*.em.commercians.com',
  'ecomate.bd',
  '*.ecomate.bd',
];

export const DEFAULT_TRUSTED_HOSTS = [
  'faah.net',
  'em.commercians.com',
  // Central-redirect OAuth (plan §2 G2): BA's originCheckMiddleware
  // validates callbackURL/errorCallbackURL against trusted origins, and
  // the central start page's same-origin fetch carries the central host
  // as Origin — both fail unless the central hosts are trusted. Exact
  // hosts (no wildcard: trustedOrigins matches exact host/bare host
  // only). The rule itself is unchanged — allowlist, never echo.
  'auth.em.commercians.com',
  'auth.staging.em.commercians.com',
  'console.em.commercians.com',
  'saas.em.commercians.com',
  'saas.staging.em.commercians.com',
  'ecomate.bd',
];

function splitList(value: string | undefined, fallback: string[]): string[] {
  if (!value) return [...fallback];
  const items = value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 ? items : [...fallback];
}

function parseIntEnv(
  name: string,
  fallback: number,
): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseClampedIntEnv(
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export interface AuthServiceConfig {
  /** Node env: development | test | production. */
  nodeEnv: string;
  /** Port the HTTP server listens on. */
  port: number;
  /** Host the HTTP server binds to (0.0.0.0 in containers). */
  host: string;
  /** Better Auth secret. Required in production; dev/test fall back with a warning. */
  secret: string;
  /** Postgres DSN for the dedicated `ecomate_auth` database. */
  authDbUrl: string;
  /** Public origin of the auth service (e.g. https://auth.em.commercians.com). */
  publicUrl: string;
  /** Internal origin the backends call (e.g. http://auth:4200). */
  internalUrl: string;
  /** Hosts Better Auth accepts as the request host (baseURL.allowedHosts). */
  allowedHosts: string[];
  /** Protocol Better Auth uses when building callback/reset URLs. */
  baseProtocol: 'http' | 'https';
  /**
   * Hosts trusted as request Origins for mutations. This is the Phase 1
   * config-driven allowlist, kept as the base layer: Phase 3 trusts the
   * UNION of this list and the live platform-registry lookup (verified
   * custom domains + tenant subdomains — see src/tenant-registry.ts
   * and the `trustedOrigins` function in src/auth-options.ts).
   */
  trustedHosts: string[];
  /**
   * Trusted reverse-proxy IPs/CIDR ranges for `advanced.ipAddress`
   * (BA walks the X-Forwarded-For chain right-to-left past these).
   * Empty = trust single-value X-Forwarded-For only (Caddy as the
   * direct edge). Set to the upstream proxy's egress ranges when one
   * fronts Caddy (Cloudflare's published ranges for faah.net) — see
   * README "Rate limiting" / the deploy checklist. Without this, a
   * multi-value forwarded chain resolves to no IP and BA falls back
   * to one shared per-path rate-limit bucket (Phase 1 §5 finding 3).
   */
  trustedProxies: string[];
  /** Max organizations one user may own/be a member of (D12; console-configurable later). */
  organizationLimit: number;
  /** Max members per organization (staff only — customers are never members, D4). */
  membershipLimit: number;
  /** Mail mode: `smtp` sends via the platform auth-mail endpoint; `test` captures the URL instead of sending. */
  mailMode: 'smtp' | 'test';
  /**
   * SMS mode: `live` sends phone-OTP SMS via POST
   * {AUTH_PLATFORM_API_URL}/internal/saas-sms/send (metered per
   * tenant); `test` captures the OTP in-process instead of sending.
   * Default `test` — fail-closed: no real SMS leaves without an
   * explicit `live` (same posture as AUTH_MAIL_MODE).
   */
  smsMode: 'live' | 'test';
  /** Social providers (D9=B). Empty id/secret = disabled (same shape as the backend today). */
  social: {
    google: { clientId: string; clientSecret: string };
    github: { clientId: string; clientSecret: string };
    facebook: { clientId: string; clientSecret: string };
  };
  /** Sign-in account lockout (tenant parity: 4th failed attempt locks 15 min). */
  lockout: { maxFailedAttempts: number; lockoutMinutes: number };
  /** Per-IP sign-in failure block (tenant hijack limiter parity). */
  ipSignIn: { maxFailures: number; windowSeconds: number; blockMinutes: number };
  /** Per-IP MFA-challenge attempt cap (platform /challenge parity: 10/10 min). */
  ipMfaChallenge: { maxAttempts: number; windowSeconds: number };
  /**
   * Shared secret for server-to-server calls from platform-api
   * (`x-platform-service-token`). Null when unset — `/internal/*` then
   * answers 503 on every call (design §6.5: boot refuses to serve
   * internal routes without it; dev/test allow a dev value with a warning).
   */
  internalServiceSecret: string | null;
  /** Base URL of platform-api (org-limit fetch + impersonation callbacks). */
  platformApiUrl: string;
  /** One-time handoff token TTL, seconds (bridge parity, clamped 60–3600). */
  impersonationTtlSeconds: number;
  /**
   * Social-handoff one-time code TTL, seconds (central-redirect OAuth,
   * plan §4.2 step 7): the bridge-to-consume hop is an immediate
   * redirect chain, so 300 s is plenty. Clamped 60–900.
   */
  socialHandoffTtlSeconds: number;
  /** Primary tenant domain for handoff URLs + consume host check. */
  tenantPrimaryDomain: string;
  /**
   * SaaS console hosts that may receive a social-sign-in handoff
   * (validateReturnTo console branch). The console is not a tenant,
   * so the tenant registry can never resolve it — these hosts are an
   * explicit allowlist (bare hostnames, no scheme). Defaults:
   * production console.em.commercians.com (legacy alias
   * saas.em.commercians.com) + staging saas.staging.em.commercians.com. Override with
   * AUTH_CONSOLE_HOSTS (comma-separated).
   */
  consoleHosts: string[];
  /**
   * Q11 kill-switch (design §3): when true, `POST /sign-in/social` rejects
   * a TOTP-enabled user before redirecting to the provider — but only when
   * the request carries `loginHint` with the user's email (the only point
   * the user is identifiable pre-callback). Without a loginHint the
   * callback hook remains the gate. Default false.
   */
  socialTotpStrict: boolean;
  /**
   * OAuth boot retry (roadmap 2026-12-05): bounded attempts + backoff
   * base (ms) for resolving the platform OAuth settings at boot, so a
   * platform-api that loses the compose startup race no longer bakes
   * empty social credentials into the Better Auth instance. Tunable
   * via AUTH_OAUTH_BOOT_RETRY_ATTEMPTS (1–20, default 5) and
   * AUTH_OAUTH_BOOT_RETRY_BASE_MS (0–10000, default 500).
   */
  oauthBootRetryAttempts: number;
  oauthBootRetryBaseDelayMs: number;
  /**
   * Test-only fake generic-OAuth IdP (Q11 tests). Populated ONLY when
   * NODE_ENV=test AND both URLs are set; never in production. The
   * getUserInfo email is driven by src/test-fake-idp.ts.
   */
  fakeIdp: { authorizationUrl: string; tokenUrl: string } | null;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AuthServiceConfig {
  const nodeEnv = env.NODE_ENV || 'development';
  const isProd = nodeEnv === 'production';

  const secret = env.BETTER_AUTH_SECRET;
  if (!secret) {
    if (isProd) {
      throw new Error(
        'BETTER_AUTH_SECRET is required in production. Set it via environment variables.',
      );
    }
    // Dev/test only: a random per-boot secret. Sessions do not survive a
    // restart without a configured secret — by design, never in production.
    // eslint-disable-next-line no-console
    console.warn(
      '[auth-service] BETTER_AUTH_SECRET not set — using a random per-boot secret (dev/test only).',
    );
  }

  const authDbUrl = env.AUTH_DB_URL || '';
  if (!authDbUrl) {
    throw new Error(
      'AUTH_DB_URL is required (Postgres DSN for the dedicated ecomate_auth database).',
    );
  }

  // Production env validation — fail closed (batch2). Staging runs
  // NODE_ENV=production with staging hosts, so strict checks key on
  // DEPLOYMENT_ENV (compose default: staging; production stack MUST
  // set DEPLOYMENT_ENV=production). Unset + NODE_ENV=production is
  // strict (fail closed outside compose). Host allowlists
  // (AUTH_ALLOWED_HOSTS/AUTH_TRUSTED_HOSTS) are NOT checked: listing a
  // staging host there does not point production at staging.
  if (isProd) {
    const deployment = (env.DEPLOYMENT_ENV ?? '').trim().toLowerCase();
    const strict =
      deployment === '' || deployment === 'production' || deployment === 'prod';
    const warnings: string[] = [];
    if (!strict) {
      warnings.push(
        `DEPLOYMENT_ENV=${env.DEPLOYMENT_ENV} with NODE_ENV=production — strict production env checks are OFF. Set DEPLOYMENT_ENV=production on the production stack.`,
      );
    }
    if (!env.OPS_ALERT_EMAIL?.trim()) {
      warnings.push(
        'OPS_ALERT_EMAIL is not set in production — ops alerts will be dropped.',
      );
    }
    // Test-mode traps: AUTH_SMS_MODE defaults to 'test' (OTP captured,
    // never sent) and AUTH_MAIL_MODE=test captures mail. In production
    // either one silently kills OTP delivery while endpoints still
    // answer success (anti-enumeration), so warn loudly at boot.
    if (env.AUTH_SMS_MODE !== 'live') {
      warnings.push(
        'AUTH_SMS_MODE is not "live" in production — phone OTPs are captured, never sent.',
      );
    }
    if (env.AUTH_MAIL_MODE === 'test') {
      warnings.push(
        'AUTH_MAIL_MODE=test in production — emails are captured, never sent.',
      );
    }
    const sentry = (env.SENTRY_DSN ?? '').trim();
    if (!sentry || sentry.includes('placeholder')) {
      warnings.push(
        'SENTRY_DSN is not set in production — errors are only in container logs.',
      );
    }
    for (const warning of warnings) {
      // eslint-disable-next-line no-console
      console.error(`[PROD-ENV WARNING] ${warning}`);
    }

    const errors: string[] = [];
    if (
      secret &&
      /change-in-production|change-me|changeme|placeholder|dev-only|example-secret/i.test(
        secret,
      )
    ) {
      errors.push(
        'BETTER_AUTH_SECRET is set to a known default/placeholder value',
      );
    }
    if (strict) {
      if (!env.INTERNAL_SERVICE_SECRET?.trim()) {
        errors.push('INTERNAL_SERVICE_SECRET is required in production');
      }
      const publicUrl = env.AUTH_PUBLIC_URL?.trim();
      if (!publicUrl) {
        errors.push('AUTH_PUBLIC_URL is required in production');
      } else {
        let host: string | null = null;
        try {
          host = new URL(publicUrl).hostname.toLowerCase();
        } catch {
          errors.push('AUTH_PUBLIC_URL is not a valid URL');
        }
        if (
          host &&
          (host === 'localhost' ||
            host === '127.0.0.1' ||
            host.split('.').includes('staging'))
        ) {
          errors.push(
            `AUTH_PUBLIC_URL points at a localhost/staging host (${host}) in production`,
          );
        }
      }
      const primaryDomain = env.AUTH_TENANT_PRIMARY_DOMAIN?.trim().toLowerCase();
      if (
        primaryDomain &&
        (primaryDomain === 'localhost' ||
          primaryDomain.split('.').includes('staging'))
      ) {
        errors.push(
          'AUTH_TENANT_PRIMARY_DOMAIN is a localhost/staging domain in production',
        );
      }
      try {
        const password = decodeURIComponent(new URL(authDbUrl).password);
        if (password === 'postgres' || password === 'password') {
          errors.push('AUTH_DB_URL uses the default database password');
        }
      } catch {
        errors.push('AUTH_DB_URL is not a valid URL');
      }
    }
    if (errors.length > 0) {
      throw new Error(
        `Production environment validation failed:\n- ${errors.join('\n- ')}`,
      );
    }
  }

  const secretValue = secret || `dev-only-${randomUUID()}`;
  const baseProtocol =
    env.AUTH_BASE_PROTOCOL === 'http' ? 'http' : 'https';

  const internalServiceSecret = env.INTERNAL_SERVICE_SECRET || null;
  if (!internalServiceSecret) {
    // eslint-disable-next-line no-console
    console.warn(
      '[auth-service] INTERNAL_SERVICE_SECRET is not set — /internal/* answers 503 (dev/test only; required in production).',
    );
  }

  const fakeIdp =
    nodeEnv === 'test' &&
    env.AUTH_FAKE_IDP_AUTHORIZATION_URL &&
    env.AUTH_FAKE_IDP_TOKEN_URL
      ? {
          authorizationUrl: env.AUTH_FAKE_IDP_AUTHORIZATION_URL,
          tokenUrl: env.AUTH_FAKE_IDP_TOKEN_URL,
        }
      : null;

  return {
    nodeEnv,
    port: parseIntEnv('AUTH_PORT', 4200),
    host: env.AUTH_HOST || '0.0.0.0',
    secret: secretValue,
    authDbUrl,
    publicUrl:
      env.AUTH_PUBLIC_URL || `http://localhost:${parseIntEnv('AUTH_PORT', 4200)}`,
    internalUrl:
      env.AUTH_INTERNAL_URL || `http://localhost:${parseIntEnv('AUTH_PORT', 4200)}`,
    allowedHosts: splitList(env.AUTH_ALLOWED_HOSTS, DEFAULT_ALLOWED_HOSTS),
    baseProtocol,
    trustedHosts: splitList(env.AUTH_TRUSTED_HOSTS, DEFAULT_TRUSTED_HOSTS),
    trustedProxies: splitList(env.AUTH_TRUSTED_PROXIES, []),
    organizationLimit: parseIntEnv('AUTH_ORG_LIMIT', 5),
    membershipLimit: parseIntEnv('AUTH_MEMBERSHIP_LIMIT', 100),
    mailMode: env.AUTH_MAIL_MODE === 'test' ? 'test' : 'smtp',
    smsMode: env.AUTH_SMS_MODE === 'live' ? 'live' : 'test',
    social: {
      google: {
        clientId: env.AUTH_GOOGLE_ID || '',
        clientSecret: env.AUTH_GOOGLE_SECRET || '',
      },
      github: {
        clientId: env.AUTH_GITHUB_ID || '',
        clientSecret: env.AUTH_GITHUB_SECRET || '',
      },
      facebook: {
        clientId: env.AUTH_FACEBOOK_ID || '',
        clientSecret: env.AUTH_FACEBOOK_SECRET || '',
      },
    },
    lockout: {
      maxFailedAttempts: parseIntEnv('AUTH_LOCKOUT_MAX_ATTEMPTS', 4),
      lockoutMinutes: parseIntEnv('AUTH_LOCKOUT_MINUTES', 15),
    },
    ipSignIn: {
      maxFailures: parseIntEnv('AUTH_IP_SIGNIN_MAX_FAILURES', 10),
      windowSeconds: parseIntEnv('AUTH_IP_SIGNIN_WINDOW_SECONDS', 60),
      blockMinutes: parseIntEnv('AUTH_IP_SIGNIN_BLOCK_MINUTES', 15),
    },
    ipMfaChallenge: {
      maxAttempts: parseIntEnv('AUTH_IP_MFA_MAX_ATTEMPTS', 10),
      windowSeconds: parseIntEnv('AUTH_IP_MFA_WINDOW_SECONDS', 600),
    },
    internalServiceSecret,
    platformApiUrl: env.AUTH_PLATFORM_API_URL || '',
    impersonationTtlSeconds: parseClampedIntEnv(
      'IMPERSONATION_TTL_SECONDS',
      900,
      60,
      3600,
    ),
    socialHandoffTtlSeconds: parseClampedIntEnv(
      'SOCIAL_HANDOFF_TTL_SECONDS',
      300,
      60,
      900,
    ),
    // The tenant base domain ("<slug>.<this>") — NEVER a hardcoded
    // default: staging is `staging.faah.net`, production `faah.net`, and
    // a wrong value builds NXDOMAIN handoff URLs (live bug 2026-12-04:
    // impersonation opened `features-test-store.faah.net` — the `staging`
    // segment dropped). Empty = derive from the live platform registry
    // snapshot at request time (impersonation-issue / consume), which
    // carries the console-configured primaryDomain.
    tenantPrimaryDomain:
      env.AUTH_TENANT_PRIMARY_DOMAIN?.trim().toLowerCase() || '',
    consoleHosts: splitList(env.AUTH_CONSOLE_HOSTS, [
      'console.em.commercians.com',
      'saas.em.commercians.com',
      'saas.staging.em.commercians.com',
    ]),
    socialTotpStrict: env.AUTH_SOCIAL_TOTP_STRICT === 'true',
    oauthBootRetryAttempts: parseClampedIntEnv(
      'AUTH_OAUTH_BOOT_RETRY_ATTEMPTS',
      5,
      1,
      20,
    ),
    oauthBootRetryBaseDelayMs: parseClampedIntEnv(
      'AUTH_OAUTH_BOOT_RETRY_BASE_MS',
      500,
      0,
      10_000,
    ),
    fakeIdp,
  };
}
