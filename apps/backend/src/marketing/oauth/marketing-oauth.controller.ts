/**
 * Marketing ad-account OAuth endpoints (Meta / Google Ads / TikTok).
 *
 *   GET  /marketing/oauth/providers
 *        → [{ provider, configured }] for UI show/hide (booleans only)
 *   GET  /marketing/oauth/:provider/authorize
 *        → { authorizeUrl } (authenticated; admin SPA opens it — a
 *          plain navigation cannot carry the Bearer token)
 *   GET  /marketing/oauth/:provider/callback?code=&state=
 *        → HTML confirmation (public provider redirect; signed state
 *          carries tenant + user, see marketing-oauth-state.ts)
 *   GET  /marketing/oauth/connections/:id/available-ad-accounts
 *        → live provider list annotated with local connected state
 *   POST /marketing/oauth/connections/:id/ad-accounts/select
 *        → connect one/multiple selected accounts
 *
 * (global `api` prefix applies → `/api/marketing/oauth/*`.)
 *
 * Reconciled contracts (2026-12-09): the console displays callback
 * URIs under /api/marketing-attribution/oauth/{meta,google,tiktok}/
 * callback, so that prefix + provider aliases are accepted alongside
 * the slug routes. The admin full-page flow uses
 * MarketingOAuthAdminController below (start → callback redirect to
 * the signed returnTo with ?pendingId=<connectionId> → pending →
 * complete); without a returnTo the popup HTML flow is unchanged.
 *
 * Gating matches MarketingController: same roles + the
 * `marketing_attribution` feature on every authenticated route.
 * `@Roles` is per-method, NOT class-level: RolesGuard does not honour
 * `@Public`, so a class-level `@Roles` would 403 the public callback
 * (same reason StoreOAuthController is shaped this way).
 */
import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { RequiresFeature } from '@ecomate/feature-flags';
import { Permissions } from '../../common/decorators/permissions.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { SkipTenant } from '../../tenancy/skip-tenant.decorator';
import { SkipSubscription } from '../../tenancy/skip-subscription.decorator';
import { RateLimitPolicy } from '../../common/rate-limit/rate-limit-policy.decorator';
import {
  CompleteMarketingOAuthDto,
  SelectAdAccountsDto,
  StartMarketingOAuthDto,
} from '../dto/marketing.dto';
import {
  isSafeMarketingOAuthReturnTo,
  verifyMarketingOAuthState,
} from './marketing-oauth-state';
import {
  MarketingOAuthService,
  marketingOAuthDeclinedHtml,
  marketingOAuthSuccessHtml,
} from './marketing-oauth.service';

@Controller(['marketing/oauth', 'marketing-attribution/oauth'])
export class MarketingOAuthController {
  constructor(private readonly oauth: MarketingOAuthService) {}

  @Get('providers')
  @Roles('superadmin', 'admin', 'employee')
  @Permissions('manage_marketing')
  @RequiresFeature('marketing_attribution')
  providers() {
    return this.oauth.availability();
  }

  @Get(':provider/authorize')
  @Roles('superadmin', 'admin', 'employee')
  @Permissions('manage_marketing')
  @RequiresFeature('marketing_attribution')
  authorize(
    @Param('provider') provider: string,
    @CurrentUser() user?: any,
    @Query('reconnectConnectionId') reconnectConnectionId?: string,
    @Query('returnTo') returnTo?: string,
  ) {
    return this.oauth.authorizeUrl(
      provider,
      user?.sub,
      reconnectConnectionId,
      returnTo,
    );
  }

