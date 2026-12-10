/**
 * Shopify OAuth app credentials resolution (one-click store connect).
 *
 * Source of truth is the CONSOLE: the platform operator configures the
 * one shared Shopify Partner app in EcoMate console → Settings →
 * OAuth → Shopify, stored encrypted in platform-api. This client
 * fetches it from platform-api's service-token-guarded internal
 * endpoint (60 s cache, so a console change needs no restart).
 *
 * Migration fallback: while NO console row exists (`stored: false`,
 * or platform-api unreachable/unconfigured), the legacy deploy env
 * vars SHOPIFY_OAUTH_CLIENT_ID / SHOPIFY_OAUTH_CLIENT_SECRET are used
 * so a working deploy never breaks mid-migration. Once a console row
 * is saved it is authoritative — a disabled row turns one-click
 * connect OFF even if env vars are still present, and the env vars
 * can then be removed from the stack.
 *
 * Fail closed: no usable credentials anywhere → 400 with an
 * actionable message, never a redirect Shopify would refuse. The
 * secret is never logged or returned to a tenant.
 */
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import type { ShopifyOAuthApp } from './store-oauth-state';
import { correlationHeaders } from '../../common/middleware/correlation-id.middleware';

/** Console-stored Shopify OAuth config (platform-api internal view). */
export interface ConsoleShopifyOAuthConfig {
  stored: boolean;
  enabled: boolean;
  clientId: string | null;
  clientSecret: string | null;
}

const NOT_CONFIGURED =
  'Shopify one-click connect is not configured. Configure the Shopify app in the EcoMate console (Settings → OAuth → Shopify), or use manual Client ID + Secret connect instead.';

/**
 * Pure resolution: console row first (authoritative once saved), env
 * only while no console row exists. Throws fail-closed otherwise.
 */
export function resolveShopifyOAuthAppFrom(
  consoleConfig: ConsoleShopifyOAuthConfig | null,
  env: Record<string, string | undefined> = process.env,
): ShopifyOAuthApp {
  if (consoleConfig?.stored) {
    const clientId = String(consoleConfig.clientId ?? '').trim();
    const clientSecret = String(consoleConfig.clientSecret ?? '').trim();
    if (consoleConfig.enabled && clientId && clientSecret) {
      return { clientId, clientSecret };
    }
    // Saved row is authoritative: disabled/incomplete means OFF, even
    // if legacy env vars are still set.
    throw new BadRequestException(NOT_CONFIGURED);
  }
  const clientId = String(env.SHOPIFY_OAUTH_CLIENT_ID ?? '').trim();
  const clientSecret = String(env.SHOPIFY_OAUTH_CLIENT_SECRET ?? '').trim();
  if (clientId && clientSecret) return { clientId, clientSecret };
  throw new BadRequestException(NOT_CONFIGURED);
}

@Injectable()
export class ShopifyOAuthAppClient {
  private readonly logger = new Logger(ShopifyOAuthAppClient.name);
  private static readonly TTL_MS = 60_000;

  private cached: { value: ConsoleShopifyOAuthConfig | null; at: number } | null =
    null;

  async resolveApp(): Promise<ShopifyOAuthApp> {
    return resolveShopifyOAuthAppFrom(await this.fetchConsoleConfig());
  }

  private async fetchConsoleConfig(): Promise<ConsoleShopifyOAuthConfig | null> {
    const now = Date.now();
    if (
      this.cached &&
      now - this.cached.at < ShopifyOAuthAppClient.TTL_MS
    ) {
      return this.cached.value;
    }
    const value = await this.fetchConsoleConfigUncached();
    this.cached = { value, at: now };
    return value;
  }

  private async fetchConsoleConfigUncached(): Promise<ConsoleShopifyOAuthConfig | null> {
    const base = (process.env.PLATFORM_API_URL || '').replace(/\/+$/, '');
    const secret = process.env.INTERNAL_SERVICE_SECRET || '';
    if (!base || !secret) return null;
    try {
      const res = await fetch(`${base}/internal/settings/shopify-oauth`, {
        headers: { 'x-platform-service-token': secret, ...correlationHeaders() },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return null;
      const body: unknown = await res.json().catch(() => null);
      if (!body || typeof body !== 'object') return null;
      const row = body as Record<string, unknown>;
      return {
        stored: row['stored'] === true,
        enabled: row['enabled'] === true,
        clientId:
          typeof row['clientId'] === 'string' ? row['clientId'] : null,
        clientSecret:
          typeof row['clientSecret'] === 'string'
            ? row['clientSecret']
            : null,
      };
    } catch (error) {
      // Platform-api unreachable: env fallback decides (fail-closed
      // there if env is empty too). Never log credentials — none here.
      this.logger.warn(
        `Shopify OAuth console config fetch failed, using env fallback: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }
}
