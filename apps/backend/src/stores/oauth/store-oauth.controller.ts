/**
 * One-click store-connect OAuth endpoints (Boss D5/D18).
 *
 *   GET  /stores/oauth/shopify/authorize?shop=&name=
 *        → { authorizeUrl } (authenticated; the admin SPA opens it —
 *        a plain navigation cannot carry the Bearer token, so the
 *        authorize step returns JSON instead of redirecting).
 *   GET  /stores/oauth/shopify/callback?code=&hmac=&shop=&state=&timestamp=
 *        → HTML confirmation page (public Shopify redirect).
 *   GET  /stores/oauth/woocommerce/authorize?storeUrl=&name=
 *        → { authorizeUrl } (authenticated, same pattern).
 *   POST /stores/oauth/woocommerce/callback?state=
 *        ← WooCommerce POSTs {consumer_key, consumer_secret, key_id,
 *        user_id} here → { ok, storeId }.
 *   GET  /stores/oauth/woocommerce/return?state=&success=
 *        → HTML confirmation page (public browser redirect).
 *
 * (global `api` prefix applies → `/api/stores/oauth/*`.)
 *
 * Authorize endpoints are tenant-authenticated + per-provider
 * feature-gated (`admin_shopify_stores` / `admin_woocommerce_stores`
 * — a Woo-only tenant cannot start a Shopify OAuth flow and vice
 * versa). Callback/return endpoints are public by necessity (Shopify
 * / Woo redirect or POST with no EcoMate session) and authenticate
 * via the signed state (+ Shopify HMAC on the callback query).
 * NOTE: `@Roles` lives on the authorize methods only — RolesGuard
 * does not honour `@Public`, so a class-level `@Roles` would 403 the
 * public callbacks (same reason StoreInstallController carries no
 * `@Roles` at all).
 */
import { Body, Controller, Get, HttpCode, HttpStatus, Post, Query, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { RequiresFeature } from '@ecomate/feature-flags';
import { Roles } from '../../common/decorators/roles.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { SkipTenant } from '../../tenancy/skip-tenant.decorator';
import { SkipSubscription } from '../../tenancy/skip-subscription.decorator';
import { RateLimitPolicy } from '../../common/rate-limit/rate-limit-policy.decorator';
import {
  StoreOAuthService,
  oauthDeclinedHtml,
  oauthSuccessHtml,
} from './store-oauth.service';

@Controller('stores/oauth')
export class StoreOAuthController {
  constructor(private readonly oauth: StoreOAuthService) {}

  @Get('shopify/authorize')
  @Roles('superadmin', 'admin')
  @RequiresFeature('admin_shopify_stores')
  shopifyAuthorize(
    @Query('shop') shop: string,
    @Query('name') name?: string,
  ): Promise<{ authorizeUrl: string }> {
    return this.oauth.shopifyAuthorizeUrl(shop, name);
  }

  @Get('woocommerce/authorize')
  @Roles('superadmin', 'admin')
  @RequiresFeature('admin_woocommerce_stores')
  wooCommerceAuthorize(
    @Query('storeUrl') storeUrl: string,
    @Query('name') name?: string,
  ): Promise<{ authorizeUrl: string }> {
    return this.oauth.wooCommerceAuthorizeUrl(storeUrl, name);
  }

  @RateLimitPolicy('api')
  @Get('shopify/callback')
  @Public()
  @SkipTenant()
  @SkipSubscription()
  async shopifyCallback(
    @Query() query: Record<string, string | string[] | undefined>,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<void> {
    const result = await this.oauth.handleShopifyCallback(query);
    const shopParam = query['shop'];
    const shop = Array.isArray(shopParam) ? shopParam[0] ?? '' : shopParam ?? '';
    res
      .type('text/html; charset=utf-8')
      .send(oauthSuccessHtml(result.storeName, shop));
  }

  // WooCommerce wc-auth accepts ONLY 200 from the consumer-data
  // callback: any other status (Nest's POST default 201 included)
  // makes Woo show "unable to send the consumer data" AND revoke the
  // just-generated key — so the keys we stored test as auth_error
  // and the store stays PENDING (live 2026-12-03).
  @HttpCode(HttpStatus.OK)
  @RateLimitPolicy('api')
  @Post('woocommerce/callback')
  @Public()
  @SkipTenant()
  @SkipSubscription()
  async wooCommerceCallback(
    @Query('state') state: string,
    @Body() body: Record<string, unknown>,
  ): Promise<{ ok: boolean; storeId: string }> {
    const result = await this.oauth.handleWooCommerceCallback(state, body);
    return { ok: true, storeId: result.storeId };
  }

  @RateLimitPolicy('api')
  @Get('woocommerce/return')
  @Public()
  @SkipTenant()
  @SkipSubscription()
  async wooCommerceReturn(
    @Query('state') state: string,
    @Query('success') success: string,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<void> {
    const result = this.oauth.verifyWooCommerceReturn(state, success);
    res
      .type('text/html; charset=utf-8')
      .send(
        result.success
          ? oauthSuccessHtml(result.storeName, result.storeUrl)
          : oauthDeclinedHtml(),
      );
  }
}
