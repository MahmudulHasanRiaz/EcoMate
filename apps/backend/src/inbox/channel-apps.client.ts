/**
 * Platform channel-app config for Unified Inbox (Messenger, Instagram,
 * WhatsApp, TikTok). Source of truth is the CONSOLE (Settings → Inbox
 * Channels), stored encrypted in platform-api and fetched from its
 * service-token-guarded internal endpoint with a 60 s cache — same
 * pattern as ShopifyOAuthAppClient. No env fallback: Boss rule is
 * console config only, and an unconfigured channel fails closed with
 * an honest "not configured" state, never a fabricated connect URL.
 */
import { Injectable, Logger } from '@nestjs/common';
import { correlationHeaders } from '../common/middleware/correlation-id.middleware';

export interface MetaAppConfig {
  enabled: boolean;
  appId: string | null;
  appSecret: string | null;
  configId: string | null;
  verifyToken: string | null;
  graphVersion: string | null;
}
export interface WhatsAppAppConfig {
  enabled: boolean;
  configId: string | null;
}
export interface TikTokAppConfig {
  enabled: boolean;
  clientId: string | null;
  clientSecret: string | null;
  authUrl: string | null;
}
export interface InboxChannelApps {
  stored: boolean;
  meta: MetaAppConfig;
  whatsapp: WhatsAppAppConfig;
  tiktok: TikTokAppConfig;
}

export const DEFAULT_GRAPH_VERSION = 'v23.0';

const EMPTY: InboxChannelApps = {
  stored: false,
  meta: {
    enabled: false,
    appId: null,
    appSecret: null,
    configId: null,
    verifyToken: null,
    graphVersion: null,
  },
  whatsapp: { enabled: false, configId: null },
  tiktok: { enabled: false, clientId: null, clientSecret: null, authUrl: null },
};

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}
function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}

export function parseInboxChannelApps(body: unknown): InboxChannelApps {
  const row = rec(body);
  const meta = rec(row['meta']);
  const whatsapp = rec(row['whatsapp']);
  const tiktok = rec(row['tiktok']);
  return {
    stored: row['stored'] === true,
    meta: {
      enabled: meta['enabled'] === true,
      appId: str(meta['appId']),
      appSecret: str(meta['appSecret']),
      configId: str(meta['configId']),
      verifyToken: str(meta['verifyToken']),
      graphVersion: str(meta['graphVersion']),
    },
    whatsapp: {
      enabled: whatsapp['enabled'] === true,
      configId: str(whatsapp['configId']),
    },
    tiktok: {
      enabled: tiktok['enabled'] === true,
      clientId: str(tiktok['clientId']),
      clientSecret: str(tiktok['clientSecret']),
      authUrl: str(tiktok['authUrl']),
    },
  };
}

/** Meta app usable for Messenger/Instagram connect + webhooks. */
export function metaConfigured(apps: InboxChannelApps): boolean {
  return Boolean(
    apps.meta.enabled &&
      apps.meta.appId &&
      apps.meta.appSecret &&
      apps.meta.configId &&
      apps.meta.verifyToken &&
      apps.meta.graphVersion &&
      /^v\d+\.\d+$/.test(apps.meta.graphVersion),
  );
}
/** WhatsApp Embedded Signup also needs its Login-for-Business config. */
export function whatsappConfigured(apps: InboxChannelApps): boolean {
  return Boolean(metaConfigured(apps) && apps.whatsapp.enabled && apps.whatsapp.configId);
}
export function tiktokConfigured(apps: InboxChannelApps): boolean {
  if (
    !apps.tiktok.enabled ||
    !apps.tiktok.clientId ||
    !apps.tiktok.clientSecret ||
    !apps.tiktok.authUrl
  )
    return false;
  try {
    return new URL(apps.tiktok.authUrl).protocol === 'https:';
  } catch {
    return false;
  }
}
export function graphVersion(apps: InboxChannelApps): string {
  const v = apps.meta.graphVersion ?? DEFAULT_GRAPH_VERSION;
  return /^v\d+\.\d+$/.test(v) ? v : DEFAULT_GRAPH_VERSION;
}

