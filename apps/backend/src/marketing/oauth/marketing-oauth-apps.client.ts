/**
 * Platform marketing-OAuth app config (Meta / Google Ads / TikTok).
 *
 * Source of truth is the CONSOLE (EcoMate console → Settings → Marketing
 * attribution), stored encrypted in platform-api and fetched from its
 * service-token-guarded internal endpoint with a 60 s cache — same
 * pattern as ChannelAppsClient (inbox) and ShopifyOAuthAppClient.
 *
 * Boss rule (2026-12-09): each platform is independently
 * enable/disable-able and config-gated — an unconfigured or disabled
 * platform fails closed ("not configured") and is hidden by the UI via
 * the availability endpoint; it never produces a fabricated connect URL
 * and never falls back to env vars or another platform's credentials.
 * Secrets are never logged and never returned to a tenant.
 *
 * Contract (platform slice, reconciled 2026-12-09):
 * `GET /internal/settings/marketing-attribution-apps` returns
 * `{ meta, google, tiktok, stored }` — meta/google/tiktok keys and
 * `appSecret` field names are mapped to the internal facebook/
 * google_ads shapes in parseMarketingOAuthApps below. Optional
 * configId/authUrl/apiVersion/graphVersion are absent from the
 * console config and default in code.
 */
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import type { MarketingOAuthProvider } from './marketing-oauth-state';
import { correlationHeaders } from '../../common/middleware/correlation-id.middleware';

export interface MetaMarketingAppConfig {
  enabled: boolean;
  appId: string | null;
  appSecret: string | null;
  /** Facebook Login for Business configuration id (optional but recommended). */
  configId: string | null;
  graphVersion: string | null;
}
export interface GoogleMarketingAppConfig {
  enabled: boolean;
  clientId: string | null;
  clientSecret: string | null;
  /** Google Ads developer token (manager-account API Center, approval-gated). */
  developerToken: string | null;
  /** Optional manager (MCC) customer id used as login-customer-id. */
  loginCustomerId: string | null;
  apiVersion: string | null;
}
export interface TikTokMarketingAppConfig {
  enabled: boolean;
  appId: string | null;
  secret: string | null;
  /** Advertiser authorization URL copied from TikTok My Apps (optional). */
  authUrl: string | null;
}
export interface MarketingOAuthApps {
  stored: boolean;
  facebook: MetaMarketingAppConfig;
  google_ads: GoogleMarketingAppConfig;
  tiktok: TikTokMarketingAppConfig;
}

export const DEFAULT_META_GRAPH_VERSION = 'v23.0';
export const DEFAULT_GOOGLE_ADS_API_VERSION = 'v21';

const EMPTY: MarketingOAuthApps = {
  stored: false,
  facebook: {
    enabled: false,
    appId: null,
    appSecret: null,
    configId: null,
    graphVersion: null,
  },
  google_ads: {
    enabled: false,
    clientId: null,
    clientSecret: null,
    developerToken: null,
    loginCustomerId: null,
    apiVersion: null,
  },
  tiktok: { enabled: false, appId: null, secret: null, authUrl: null },
};

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}
function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}

export function parseMarketingOAuthApps(body: unknown): MarketingOAuthApps {
  const row = rec(body);
  const meta = rec(row['facebook'] ?? row['meta']);
  const google = rec(row['google_ads'] ?? row['google']);
  const tiktok = rec(row['tiktok']);
  return {
    stored: row['stored'] === true,
    facebook: {
      enabled: meta['enabled'] === true,
      appId: str(meta['appId']),
      appSecret: str(meta['appSecret']),
      configId: str(meta['configId']),
      graphVersion: str(meta['graphVersion']),
    },
    google_ads: {
      enabled: google['enabled'] === true,
      clientId: str(google['clientId']),
      clientSecret: str(google['clientSecret']),
      developerToken: str(google['developerToken']),
      loginCustomerId: str(google['loginCustomerId'])?.replace(/-/g, '') ?? null,
      apiVersion: str(google['apiVersion']),
    },
    tiktok: {
      enabled: tiktok['enabled'] === true,
      appId: str(tiktok['appId']),
      secret: str(tiktok['secret'] ?? tiktok['appSecret']),
      authUrl: str(tiktok['authUrl']),
    },
  };
}

