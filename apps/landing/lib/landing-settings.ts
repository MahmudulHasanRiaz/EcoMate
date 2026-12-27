/**
 * Public landing settings (Batch 1, items 2 + 5): the default locale a
 * first-time visitor sees and the search-engine indexing flag, served by
 * GET /public/landing-settings. Server-side fetch, never throws — an
 * unreachable API yields the defaults (English, indexing OFF:
 * fail-closed), never a failed page. SEO_INDEXING_ENABLED, when set to
 * 'true'/'false' in this process's env, wins over the API value. Tagged 'landing-settings' so the cache purge revalidates
 * it immediately.
 *
 * The endpoint also serves the UI-managed landing origin + tenant base
 * domain (domain configurability): the landing derives its canonical
 * URLs and tenant sign-in links from them at RUNTIME instead of the
 * build-time NEXT_PUBLIC_PRIMARY_DOMAIN. The env var remains the
 * fail-soft fallback when the API is down or predates the fields.
 */
import type { Locale } from './landingTypes';

export interface LandingSettings {
  defaultLocale: Locale;
  seoIndexingEnabled: boolean;
  /** Full landing origin (canonical URLs, robots, sitemap). */
  landingUrl: string;
  /** Tenant base domain (`{slug}.{tenantDomain}` sign-in links). */
  tenantDomain: string;
}

const HOSTNAME_RE =
  /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

/**
 * Validate a fallback tenant domain (env var or API value): a bare
 * public hostname only — no scheme, path, port, credentials, or
 * localhost. Anything else falls back to the built-in domain, so a
 * mis-set NEXT_PUBLIC_PRIMARY_DOMAIN can never poison canonical URLs
 * or tenant sign-in links.
 */
export function validatedTenantDomain(
  value: string | null | undefined,
): string | null {
  const host = (value ?? '').trim().toLowerCase();
  if (
    !HOSTNAME_RE.test(host) ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return null;
  }
  return host;
}

function defaultTenantDomain(): string {
  return validatedTenantDomain(process.env.NEXT_PUBLIC_TENANT_DOMAIN) ?? '';
}

function defaultLandingUrl(): string {
  const configured = (process.env.NEXT_PUBLIC_LANDING_URL ?? '')
    .trim()
    .replace(/\/+$/, '');
  return isValidHttpUrl(configured) ? configured : '';
}

/**
 * Explicit env override: 'false'/'0' forces indexing off (staging),
 * 'true'/'1' forces it on; anything else = no override. This process
 * must honour the env itself — relying on the platform API to fold it
 * in meant an unreachable API silently re-enabled indexing.
 */
export function seoIndexingEnvOverride(): boolean | null {
  const raw = (process.env.SEO_INDEXING_ENABLED ?? '').trim().toLowerCase();
  if (raw === 'false' || raw === '0') return false;
  if (raw === 'true' || raw === '1') return true;
  return null;
}

export const DEFAULT_LANDING_SETTINGS: LandingSettings = {
  defaultLocale: 'en',
  // Fail-closed: only an explicit true (env or console/API) indexes.
  seoIndexingEnabled: false,
  landingUrl: defaultLandingUrl(),
  tenantDomain: defaultTenantDomain(),
};

function platformApiBase(): string {
  const configured = (
    process.env.PLATFORM_API_URL || 'http://localhost:4100/api'
  ).replace(/\/+$/, '');
  return configured.endsWith('/api') ? configured : `${configured}/api`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function withEnvOverride(settings: LandingSettings): LandingSettings {
  const override = seoIndexingEnvOverride();
  return override === null
    ? settings
    : { ...settings, seoIndexingEnabled: override };
}

export async function fetchLandingSettings(): Promise<LandingSettings> {
  try {
    const response = await fetch(
      `${platformApiBase()}/public/landing-settings`,
      {
        next: { revalidate: 300, tags: ['landing-settings'] },
        signal: AbortSignal.timeout(5_000),
      },
    );
    if (!response.ok) return withEnvOverride(DEFAULT_LANDING_SETTINGS);
    const data: unknown = await response.json();
    if (!isRecord(data)) return withEnvOverride(DEFAULT_LANDING_SETTINGS);
    const landingUrl =
      typeof data.landingUrl === 'string' &&
      isValidHttpUrl(data.landingUrl.trim())
        ? data.landingUrl.trim().replace(/\/+$/, '')
        : DEFAULT_LANDING_SETTINGS.landingUrl;
    const tenantDomain =
      (typeof data.tenantDomain === 'string'
        ? validatedTenantDomain(data.tenantDomain)
        : null) ?? DEFAULT_LANDING_SETTINGS.tenantDomain;
    return withEnvOverride({
      defaultLocale:
        data.defaultLocale === 'en' || data.defaultLocale === 'bn'
          ? data.defaultLocale
          : 'en',
      // Missing/malformed flag = OFF (fail-closed), never historic ON.
      seoIndexingEnabled:
        typeof data.seoIndexingEnabled === 'boolean'
          ? data.seoIndexingEnabled
          : false,
      landingUrl,
      tenantDomain,
    });
  } catch {
    return withEnvOverride(DEFAULT_LANDING_SETTINGS);
  }
}
