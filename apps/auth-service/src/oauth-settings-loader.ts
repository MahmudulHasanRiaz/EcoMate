// Platform OAuth provider settings loader — ONE implementation, two
// call sites (mirrors src/org-limits.ts, the organization-limit loader):
//   1. the boot-time resolution in createAuth (wired 2026-11-30:
//      createAuth awaits getOAuthSettings and passes the resolved
//      social config to buildAuthOptions; Better Auth holds provider
//      config in the auth instance, so a settings change needs an
//      auth-service restart to take effect)
//   2. any future per-request read (same 60 s cache shape).
//
// Resolution order (decided with the console OAuth settings UI):
//   1. Platform setting `oauth` fetched from platform-api
//      GET {AUTH_PLATFORM_API_URL}/internal/settings/oauth,
//      cached in memory for 60 s. On fetch failure / 404 / malformed
//      value: keep the last good value and log a warning.
//   2. Fallback: env AUTH_GOOGLE_ID/SECRET, AUTH_GITHUB_ID/SECRET,
//      AUTH_FACEBOOK_ID/SECRET (config.social) — the values in use
//      today. Env wins per provider when both its id and secret are
//      non-empty (a pair is never split); otherwise the stored setting
//      wins.
//   3. The stored `enabled` toggle is the master switch per provider:
//      a provider explicitly disabled in the setting stays disabled
//      (empty credentials) even when env credentials exist. No stored
//      row at all means "not disabled" — env-only behaviour, same as
//      today.
// A provider with empty clientId/clientSecret is disabled by Better
// Auth itself (empty id/secret = disabled, same shape as the backend
// today) — the loader never invents credentials.
import { logger } from './logger.js';

export const OAUTH_SETTINGS_CACHE_TTL_MS = 60_000;

export type OAuthProviderId = 'google' | 'github' | 'facebook';

export const OAUTH_PROVIDERS: readonly OAuthProviderId[] = [
  'google',
  'github',
  'facebook',
];

/** One provider's credentials (env shape = config.social shape). */
export interface OAuthProviderCredentials {
  clientId: string;
  clientSecret: string;
}

/** Resolved credentials for all three providers. */
export type OAuthSettingsResolved = Record<
  OAuthProviderId,
  OAuthProviderCredentials
>;

export interface OAuthSettingsLoaderOptions {
  platformApiUrl?: string;
  internalSecret?: string | null;
  /** Env credentials (config.social). Defaults to empty = disabled. */
  env?: Partial<Record<OAuthProviderId, OAuthProviderCredentials>>;
  fetchFn?: typeof fetch;
  /**
   * Bypass the 60 s cache and fetch fresh. Used by the boot retry and
   * the background refresher — never by request-time reads.
   */
  force?: boolean;
}

interface StoredOAuthProvider {
  enabled?: unknown;
  clientId?: unknown;
  clientSecret?: unknown;
}

type StoredOAuthSettings = Partial<Record<OAuthProviderId, StoredOAuthProvider>>;

let cachedResolved: OAuthSettingsResolved | null = null;
let cachedAt = 0;

