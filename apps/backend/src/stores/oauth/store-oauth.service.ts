/**
 * One-click store connect (Boss D5 Shopify OAuth + D18 WooCommerce
 * wc-auth).
 *
 * Shopify — standard authorization-code flow, custom install link
 * distribution (Partner Dashboard app, per-store signed link):
 *   authorize → https://{shop}/admin/oauth/authorize → merchant
 *   approves → callback with `code` → code→token exchange (reuses the
 *   provider's token endpoint) → GraphQL `shop` identity check →
 *   store row via StoresService.connect() (the SAME per-provider
 *   gating + platform-claim path as the manual flow — a revoked
 *   provider grant or a full store cap refuses here exactly as it
 *   refuses a manual connect).
 *
 * WooCommerce — Application Authentication Endpoint (`/wc-auth/v1/
 * authorize`, since WC 2.4): EcoMate builds the authorize URL,
 * merchant approves, Woo POSTs the generated consumer key/secret to
 * our callback over HTTPS — no manual key copying.
 *
 * The manual flows stay as the fallback in both wizards; nothing here
 * calls the manual model "OAuth app install" (D5 wording rule).
 *
 * Credentials stored are `StoreCredential` rows exactly like the manual
 * flow. Shopify stores `{shop, clientId, clientSecret,
 * oauthAccessToken}` — the offline access token from the code exchange
 * (the provider serves it directly, never re-exchanging client
 * credentials for an OAuth store); the app client secret doubles as
 * the webhook HMAC secret, exactly as a custom app's client secret
 * does today. No secret is ever logged or returned.
 */