/** Per-provider readiness — independent by design (Boss 2026-12-09). */
export function marketingProviderConfigured(
  apps: MarketingOAuthApps,
  provider: MarketingOAuthProvider,
): boolean {
  switch (provider) {
    case 'facebook':
      return Boolean(
        apps.facebook.enabled && apps.facebook.appId && apps.facebook.appSecret,
      );
    case 'google_ads':
      return Boolean(
        apps.google_ads.enabled &&
          apps.google_ads.clientId &&
          apps.google_ads.clientSecret &&
          apps.google_ads.developerToken,
      );
    case 'tiktok': {
      if (!apps.tiktok.enabled || !apps.tiktok.appId || !apps.tiktok.secret) {
        return false;
      }
      if (!apps.tiktok.authUrl) return true;
      try {
        return new URL(apps.tiktok.authUrl).protocol === 'https:';
      } catch {
        return false;
      }
    }
  }
}

export function metaGraphVersion(apps: MarketingOAuthApps): string {
  const v = apps.facebook.graphVersion ?? DEFAULT_META_GRAPH_VERSION;
  return /^v\d+\.\d+$/.test(v) ? v : DEFAULT_META_GRAPH_VERSION;
}
export function googleAdsApiVersion(apps: MarketingOAuthApps): string {
  const v = apps.google_ads.apiVersion ?? DEFAULT_GOOGLE_ADS_API_VERSION;
  return /^v\d+$/.test(v) ? v : DEFAULT_GOOGLE_ADS_API_VERSION;
}

const PROVIDER_LABEL: Record<MarketingOAuthProvider, string> = {
  facebook: 'Meta Ads',
  google_ads: 'Google Ads',
  tiktok: 'TikTok Ads',
};

@Injectable()
export class MarketingOAuthAppsClient {
  private readonly logger = new Logger(MarketingOAuthAppsClient.name);
  private static readonly TTL_MS = 60_000;
  private cached: {
    value: MarketingOAuthApps;
    at: number;
    /** False when the console config could not be read at all. */
    fetched: boolean;
  } | null = null;

  async getApps(): Promise<MarketingOAuthApps> {
    return (await this.getAppsState()).value;
  }

  private async getAppsState(): Promise<{
    value: MarketingOAuthApps;
    fetched: boolean;
  }> {
    const now = Date.now();
    if (this.cached && now - this.cached.at < MarketingOAuthAppsClient.TTL_MS) {
      return this.cached;
    }
    const state = await this.fetchUncached();
    this.cached = { ...state, at: now };
    return state;
  }

  /**
   * Boss 2026-12-09: disabling a provider in the console pauses sync
   * for its already-connected accounts (data/history stay). Paused
   * ONLY on an explicit stored config with enabled=false — a config
   * that was never stored (manual-token tenants) or a platform-api
   * outage must not silently stop existing sync.
   */
  async providerSyncPaused(
    provider: MarketingOAuthProvider,
  ): Promise<boolean> {
    const { value, fetched } = await this.getAppsState();
    if (!fetched || !value.stored) return false;
    return value[provider].enabled !== true;
  }

  /** Fail-closed per provider: disabled/unconfigured → 400, never a dead redirect. */
  async requireProvider(
    provider: MarketingOAuthProvider,
  ): Promise<MarketingOAuthApps> {
    const apps = await this.getApps();
    if (!marketingProviderConfigured(apps, provider)) {
      throw new BadRequestException(
        `${PROVIDER_LABEL[provider]} one-click connect is not configured. Configure it in the EcoMate console (Settings → Marketing attribution), or use manual token connect instead.`,
      );
    }
    return apps;
  }

  /** Availability for UI show/hide — booleans only, never ids/secrets. */
  async availability(): Promise<
    { provider: MarketingOAuthProvider; configured: boolean }[]
  > {
    const apps = await this.getApps();
    return (['facebook', 'google_ads', 'tiktok'] as const).map((provider) => ({
      provider,
      configured: marketingProviderConfigured(apps, provider),
    }));
  }

  private async fetchUncached(): Promise<{
    value: MarketingOAuthApps;
    fetched: boolean;
  }> {
    const base = (process.env.PLATFORM_API_URL || '').replace(/\/+$/, '');
    const secret = process.env.INTERNAL_SERVICE_SECRET || '';
    if (!base || !secret) return { value: EMPTY, fetched: false };
    try {
      const res = await fetch(`${base}/internal/settings/marketing-attribution-apps`, {
        headers: { 'x-platform-service-token': secret, ...correlationHeaders() },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return { value: EMPTY, fetched: false };
      return {
        value: parseMarketingOAuthApps(await res.json().catch(() => null)),
        fetched: true,
      };
    } catch (error) {
      // Platform-api unreachable → all providers unconfigured (fail
      // closed). Never log credentials — none are in this message.
      this.logger.warn(
        `Marketing OAuth console config fetch failed, providers report unconfigured: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { value: EMPTY, fetched: false };
    }
  }
}