  @RateLimitPolicy('api')
  @Get(':provider/callback')
  @Public()
  @SkipTenant()
  @SkipSubscription()
  async callback(
    @Param('provider') provider: string,
    @Query() query: Record<string, string | string[] | undefined>,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<void> {
    try {
      const result = await this.oauth.handleCallback(provider, query);
      if (result.returnTo && isSafeMarketingOAuthReturnTo(result.returnTo)) {
        const target = new URL(result.returnTo);
        target.searchParams.set('pendingId', result.connectionId);
        res.redirect(target.toString(), 302);
        return;
      }
      res
        .type('text/html; charset=utf-8')
        .send(
          marketingOAuthSuccessHtml(
            result.provider,
            result.connectionId,
            result.availableAccounts,
          ),
        );
    } catch (err) {
      // Full-page flow: bounce back to the admin with oauth_error.
      // returnTo is only honoured from a verified signed state.
      const rawState = Array.isArray(query['state'])
        ? query['state'][0]
        : query['state'];
      const state = rawState ? verifyMarketingOAuthState(rawState) : null;
      if (state?.returnTo && isSafeMarketingOAuthReturnTo(state.returnTo)) {
        const message =
          err && typeof err === 'object' && 'getStatus' in err
            ? (err as { message?: string }).message
            : undefined;
        const target = new URL(state.returnTo);
        target.searchParams.set(
          'oauth_error',
          message || 'Authorization was not completed. No account was connected.',
        );
        res.redirect(target.toString(), 302);
        return;
      }
      // Declined/failed authorization lands the merchant on a plain
      // page, not a JSON error in a popup. The service already logged
      // the provider-side reason without secrets.
      const status =
        err && typeof err === 'object' && 'getStatus' in err
          ? (err as { getStatus: () => number }).getStatus()
          : 500;
      res
        .status(status)
        .type('text/html; charset=utf-8')
        .send(marketingOAuthDeclinedHtml());
    }
  }

  @Get('connections/:id/available-ad-accounts')
  @Roles('superadmin', 'admin', 'employee')
  @Permissions('manage_marketing')
  @RequiresFeature('marketing_attribution')
  availableAdAccounts(@Param('id', ParseUUIDPipe) id: string) {
    return this.oauth.availableAdAccounts(id);
  }

  @Post('connections/:id/ad-accounts/select')
  @Roles('superadmin', 'admin', 'employee')
  @Permissions('manage_marketing')
  @RequiresFeature('marketing_attribution')
  selectAdAccounts(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SelectAdAccountsDto,
    @CurrentUser() user?: any,
  ) {
    return this.oauth.selectAdAccounts(id, dto.providerAccountIds, user?.sub);
  }
}

/**
 * Admin full-page connect contract (tenant-admin marketing UI):
 *   POST /marketing/connections/oauth/:platform/start {returnTo, reconnectConnectionId?}
 *        → { url, authorizeUrl, provider }
 *   GET  /marketing/connections/oauth/pending/:id
 *        → { pendingId, platform, accounts[] } (id = connection id)
 *   POST /marketing/connections/oauth/complete {pendingId, accountIds[]}
 *        → { connectionId, connected[], skipped[] }
 */
@Controller('marketing/connections/oauth')
@Roles('superadmin', 'admin', 'employee')
@Permissions('manage_marketing')
@RequiresFeature('marketing_attribution')
export class MarketingOAuthAdminController {
  constructor(private readonly oauth: MarketingOAuthService) {}

  @Post(':platform/start')
  start(
    @Param('platform') platform: string,
    @Body() dto: StartMarketingOAuthDto,
    @CurrentUser() user?: any,
  ) {
    return this.oauth.authorizeUrl(
      platform,
      user?.sub,
      dto?.reconnectConnectionId,
      dto?.returnTo,
    );
  }

  @Get('pending/:id')
  pending(@Param('id', ParseUUIDPipe) id: string) {
    return this.oauth.pendingAdAccounts(id);
  }

  @Post('complete')
  complete(
    @Body() dto: CompleteMarketingOAuthDto,
    @CurrentUser() user?: any,
  ) {
    return this.oauth.completePendingAdAccounts(
      dto.pendingId,
      dto.accountIds,
      user?.sub,
    );
  }
}