import {
  BadGatewayException,
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { randomBytes } from 'crypto';
import { getTenantContext, runWithTenant } from '../../tenancy/tenant-context';
import { TenantEntitlementsService } from '../../tenancy/tenant-entitlements.service';
import { TenantLimitsService } from '../../entitlements/tenant-limits.service';
import { entitlementForStoreKind } from '@ecomate/shared-types';
import { StoresService } from '../stores.service';
import { ShopifyProvider } from '../providers/shopify.provider';
import { normaliseDomain } from '../store-identity';
import { isInstallTimestampFresh, verifyShopifyInstallHmac } from '../providers/webhook-crypto';
import {
  OAUTH_STATE_TTL_MS,
  SHOPIFY_OAUTH_SCOPES,
  WOOCOMMERCE_OAUTH_SCOPE,
  resolveOAuthStateSecret,
  shopifyOAuthRedirectUri,
  signOAuthState,
  verifyOAuthState,
  wooCommerceOAuthCallbackUrl,
  wooCommerceOAuthReturnUrl,
  type OAuthStatePayload,
} from './store-oauth-state';
import { ShopifyOAuthAppClient } from './shopify-oauth-app.client';
import { ProviderError } from '../../marketing/ad-provider.adapter';

export interface OAuthConnectResult {
  storeId: string;
  storeName: string;
  /** True when the callback re-authed an already-registered store instead of creating one. */
  reconnected: boolean;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function oauthSuccessHtml(storeName: string, shopOrUrl: string): string {
  const safeName = escapeHtml(storeName);
  const safeShop = escapeHtml(shopOrUrl);
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Store connected</title></head><body style="font-family:sans-serif;max-width:560px;margin:48px auto;padding:0 16px"><h1>Store connected</h1><p><strong>${safeName || safeShop}</strong> (${safeShop}) is now linked to EcoMate.</p><p>Next step: open EcoMate → Sales Channels → Stores, select this store and run <strong>Test Connection</strong>, then configure sync.</p></body></html>`;
}

export function oauthDeclinedHtml(): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Store not connected</title></head><body style="font-family:sans-serif;max-width:560px;margin:48px auto;padding:0 16px"><h1>Store not connected</h1><p>The connection was not approved. You can close this tab and try again from EcoMate → Sales Channels → Connect a store.</p></body></html>`;
}

@Injectable()
export class StoreOAuthService {
  private readonly logger = new Logger(StoreOAuthService.name);

  constructor(
    private readonly stores: StoresService,
    private readonly shopify: ShopifyProvider,
    // Trailing @Optional like StoresService — specs constructing the
    // service manually keep working; in production TenancyModule is
    // @Global and EntitlementsModule is imported, so both are wired.
    // Without them the per-provider checks are skipped (specs only).
    @Optional() private readonly entitlements?: TenantEntitlementsService,
    @Optional() private readonly limits?: TenantLimitsService,
    // Console-configured Shopify app credentials (env fallback during
    // migration). Optional so specs constructing manually keep
    // working — they get a real client, which resolves from env when
    // platform-api is unconfigured.
    @Optional() private readonly shopifyApp: ShopifyOAuthAppClient = new ShopifyOAuthAppClient(),
  ) {}

  // ── Shopify authorize ─────────────────────────────────────────────

  /**
   * Build the Shopify authorize URL for this tenant. Fail-fast gating
   * (per-provider feature + store cap, Boss D1/D16) happens HERE so a
   * tenant who cannot connect never reaches Shopify's approval screen;
   * the callback + connect() re-enforce both before any row is written.
   */
  async shopifyAuthorizeUrl(shop: string, name?: string): Promise<{ authorizeUrl: string }> {
    const app = await this.shopifyApp.resolveApp();
    const domain = normaliseDomain(shop);
    if (!domain) throw new BadRequestException('A shop domain is required (e.g. my-shop.myshopify.com)');
    const tenantId = getTenantContext()?.tenantId;
    if (!tenantId) throw new UnauthorizedException('Unauthorized');
    await this.assertProviderConnectAllowed('SHOPIFY', { checkLimit: true });
    const state = signOAuthState(
      {
        provider: 'shopify',
        tenantId,
        shop: domain,
        ...(name?.trim() ? { name: name.trim() } : {}),
        nonce: randomBytes(16).toString('hex'),
        exp: Date.now() + OAUTH_STATE_TTL_MS,
      },
      resolveOAuthStateSecret(),
    );
    const params = new URLSearchParams({
      client_id: app.clientId,
      scope: SHOPIFY_OAUTH_SCOPES.join(','),
      redirect_uri: shopifyOAuthRedirectUri(),
      state,
    });
    return { authorizeUrl: `https://${domain}/admin/oauth/authorize?${params.toString()}` };
  }

  /**
   * Shopify OAuth callback (`code` + HMAC-signed query + our state).
   * The tenant comes from the signed state — the callback is a public
   * browser redirect with no tenant context of its own.
   */
  async handleShopifyCallback(
    query: Record<string, string | string[] | undefined>,
  ): Promise<OAuthConnectResult> {
    const first = (v: string | string[] | undefined): string =>
      Array.isArray(v) ? v[0] ?? '' : v ?? '';
    const app = await this.shopifyApp.resolveApp();
    const state = verifyOAuthState(first(query['state']), resolveOAuthStateSecret());
    if (!state || state.provider !== 'shopify') {
      throw new UnauthorizedException('Unauthorized');
    }
    const code = first(query['code']);
    const shop = normaliseDomain(first(query['shop']));
    if (!code || !shop || shop !== state.shop) {
      throw new UnauthorizedException('Unauthorized');
    }
    return runWithTenant(
      { tenantId: state.tenantId, slug: 'oauth', status: 'ACTIVE' },
      () => this.handleShopifyCallbackInTenant(query, state, app, code, shop),
    );
  }

  private async handleShopifyCallbackInTenant(
    query: Record<string, string | string[] | undefined>,
    state: OAuthStatePayload,
    app: { clientId: string; clientSecret: string },
    code: string,
    shop: string,
  ): Promise<OAuthConnectResult> {
    const first = (v: string | string[] | undefined): string =>
      Array.isArray(v) ? v[0] ?? '' : v ?? '';
    // Shopify signs the callback query with the app secret — same HMAC
    // recipe as the install landing. A present-but-bad signature, or a
    // stale timestamp, fails closed (generic 401, no oracle).
    if (
      !verifyShopifyInstallHmac(query, app.clientSecret) ||
      !isInstallTimestampFresh(first(query['timestamp']))
    ) {
      throw new UnauthorizedException('Unauthorized');
    }
    await this.assertProviderConnectAllowed('SHOPIFY', { checkLimit: false });
    // Code → offline access token (authorization-code exchange — NOT
    // the manual flow's client_credentials grant), then GraphQL-first
    // verification (D5 API rule): the token must prove itself against
    // the Admin GraphQL API before anything is stored, and the shop
    // identity it reports is the canonical store identity.
    // ProviderError is not an HttpException — unmapped it surfaced as
    // an opaque callback 500 live (2026-12-03). Map it: a refused /
    // stale code is a 400 restart; anything else is a 502 upstream.
    let exchanged: { accessToken: string; scope?: string; refreshToken?: string; expiresIn?: number; refreshTokenExpiresIn?: number };
    let identity: { name: string; myshopifyDomain: string };
    try {
      exchanged = await this.shopify.exchangeAuthorizationCode(
        { shop, clientId: app.clientId, clientSecret: app.clientSecret },
        code,
      );
      identity = await this.shopify.fetchShopIdentity({
        id: `oauth:${shop}`,
        kind: 'SHOPIFY',
        settings: {},
        secrets: { shop, oauthAccessToken: exchanged.accessToken },
      });
    } catch (err) {
      if (err instanceof ProviderError) {
        this.logger.warn(`Shopify OAuth callback provider failure: ${err.message}`);
        if (/invalid_grant|expired or already used/i.test(err.message)) {
          throw new BadRequestException(
            'The Shopify authorization code is expired or already used. Restart the connect from EcoMate → Sales Channels → Connect a store.',
          );
        }
        const shopifyError = /shopify_error=([A-Za-z0-9_-]+)/.exec(err.message)?.[1];
        throw new BadGatewayException(
          `Shopify refused the connection exchange${shopifyError ? ` (${shopifyError})` : ''}. Please try connecting again from EcoMate → Sales Channels.`,
        );
      }
      throw err;
    }
    const domain = normaliseDomain(identity.myshopifyDomain) ?? shop;
    const storeName = state.name ?? identity.name ?? domain;
    const credentials = {
      shop: domain,
      clientId: app.clientId,
      clientSecret: app.clientSecret,
      oauthAccessToken: exchanged.accessToken,
      ...(exchanged.refreshToken ? { oauthRefreshToken: exchanged.refreshToken } : {}),
      ...(exchanged.expiresIn
        ? { oauthAccessTokenExpiresAt: new Date(Date.now() + exchanged.expiresIn * 1000).toISOString() }
        : {}),
    };
    return this.connectOrReconnect({
      kind: 'SHOPIFY',
      name: storeName,
      domain,
      credentials,
    });
  }

  // ── WooCommerce authorize ─────────────────────────────────────────

  /**
   * Build the WooCommerce wc-auth authorize URL for this tenant. Same
   * fail-fast per-provider gating as the Shopify side (D1/D16).
   */
  async wooCommerceAuthorizeUrl(
    storeUrl: string,
    name?: string,
  ): Promise<{ authorizeUrl: string }> {
    const raw = String(storeUrl ?? '').trim();
    if (!/^https:\/\//i.test(raw)) {
      throw new BadRequestException('A store URL starting with https:// is required');
    }
    let base: string;
    try {
      base = new URL(raw).origin;
    } catch {
      throw new BadRequestException('A valid https:// store URL is required');
    }
    const tenantId = getTenantContext()?.tenantId;
    if (!tenantId) throw new UnauthorizedException('Unauthorized');
    await this.assertProviderConnectAllowed('WOOCOMMERCE', { checkLimit: true });
    const state = signOAuthState(
      {
        provider: 'woocommerce',
        tenantId,
        storeUrl: base,
        ...(name?.trim() ? { name: name.trim() } : {}),
        nonce: randomBytes(16).toString('hex'),
        exp: Date.now() + OAUTH_STATE_TTL_MS,
      },
      resolveOAuthStateSecret(),
    );
    const params = new URLSearchParams({
      app_name: 'EcoMate',
      scope: WOOCOMMERCE_OAUTH_SCOPE,
      user_id: tenantId,
      return_url: `${wooCommerceOAuthReturnUrl()}?state=${encodeURIComponent(state)}`,
      callback_url: `${wooCommerceOAuthCallbackUrl()}?state=${encodeURIComponent(state)}`,
    });
    return { authorizeUrl: `${base}/wc-auth/v1/authorize?${params.toString()}` };
  }

  /**
   * WooCommerce wc-auth callback: Woo POSTs the generated consumer
   * key/secret to the callback URL. Authentication is the signed state
   * in the URL itself (unpredictable 128-bit nonce, 15-min expiry) —
   * Woo sends no HMAC on this POST, so the state IS the credential
   * that binds this delivery to the tenant + store URL that started it.
   */
  async handleWooCommerceCallback(
    stateToken: string | undefined,
    body: Record<string, unknown>,
  ): Promise<OAuthConnectResult> {
    const state = verifyOAuthState(stateToken, resolveOAuthStateSecret());
    if (!state || state.provider !== 'woocommerce') {
      throw new UnauthorizedException('Unauthorized');
    }
    const consumerKey = String((body as any)?.consumer_key ?? '').trim();
    const consumerSecret = String((body as any)?.consumer_secret ?? '').trim();
    if (!consumerKey || !consumerSecret) {
      throw new BadRequestException('WooCommerce did not return a consumer key/secret');
    }
    const storeUrl = state.storeUrl as string;
    return runWithTenant(
      { tenantId: state.tenantId, slug: 'oauth', status: 'ACTIVE' },
      async () => {
        await this.assertProviderConnectAllowed('WOOCOMMERCE', { checkLimit: false });
        const domain = normaliseDomain(storeUrl) ?? storeUrl;
        return this.connectOrReconnect({
          kind: 'WOOCOMMERCE',
          name: state.name ?? domain,
          domain,
          credentials: {
            baseUrl: storeUrl,
            consumerKey,
            consumerSecret,
          },
        });
      },
    );
  }

  /**
   * WooCommerce return landing (browser redirect after approval):
   * verifies the state only — no DB write, no credential handling.
   * Woo appends `success=1` (approved) or `success=0` (declined).
   */
  verifyWooCommerceReturn(
    stateToken: string | undefined,
    success: string | undefined,
  ): { storeName: string; storeUrl: string; success: boolean } {
    const state = verifyOAuthState(stateToken, resolveOAuthStateSecret());
    if (!state || state.provider !== 'woocommerce') {
      throw new UnauthorizedException('Unauthorized');
    }
    return {
      storeName: state.name ?? (state.storeUrl as string),
      storeUrl: state.storeUrl as string,
      success: success === '1' || success === 'true',
    };
  }

  // ── Shared ────────────────────────────────────────────────────────

  /**
   * Per-provider connect gating (Boss D1/D10/D16) for the OAuth paths.
   * The authorize endpoints pre-check feature + cap (fail fast); the
   * callbacks re-check the feature + read-only workspace (the grant
   * may have been revoked while the merchant was on Shopify/Woo), and
   * connect() itself re-enforces feature + cap before any row exists.
   */
  private async assertProviderConnectAllowed(
    kind: 'SHOPIFY' | 'WOOCOMMERCE',
    opts: { checkLimit: boolean },
  ): Promise<void> {
    const entitlement = entitlementForStoreKind(kind);
    if (!entitlement) throw new BadRequestException(`Unknown store kind: ${kind}`);
    if (this.entitlements && !this.entitlements.canUse(entitlement.featureKey)) {
      throw new ForbiddenException(
        `Your plan does not include ${kind} stores. Upgrade your plan to connect one.`,
      );
    }
    if (this.entitlements?.isReadOnly()) {
      throw new ForbiddenException('This workspace is read-only');
    }
    if (opts.checkLimit) {
      await this.limits?.assertWithinLimit(entitlement.limitKey);
    }
  }

  /**
   * Create the store, or re-auth an already-registered one (a merchant
   * re-installing the app, or a Woo re-approval, lands on the same row
   * — never a duplicate). The 409 reconnect payload from connect()
   * carries the existing store id; a bound-to-another-tenant 409 has
   * none and rethrows.
   */
  private async connectOrReconnect(input: {
    kind: 'SHOPIFY' | 'WOOCOMMERCE';
    name: string;
    domain: string;
    credentials: Record<string, unknown>;
  }): Promise<OAuthConnectResult> {
    try {
      const store = await this.stores.connect({
        kind: input.kind,
        name: input.name,
        domain: input.domain,
        credentials: input.credentials,
      });
      await this.probeToConnected((store as any).id);
      return { storeId: (store as any).id, storeName: (store as any).name ?? input.name, reconnected: false };
    } catch (err: any) {
      const res = err?.getResponse?.() ?? err?.response;
      const existingId = typeof res?.storeId === 'string' ? res.storeId : null;
      if (err?.status === 409 && existingId) {
        const store = await this.stores.reconnect(existingId, { credentials: input.credentials });
        this.logger.log(`OAuth connect re-authed existing store ${existingId} (${input.kind})`);
        await this.probeToConnected(existingId);
        return { storeId: existingId, storeName: (store as any).name ?? input.name, reconnected: true };
      }
      throw err;
    }
  }

  /** OAuth leaves the row PENDING; an authenticated probe is what flips it
   * to CONNECTED. Without this, OAuth-connected stores stayed PENDING
   * forever (0 connected) until a manual Test connection. Best-effort:
   * a failed probe leaves PENDING truthfully. */
  private async probeToConnected(storeId: string): Promise<void> {
    try {
      await (this.stores as any).testConnection(storeId);
    } catch (err) {
      this.logger.warn(
        `post-OAuth probe failed for store ${storeId} (stays PENDING): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