/** Test-only: drop the 60 s settings cache. */
export function __resetOAuthSettingsCache(): void {
  cachedResolved = null;
  cachedAt = 0;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Env-only resolution (no stored row, or the fetch failed). */
function resolveFromEnv(
  env: Partial<Record<OAuthProviderId, OAuthProviderCredentials>>,
): OAuthSettingsResolved {
  const out = {} as OAuthSettingsResolved;
  for (const provider of OAUTH_PROVIDERS) {
    const creds = env[provider];
    out[provider] = {
      clientId: asString(creds?.clientId).trim(),
      clientSecret: asString(creds?.clientSecret).trim(),
    };
  }
  return out;
}

/** Merge one fetched row over the env credentials. */
function mergeStored(
  stored: StoredOAuthSettings,
  env: Partial<Record<OAuthProviderId, OAuthProviderCredentials>>,
): OAuthSettingsResolved {
  const out = {} as OAuthSettingsResolved;
  for (const provider of OAUTH_PROVIDERS) {
    const row = isRecord(stored[provider])
      ? (stored[provider] as StoredOAuthProvider)
      : undefined;
    // No row for this provider: env rules, not disabled.
    if (!row) {
      out[provider] = {
        clientId: asString(env[provider]?.clientId).trim(),
        clientSecret: asString(env[provider]?.clientSecret).trim(),
      };
      continue;
    }
    // Explicitly disabled in the setting: off even with env values.
    if (row.enabled === false) {
      out[provider] = { clientId: '', clientSecret: '' };
      continue;
    }
    const envId = asString(env[provider]?.clientId).trim();
    const envSecret = asString(env[provider]?.clientSecret).trim();
    // Env wins as a pair (id + secret together — never mix an env id
    // with a stored secret); otherwise the stored setting wins.
    if (envId && envSecret) {
      out[provider] = { clientId: envId, clientSecret: envSecret };
    } else {
      out[provider] = {
        clientId: asString(row.clientId).trim(),
        clientSecret: asString(row.clientSecret).trim(),
      };
    }
  }
  return out;
}

/**
 * One platform fetch attempt. Returns null when platform-api is
 * unreachable, answers non-2xx, or the body is not a JSON object — the
 * caller applies the cache/env fallback (never invents credentials).
 */
async function fetchPlatformSettings(
  opts: OAuthSettingsLoaderOptions,
): Promise<OAuthSettingsResolved | null> {
  const platformApiUrl = opts.platformApiUrl || '';
  const internalSecret = opts.internalSecret ?? undefined;
  if (!platformApiUrl || !internalSecret) return null;
  try {
    const fetchFn = opts.fetchFn ?? fetch;
    const res = await fetchFn(
      `${platformApiUrl.replace(/\/$/, '')}/internal/settings/oauth`,
      {
        headers: { 'x-platform-service-token': internalSecret },
        signal: AbortSignal.timeout(3000),
      },
    );
    if (!res.ok) {
      logger.warn('auth.oauth_settings.fetch_failed', {
        status: res.status,
      });
      return null;
    }
    const body: unknown = await res.json();
    if (!isRecord(body)) {
      logger.warn('auth.oauth_settings.malformed', {});
      return null;
    }
    return mergeStored(body as StoredOAuthSettings, opts.env ?? {});
  } catch (err) {
    logger.warn('auth.oauth_settings.fetch_error', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

function storeInCache(resolved: OAuthSettingsResolved): void {
  cachedResolved = resolved;
  cachedAt = Date.now();
}

export async function getOAuthSettings(
  opts: OAuthSettingsLoaderOptions = {},
): Promise<OAuthSettingsResolved> {
  const env = opts.env ?? {};
  const now = Date.now();
  if (
    !opts.force &&
    cachedResolved !== null &&
    now - cachedAt < OAUTH_SETTINGS_CACHE_TTL_MS
  ) {
    return cachedResolved;
  }
  const platformApiUrl = opts.platformApiUrl || '';
  if (!platformApiUrl || !opts.internalSecret) {
    // No platform-api to ask (no URL / secret configured): the env
    // fallback rules. Not an error — the endpoint exists since the
    // console OAuth settings UI landed; this branch only fires when
    // the service is not configured to reach it.
    const resolved = resolveFromEnv(env);
    storeInCache(resolved);
    return resolved;
  }
  const fetched = await fetchPlatformSettings(opts);
  const resolved = fetched ?? (cachedResolved ?? resolveFromEnv(env));
  storeInCache(resolved);
  return resolved;
}

export interface OAuthSettingsRetryOptions {
  /** Total attempts (>= 1). Default 5. */
  attempts?: number;
  /** Backoff base in ms: attempt N waits base * 2^(N-2). Default 500. */
  baseDelayMs?: number;
  /** Injectable delay for tests (default setTimeout). */
  delayFn?: (ms: number) => Promise<void>;
}

/**
 * Boot-time resolution with bounded retry/backoff (roadmap 2026-12-05,
 * social sign-in fix): compose starts auth-service and platform-api
 * together, and a single 3 s attempt baked empty provider credentials
 * into the Better Auth instance whenever platform-api lost the race —
 * OAuth stayed broken until a manual restart. Each attempt is forced
 * (never served from cache); backoff doubles from the base delay.
 *
 * Bounded by design: after the last attempt the service boots with the
 * cache/env fallback anyway (the background refresher converges the
 * instance later — see src/oauth-settings-refresher.ts), so a long
 * platform-api outage delays boot by the retry budget only.
 *
 * A service not configured to reach platform-api (no URL or secret)
 * resolves from env immediately — there is nothing to wait for.
 */
export async function getOAuthSettingsWithRetry(
  opts: OAuthSettingsLoaderOptions = {},
  retry: OAuthSettingsRetryOptions = {},
): Promise<OAuthSettingsResolved> {
  const env = opts.env ?? {};
  const configured = Boolean((opts.platformApiUrl || '') && opts.internalSecret);
  if (!configured) {
    const resolved = resolveFromEnv(env);
    storeInCache(resolved);
    return resolved;
  }
  const attempts = Math.max(1, retry.attempts ?? 5);
  const baseDelayMs = Math.max(0, retry.baseDelayMs ?? 500);
  const delay =
    retry.delayFn ??
    ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt > 1) {
      await delay(baseDelayMs * 2 ** (attempt - 2));
    }
    const fetched = await fetchPlatformSettings(opts);
    if (fetched) {
      storeInCache(fetched);
      return fetched;
    }
  }
  // Exhausted: boot with the last cache or env — never fail startup.
  const fallback = cachedResolved ?? resolveFromEnv(env);
  storeInCache(fallback);
  return fallback;
}