@Injectable()
export class ChannelAppsClient {
  private readonly logger = new Logger(ChannelAppsClient.name);
  private static readonly TTL_MS = 60_000;
  private cached: { value: InboxChannelApps; at: number } | null = null;
  private inFlight: Promise<InboxChannelApps> | null = null;

  async getApps(): Promise<InboxChannelApps> {
    const now = Date.now();
    if (this.cached && now - this.cached.at < ChannelAppsClient.TTL_MS) {
      return this.cached.value;
    }
    // Share one in-flight fetch (webhook bursts at cache expiry must
    // not stampede platform-api), and NEVER cache a failed fetch:
    // the old code cached EMPTY for the full 60s TTL, so one
    // platform-api blip made every webhook fail signature checks
    // (401, which providers may not retry) for a minute.
    this.inFlight ??= this.fetchUncached()
      .then((value) => {
        if (value) this.cached = { value, at: Date.now() };
        return value ?? EMPTY;
      })
      .finally(() => {
        this.inFlight = null;
      });
    return this.inFlight;
  }

  /** Null = fetch failed (do not cache); EMPTY-shaped config is a real answer. */
  private async fetchUncached(): Promise<InboxChannelApps | null> {
    const base = (process.env.PLATFORM_API_URL || '').replace(/\/+$/, '');
    const secret = process.env.INTERNAL_SERVICE_SECRET || '';
    if (!base || !secret) return null;
    try {
      const res = await fetch(`${base}/internal/settings/inbox-channel-apps`, {
        headers: { 'x-platform-service-token': secret, ...correlationHeaders() },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return null;
      const body = await res.json().catch(() => null);
      return body ? parseInboxChannelApps(body) : null;
    } catch (error) {
      this.logger.warn(
        `Inbox channel-app config fetch failed (fail closed): ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  /** Claim an external account for a tenant (webhook tenant resolution). */
  async claimBinding(input: {
    channel: string;
    externalAccountId: string;
    tenantId: string;
    connectionId: string;
  }): Promise<boolean> {
    return this.bindingCall('POST', '/internal/inbox-bindings/claim', input);
  }

  async releaseBinding(input: {
    channel: string;
    externalAccountId: string;
    tenantId: string;
  }): Promise<boolean> {
    return this.bindingCall('POST', '/internal/inbox-bindings/release', input);
  }

  async resolveBinding(
    channel: string,
    externalAccountId: string,
  ): Promise<{ tenantId: string; connectionId: string } | null> {
    const base = (process.env.PLATFORM_API_URL || '').replace(/\/+$/, '');
    const secret = process.env.INTERNAL_SERVICE_SECRET || '';
    if (!base || !secret) return null;
    try {
      const qs = new URLSearchParams({ channel, externalAccountId });
      const res = await fetch(`${base}/internal/inbox-bindings/resolve?${qs}`, {
        headers: { 'x-platform-service-token': secret, ...correlationHeaders() },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return null;
      const body = rec(await res.json().catch(() => null));
      const tenantId = str(body['tenantId']);
      const connectionId = str(body['connectionId']);
      return tenantId && connectionId ? { tenantId, connectionId } : null;
    } catch {
      return null;
    }
  }

  private async bindingCall(
    method: string,
    path: string,
    input: Record<string, string>,
  ): Promise<boolean> {
    const base = (process.env.PLATFORM_API_URL || '').replace(/\/+$/, '');
    const secret = process.env.INTERNAL_SERVICE_SECRET || '';
    if (!base || !secret) return false;
    try {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: {
          'x-platform-service-token': secret,
          ...correlationHeaders(),
          'content-type': 'application/json',
        },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(5000),
      });
      return res.ok;
    } catch (error) {
      this.logger.warn(
        `Inbox binding ${path} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }
}
