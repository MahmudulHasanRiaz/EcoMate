// OAuth settings refresher — the runtime half of the social sign-in fix
// (roadmap 2026-12-05). Boot-time resolution is only half the story:
// Better Auth holds the resolved provider credentials IN the auth
// instance (the context is built once and memoized — function provider
// configs are evaluated once, verified against BA 1.7.28's
// create-context.mjs), so a service that booted before platform-api
// kept empty credentials until a manual restart.
//
// This refresher force-fetches the platform OAuth settings every
// window and REBUILDS the Better Auth instance when the resolved
// credentials differ, swapping it into the holder the server
// dispatches through (createAuth hands out a forwarding proxy as
// `auth`, so server.ts keeps a single reference for the process
// lifetime). Provider sign-in therefore converges without a restart —
// and console OAuth settings changes take effect without one too.
//
// Safety: never throws (the running instance stands on any error),
// never rebuilds while a rebuild is in flight, never logs credentials
// (only which providers have a client id), and the interval timer is
// unref'd so it never holds the process open.
import { logger } from './logger.js';
import type { AuthServiceConfig } from './config.js';
import {
  getOAuthSettings,
  OAUTH_PROVIDERS,
  type OAuthSettingsResolved,
} from './oauth-settings-loader.js';

/** The shape createAuth hands around — generic; the refresher never
 * touches the instance beyond swapping it (the caller owns the type). */
export interface OAuthSettingsRefresherOptions<TInstance> {
  config: AuthServiceConfig;
  /** Rebuild the BA instance from a resolved social config. */
  buildInstance: (social: OAuthSettingsResolved) => TInstance;
  /** The holder the server dispatches through — swapped in place. */
  holder: { current: TInstance };
  /** The social config the current instance was built with. */
  initialSocial: OAuthSettingsResolved;
  /** Test seam: fixed interval; env override otherwise; 60 s default. */
  intervalMs?: number;
}

export interface OAuthSettingsRefresher {
  stop(): void;
  /** One forced fetch + rebuild-if-changed. Exposed for tests. */
  tick(): Promise<{ rebuilt: boolean; reason?: string }>;
}

const DEFAULT_REFRESH_MS = 60_000;

function socialFingerprint(social: OAuthSettingsResolved): string {
  // Credentials are never logged — the fingerprint only compares.
  return JSON.stringify(
    OAUTH_PROVIDERS.map((provider) => [
      provider,
      social[provider]?.clientId ?? '',
      social[provider]?.clientSecret ?? '',
    ]),
  );
}

export function startOAuthSettingsRefresher<TInstance>(
  opts: OAuthSettingsRefresherOptions<TInstance>,
): OAuthSettingsRefresher {
  const { config, buildInstance, holder } = opts;
  const envInterval = Number(process.env.AUTH_OAUTH_SETTINGS_REFRESH_MS ?? 0);
  const intervalMs = Math.max(
    250,
    opts.intervalMs ?? (Number.isFinite(envInterval) && envInterval > 0 ? envInterval : DEFAULT_REFRESH_MS),
  );
  let lastBuiltSocial = opts.initialSocial;
  let ticking = false;

  async function tick(): Promise<{ rebuilt: boolean; reason?: string }> {
    if (ticking) return { rebuilt: false, reason: 'already-running' };
    ticking = true;
    try {
      const fresh = await getOAuthSettings({
        platformApiUrl: config.platformApiUrl,
        internalSecret: config.internalServiceSecret,
        env: config.social,
        force: true,
      });
      if (socialFingerprint(fresh) === socialFingerprint(lastBuiltSocial)) {
        return { rebuilt: false, reason: 'unchanged' };
      }
      const next = buildInstance(fresh);
      holder.current = next;
      lastBuiltSocial = fresh;
      logger.info('auth.oauth_settings.instance_rebuilt', {
        providers: OAUTH_PROVIDERS.map((provider) => ({
          provider,
          configured: Boolean(fresh[provider]?.clientId),
        })),
      });
      return { rebuilt: true };
    } catch (err) {
      // The running instance stands — a failed refresh must never take
      // sign-in down.
      logger.warn('auth.oauth_settings.refresh_error', {
        error: err instanceof Error ? err.message : String(err),
      });
      return { rebuilt: false, reason: 'error' };
    } finally {
      ticking = false;
    }
  }

  const timer = setInterval(() => void tick(), intervalMs);
  // Never hold the process open for the refresher.
  timer.unref?.();

  return {
    stop: () => clearInterval(timer),
    tick,
  };
}
