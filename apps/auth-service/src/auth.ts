// Central Better Auth instance (D1=A, D2=A).
//
// One instance, one database (`ecomate_auth`), serving every origin:
// tenant subdomains (*.faah.net / *.ecomate.bd), the console
// (em.commercians.com), and verified custom domains. Sessions stay
// per-origin (D14=A): cookies are host-only, no Domain attribute, no
// cross-subdomain cookies — a user signs in separately on each host.
//
// This module is split as buildAuthOptions(deps) so the schema generator
// (`npx auth generate`) can reuse the exact options with a scratch adapter
// without importing the production Prisma client (see prisma/README note in
// the service README).
import { betterAuth } from 'better-auth';
import { prismaAdapter } from 'better-auth/adapters/prisma';
import { buildAuthOptions } from './auth-options.js';
import type { AuthServiceConfig } from './config.js';
import { getPrisma } from './prisma.js';
import { createMailer } from './mailer.js';
import { createSmsSender } from './sms-sender.js';
import { createTenantRegistry } from './tenant-registry.js';
import { getOAuthSettings } from './oauth-settings-loader.js';

export async function createAuth(config: AuthServiceConfig) {
  const prisma = getPrisma(config);
  const mailer = createMailer(config);
  // Live platform tenant registry (Phase 3): null when the platform-api
  // is not reachable from this service — trustedOrigins and the consume
  // host check then keep their Phase 1 behaviour. The SAME allowedHosts
  // array reference is handed to both the registry and Better Auth
  // (buildAuthOptions passes config.allowedHosts through verbatim), so
  // the registry's in-place sync is visible to BA's per-request
  // baseURL resolution — see src/tenant-registry.ts.
  const registry = createTenantRegistry({
    platformApiUrl: config.platformApiUrl,
    internalSecret: config.internalServiceSecret,
    allowedHosts: config.allowedHosts,
  });
  // Phone-OTP SMS sender (SMS gateway phase): same registry + prisma
  // the options builder already receives; the sender gates on tenant
  // (Origin) + user + membership before spending an SMS (see
  // src/sms-sender.ts header).
  const smsSender = createSmsSender({ config, prisma, registry });
  // Platform OAuth provider settings (console OAuth settings UI,
  // 2026-11-30): resolve the stored settings over the env fallback
  // (config.social) once at boot, and hand the RESOLVED credentials to
  // Better Auth. BA holds provider config in the auth instance, so a
  // settings change needs an auth-service restart to take effect. Env
  // wins per provider when both its id and secret are set; a stored
  // `enabled: false` disables the provider even with env present (see
  // src/oauth-settings-loader.ts — the export is getOAuthSettings and
  // its token option is `internalSecret`).
  const social = await getOAuthSettings({
    platformApiUrl: config.platformApiUrl,
    internalSecret: config.internalServiceSecret,
    env: config.social,
  });
  const auth = betterAuth(
    buildAuthOptions({
      config: { ...config, social },
      database: prismaAdapter(prisma, { provider: 'postgresql' }),
      mailer,
      smsSender,
      prisma,
      registry,
    }),
  );
  return { auth, prisma, mailer, smsSender, config, registry };
}
