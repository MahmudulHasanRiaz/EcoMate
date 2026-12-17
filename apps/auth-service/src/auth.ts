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
//
// OAuth settings convergence (roadmap 2026-12-05): the platform OAuth
// settings are resolved at boot WITH bounded retry/backoff, and a
// background refresher REBUILDS the Better Auth instance whenever the
// resolved credentials change — BA memoizes its context (social
// provider configs are evaluated once at context creation), so without
// the rebuild a boot before platform-api left OAuth empty until a
// manual restart. The returned `auth` is a forwarding proxy over the
// live instance, so server.ts keeps one reference for the process
// lifetime and every swap is invisible to callers.
import { betterAuth } from 'better-auth';
import { buildAuthOptions } from './auth-options.js';
import { selectAuthDatabaseAdapter } from './database/adapter-seam.js';
import { AuthDrizzleDb } from './database/auth-db.js';
import {
  AUTH_DRIZZLE_CLOSURES,
  readAuthDrizzleFlags,
  snapshotAuthDrizzleEnv,
} from './database/flags.js';
import type { ServiceTableDeps } from './database/service-tables.js';
import { logger } from './logger.js';
import type { AuthServiceConfig } from './config.js';
import { getPrisma } from './prisma.js';
import { createMailer } from './mailer.js';
import { createSmsSender } from './sms-sender.js';
import { createTenantRegistry } from './tenant-registry.js';
import {
  getOAuthSettingsWithRetry,
  type OAuthSettingsResolved,
} from './oauth-settings-loader.js';
import {
  startOAuthSettingsRefresher,
  type OAuthSettingsRefresher,
} from './oauth-settings-refresher.js';

/** The live Better Auth instance (betterAuth() return shape). */
type AuthInstance = ReturnType<typeof betterAuth>;

export async function createAuth(config: AuthServiceConfig): Promise<{
  auth: AuthInstance;
  prisma: ReturnType<typeof getPrisma>;
  mailer: ReturnType<typeof createMailer>;
  smsSender: ReturnType<typeof createSmsSender>;
  config: AuthServiceConfig;
  registry: ReturnType<typeof createTenantRegistry>;
  oauthRefresher: OAuthSettingsRefresher;
  /** Scoped Drizzle pool facade; null while every closure flag is OFF. */
  authDb: AuthDrizzleDb | null;
  /** Boot-snapshot deps for the service-table closures (packet 33 D). */
  serviceTables: ServiceTableDeps;
}> {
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
  // Platform OAuth provider settings (console OAuth settings UI):
  // resolve the stored settings over the env fallback (config.social)
  // WITH bounded retry/backoff — compose starts auth-service and
  // platform-api together, and the old single 3 s attempt baked empty
  // provider credentials into the instance whenever platform-api lost
  // the race. Env wins per provider when both its id and secret are
  // set; a stored `enabled: false` disables the provider even with env
  // present (see src/oauth-settings-loader.ts).
  const social = await getOAuthSettingsWithRetry(
    {
      platformApiUrl: config.platformApiUrl,
      internalSecret: config.internalServiceSecret,
      env: config.social,
    },
    {
      attempts: config.oauthBootRetryAttempts,
      baseDelayMs: config.oauthBootRetryBaseDelayMs,
    },
  );

  // Drizzle dual-path (packet 32 batch C closure `auth.adapter`;
  // packet 33 batch D service-table closures auth.social-handoff /
  // auth.impersonation-handoff / auth.login-lockout; every flag OFF
  // by default): flags are snapshotted ONCE per process into a
  // frozen env so OAuth-refresher rebuilds can never split BA ops
  // or service-table writes across paths; flipping is env change +
  // restart (rollback = flag off + restart, same tables/rows/ids,
  // sessions survive — staging proof owed before any production
  // flip, DEC-4/DEC-18).
  // All OFF: authDb stays null, the seam returns the exact Prisma
  // adapter, service closures issue the exact Prisma delegates,
  // and no Drizzle pool is created (0 new connections). Any closure
  // ON: AuthDrizzleDb is constructed here but its pool stays lazy
  // until first query; closures left OFF stay on Prisma, so each
  // flips/rolls back alone. Remaining direct Prisma delegates are
  // unaffected either way.
  const drizzleFlags = readAuthDrizzleFlags();
  const drizzleAdapterOn = drizzleFlags.closures['auth.adapter'];
  const anyDrizzleOn = AUTH_DRIZZLE_CLOSURES.some(
    (name) => drizzleFlags.closures[name],
  );
  const drizzleEnv = snapshotAuthDrizzleEnv(drizzleFlags);
  const authDb = anyDrizzleOn
    ? new AuthDrizzleDb({
        connectionString: config.authDbUrl,
        // Frozen master flag + the operator's pool ceiling, read
        // once here; later env mutation cannot re-gate the pool.
        env: {
          ...drizzleEnv,
          ...(process.env.AUTH_DRIZZLE_POOL_MAX
            ? { AUTH_DRIZZLE_POOL_MAX: process.env.AUTH_DRIZZLE_POOL_MAX }
            : {}),
        },
      })
    : null;
  const serviceTables: ServiceTableDeps = {
    prisma,
    authDb,
    env: drizzleEnv,
  };
  logger.info('auth.database.adapter', {
    adapter: drizzleAdapterOn ? 'drizzle' : 'prisma',
    closures: drizzleFlags.closures,
  });

  const buildInstance = (socialResolved: OAuthSettingsResolved) =>
    betterAuth(
      buildAuthOptions({
        config: { ...config, social: socialResolved },
        database: selectAuthDatabaseAdapter({
          prisma,
          authDb,
          env: drizzleEnv,
        }),
        mailer,
        smsSender,
        prisma,
        registry,
        serviceTables,
      }),
    );

  // Swappable holder + forwarding proxy: server.ts captures `auth`
  // once; every property access (auth.handler, auth.api, …) resolves
  // against the CURRENT instance, so the refresher's swap is invisible
  // to callers and in-flight requests finish on the instance they
  // started with.
  const holder: { current: AuthInstance } = {
    current: buildInstance(social),
  };
  const auth: AuthInstance = new Proxy({} as AuthInstance, {
    get(_target, prop) {
      const value = Reflect.get(holder.current as object, prop);
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(holder.current)
        : value;
    },
    set(_target, prop, value) {
      (holder.current as Record<string | symbol, unknown>)[prop] = value;
      return true;
    },
  });

  // Runtime convergence: rebuild + swap when the platform settings
  // change (booted-before-platform-api, console settings edits).
  const oauthRefresher = startOAuthSettingsRefresher({
    config,
    buildInstance,
    holder,
    initialSocial: social,
  });

  return { auth, prisma, mailer, smsSender, config, registry, oauthRefresher, authDb, serviceTables };
}
