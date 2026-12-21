import {
  BadGatewayException,
  Body,
  Controller,
  Get,
  HttpException,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { CurrentPlatformUser } from '../auth/current-platform-user.decorator';
import { CentralSessionAuthGuard } from '../auth/central-session-auth.guard';
import { READ_ROLES, Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { AuditService } from '../common/audit.service';
import {
  PlatformMailService,
  sanitizeMailErrorMessage,
} from '../common/platform-mail.service';
import { TestSmsDto } from './dto/test-sms.dto';
import { TestSmtpDto } from './dto/test-smtp.dto';
import { UpdateAdTrackingSettingsDto } from './dto/update-ad-tracking-settings.dto';
import { UpdateBillingSettingsDto } from './dto/update-billing-settings.dto';
import { UpdateBrandingSettingsDto } from './dto/update-branding-settings.dto';
import { UpdateLandingSettingsDto } from './dto/update-landing-settings.dto';
import { UpdateMaintenanceSettingsDto } from './dto/update-maintenance-settings.dto';
import { UpdateOrganizationLimitSettingsDto } from './dto/update-organization-limit-settings.dto';
import { UpdateRetentionSettingsDto } from './dto/update-retention-settings.dto';
import { UpdateOAuthSettingsDto } from './dto/update-oauth-settings.dto';
import { UpdateShopifyOAuthSettingsDto } from './dto/update-shopify-oauth-settings.dto';
import { UpdateInboxChannelAppsSettingsDto } from './dto/update-inbox-channel-apps.dto';
import { UpdateMarketingAttributionAppsSettingsDto } from './dto/update-marketing-attribution-apps.dto';
import { UpdateSaasSmsSettingsDto } from './dto/update-saas-sms-settings.dto';
import { UpdateSaasSmtpSettingsDto } from './dto/update-saas-smtp-settings.dto';
import { UpdateSmsGatewaySettingsDto } from './dto/update-sms-gateway-settings.dto';
import { UpdateSmtpSettingsDto } from './dto/update-smtp-settings.dto';
import { UpdateTaxSettingsDto } from './dto/update-tax-settings.dto';
import { UpdateTrialSettingsDto } from './dto/update-trial-settings.dto';
import { SettingsService, type SettingsWriteContext } from './settings.service';
import { SmsGatewayService } from '../sms-gateway/sms-gateway.service';
import { SmsGatewayError } from '../sms-gateway/sms-gateway.types';

/** Mask a BD mobile for audit records (88017****678). */
function maskPhone(to: string): string {
  const digits = to.replace(/\D/g, '');
  if (digits.length < 7) return '***';
  return `${digits.slice(0, 5)}****${digits.slice(-3)}`;
}

@Controller('settings')
@UseGuards(CentralSessionAuthGuard, RolesGuard)
export class SettingsController {
  constructor(
    private readonly settings: SettingsService,
    private readonly mail: PlatformMailService,
    private readonly audit: AuditService,
    private readonly smsGateway: SmsGatewayService,
  ) {}

  /**
   * P4-D settings.writes: when the SQL closure serves this
   * non-secret key, the audit row lands in-tx (D1) and the handler
   * skips AuditService.record. Flag state is env-fixed at boot, so
   * this check and store()'s cannot disagree mid-request.
   */
  private writeCtx(
    key: string,
    action: string,
    before: unknown,
    user?: { id: string; role: string },
  ): SettingsWriteContext | undefined {
    // P12-C: secret keys ride settings.secret with the same
    // in-tx audit contract (before = public view; the service
    // writes presence-only after, never the stored value).
    return this.settings.writesEnabledFor(key) ||
      this.settings.secretWritesEnabledFor(key)
      ? { actor: user, action, entityId: key, before }
      : undefined;
  }

  @Get()
  @Roles(...READ_ROLES)
  getAll() {
    return this.settings.getAll();
  }

  @Patch('smtp')
  @Roles('SUPERADMIN')
  async updateSmtp(
    @Body() dto: UpdateSmtpSettingsDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    const before = this.settings.getSmtpPublic();
    const ctx = this.writeCtx('smtp', 'settings.smtp.update', before, user);
    const next = await this.settings.updateSmtp(dto, ctx);
    // The mail transporter is lazy; drop the cached one so the next send
    // uses the new effective config.
    this.mail.refresh();
    if (!ctx) {
      await this.audit.record({
        actorId: user?.id,
        action: 'settings.smtp.update',
        entity: 'PlatformSetting',
        entityId: 'smtp',
        before,
        after: next,
      });
    }
    return next;
  }

  @Post('smtp/test')
  @Roles('SUPERADMIN')
  async testSmtp(
    @Body() dto: TestSmtpDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    let result: { delivered: boolean };
    try {
      result = await this.mail.sendTest(dto.to);
    } catch (err) {
      // A raw transport error (nodemailer) would otherwise surface as a
      // bare 500 "Internal server error" and hide the real cause — a
      // TLS/port mismatch, bad credentials, or a refused connection.
      // Map it to a 502 carrying the sanitized mail error so the
      // console can render the specific cause inline. HTTP exceptions
      // from the service (e.g. the 503 "not configured") already carry
      // a message — pass them through untouched.
      if (err instanceof HttpException) throw err;
      throw new BadGatewayException(sanitizeMailErrorMessage(err));
    }
    await this.audit.record({
      actorId: user?.id,
      action: 'settings.smtp.test',
      entity: 'PlatformSetting',
      entityId: 'smtp',
      after: { to: dto.to, delivered: result.delivered },
    });
    return result;
  }

  @Patch('trial')
  @Roles('SUPERADMIN')
  async updateTrial(
    @Body() dto: UpdateTrialSettingsDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    const before = this.settings.getTrialDefaults();
    const ctx = this.writeCtx(
      'trial_defaults',
      'settings.trial.update',
      before,
      user,
    );
    const next = await this.settings.updateTrial(dto, ctx);
    if (!ctx) {
      await this.audit.record({
        actorId: user?.id,
        action: 'settings.trial.update',
        entity: 'PlatformSetting',
        entityId: 'trial_defaults',
        before,
        after: next,
      });
    }
    return next;
  }

  /** Billing enforcement settings (2C): deposit minimum, refund policy, POS grace default. */
  @Patch('billing')
  @Roles('SUPERADMIN')
  async updateBilling(
    @Body() dto: UpdateBillingSettingsDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    const before = this.settings.getBillingSettings();
    const ctx = this.writeCtx(
      'billing_settings',
      'settings.billing.update',
      before,
      user,
    );
    const next = await this.settings.updateBillingSettings(dto, ctx);
    if (!ctx) {
      await this.audit.record({
        actorId: user?.id,
        action: 'settings.billing.update',
        entity: 'PlatformSetting',
        entityId: 'billing_settings',
        before,
        after: next,
      });
    }
    return next;
  }

  @Patch('tax')
  @Roles('SUPERADMIN')
  async updateTax(
    @Body() dto: UpdateTaxSettingsDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    const before = this.settings.getTax();
    const ctx = this.writeCtx('tax', 'settings.tax.update', before, user);
    const next = await this.settings.updateTax(dto, ctx);
    if (!ctx) {
      await this.audit.record({
        actorId: user?.id,
        action: 'settings.tax.update',
        entity: 'PlatformSetting',
        entityId: 'tax',
        before,
        after: next,
      });
    }
    return next;
  }

  @Patch('branding')
  @Roles('SUPERADMIN')
  async updateBranding(
    @Body() dto: UpdateBrandingSettingsDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    const before = this.settings.getBranding();
    const ctx = this.writeCtx(
      'branding',
      'settings.branding.update',
      before,
      user,
    );
    const next = await this.settings.updateBranding(dto, ctx);
    if (!ctx) {
      await this.audit.record({
        actorId: user?.id,
        action: 'settings.branding.update',
        entity: 'PlatformSetting',
        entityId: 'branding',
        before,
        after: next,
      });
    }
    return next;
  }

  @Patch('maintenance')
  @Roles('SUPERADMIN')
  async updateMaintenance(
    @Body() dto: UpdateMaintenanceSettingsDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    const before = this.settings.getMaintenance();
    const ctx = this.writeCtx(
      'maintenance',
      'settings.maintenance.update',
      before,
      user,
    );
    const next = await this.settings.updateMaintenance(dto, ctx);
    if (!ctx) {
      await this.audit.record({
        actorId: user?.id,
        action: 'settings.maintenance.update',
        entity: 'PlatformSetting',
        entityId: 'maintenance',
        before,
        after: next,
      });
    }
    return next;
  }

  @Patch('landing')
  @Roles('SUPERADMIN')
  async updateLanding(
    @Body() dto: UpdateLandingSettingsDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    const before = this.settings.getLanding();
    const ctx = this.writeCtx(
      'landing',
      'settings.landing.update',
      before,
      user,
    );
    const next = await this.settings.updateLanding(dto, ctx);
    if (!ctx) {
      await this.audit.record({
        actorId: user?.id,
        action: 'settings.landing.update',
        entity: 'PlatformSetting',
        entityId: 'landing',
        before,
        after: next,
      });
    }
    return next;
  }

  /**
   * Organization limit (D12) — max organizations per user. The auth
   * service reads the same `organization_limit` row through the
   * internal endpoint (60 s cache, AUTH_ORG_LIMIT fallback), so a
   * change here takes effect without a restart or redeploy.
   */
  @Patch('organization-limit')
  @Roles('SUPERADMIN')
  async updateOrganizationLimit(
    @Body() dto: UpdateOrganizationLimitSettingsDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    const before = this.settings.getOrganizationLimit();
    const ctx = this.writeCtx(
      'organization_limit',
      'settings.organization-limit.update',
      before,
      user,
    );
    const next = await this.settings.updateOrganizationLimit(dto.limit, ctx);
    if (!ctx) {
      await this.audit.record({
        actorId: user?.id,
        action: 'settings.organization-limit.update',
        entity: 'PlatformSetting',
        entityId: 'organization_limit',
        before,
        after: next,
      });
    }
    return next;
  }

  @Get('saas-smtp')
  @Roles(...READ_ROLES)
  getSaasSmtp() {
    return this.settings.getSaasSmtp();
  }

  @Patch('saas-smtp')
  @Roles('SUPERADMIN')
  async updateSaasSmtp(
    @Body() dto: UpdateSaasSmtpSettingsDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    const before = this.settings.getSaasSmtp();
    const ctx = this.writeCtx(
      'saas_smtp',
      'settings.saas-smtp.update',
      before,
      user,
    );
    const next = await this.settings.updateSaasSmtp(dto, ctx);
    if (!ctx) {
      await this.audit.record({
        actorId: user?.id,
        action: 'settings.saas-smtp.update',
        entity: 'PlatformSetting',
        entityId: 'saas_smtp',
        before,
        after: next,
      });
    }
    return next;
  }

  @Get('sms-gateway')
  @Roles(...READ_ROLES)
  getSmsGateway() {
    return this.settings.getSmsGatewayPublic();
  }

  /**
   * The audit record carries the public view only — the apiKey never
   * appears in before/after (it is not in the public view at all).
   */
  @Patch('sms-gateway')
  @Roles('SUPERADMIN')
  async updateSmsGateway(
    @Body() dto: UpdateSmsGatewaySettingsDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    const before = this.settings.getSmsGatewayPublic();
    const ctx = this.writeCtx(
      'sms_gateway',
      'settings.sms-gateway.update',
      before,
      user,
    );
    const next = await this.settings.updateSmsGateway(dto, ctx);
    if (!ctx) {
      await this.audit.record({
        actorId: user?.id,
        action: 'settings.sms-gateway.update',
        entity: 'PlatformSetting',
        entityId: 'sms_gateway',
        before,
        after: next,
      });
    }
    return next;
  }

  @Get('oauth')
  @Roles(...READ_ROLES)
  getOAuth() {
    return this.settings.getOAuthPublic();
  }

  /**
   * The audit record carries the public view only — the clientSecrets
   * never appear in before/after (they are not in the public view at
   * all). NOTE: the auth service reads provider config at boot, so a
   * change here takes effect there only after an auth-service restart.
   */
  @Patch('oauth')
  @Roles('SUPERADMIN')
  async updateOAuth(
    @Body() dto: UpdateOAuthSettingsDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    const before = this.settings.getOAuthPublic();
    const ctx = this.writeCtx('oauth', 'settings.oauth.update', before, user);
    const next = await this.settings.updateOAuth(dto, ctx);
    if (!ctx) {
      await this.audit.record({
        actorId: user?.id,
        action: 'settings.oauth.update',
        entity: 'PlatformSetting',
        entityId: 'oauth',
        before,
        after: next,
      });
    }
    return next;
  }

  @Get('shopify-oauth')
  @Roles(...READ_ROLES)
  getShopifyOAuth() {
    return this.settings.getShopifyOAuthPublic();
  }

  /**
   * Shopify OAuth app credentials (one-click store connect). The
   * audit record carries the public view only — the clientSecret
   * never appears in before/after. The tenant backend reads the
   * stored row through the internal endpoint (60 s cache), so a
   * change here needs no restart.
   */
  @Patch('shopify-oauth')
  @Roles('SUPERADMIN')
  async updateShopifyOAuth(
    @Body() dto: UpdateShopifyOAuthSettingsDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    const before = this.settings.getShopifyOAuthPublic();
    const ctx = this.writeCtx(
      'shopify_oauth',
      'settings.shopify-oauth.update',
      before,
      user,
    );
    const next = await this.settings.updateShopifyOAuth(dto, ctx);
    if (!ctx) {
      await this.audit.record({
        actorId: user?.id,
        action: 'settings.shopify-oauth.update',
        entity: 'PlatformSetting',
        entityId: 'shopify_oauth',
        before,
        after: next,
      });
    }
    return next;
  }

  @Get('inbox-channel-apps')
  @Roles(...READ_ROLES)
  getInboxChannelApps() {
    return this.settings.getInboxChannelAppsPublic();
  }

  /**
   * Unified Inbox channel-app credentials (Meta/WhatsApp/TikTok). The
   * audit record carries the public view only — the secrets never
   * appear in before/after. The tenant backend reads the stored row
   * through the internal endpoint.
   */
  @Patch('inbox-channel-apps')
  @Roles('SUPERADMIN')
  async updateInboxChannelApps(
    @Body() dto: UpdateInboxChannelAppsSettingsDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    const before = this.settings.getInboxChannelAppsPublic();
    const ctx = this.writeCtx(
      'inbox_channel_apps',
      'settings.inbox-channel-apps.update',
      before,
      user,
    );
    const next = await this.settings.updateInboxChannelApps(dto, ctx);
    if (!ctx) {
      await this.audit.record({
        actorId: user?.id,
        action: 'settings.inbox-channel-apps.update',
        entity: 'PlatformSetting',
        entityId: 'inbox_channel_apps',
        before,
        after: next,
      });
    }
    return next;
  }

  @Get('marketing-attribution-apps')
  @Roles(...READ_ROLES)
  getMarketingAttributionApps() {
    return this.settings.getMarketingAttributionAppsPublic();
  }

  /**
   * Marketing Attribution platform-app credentials (Meta/Google/
   * TikTok ad-account connect; each provider independently
   * enable/disable-able). The audit record carries the public view
   * only — the secrets never appear in before/after. The tenant
   * backend reads the stored row through the internal endpoint.
   */
  @Patch('marketing-attribution-apps')
  @Roles('SUPERADMIN')
  async updateMarketingAttributionApps(
    @Body() dto: UpdateMarketingAttributionAppsSettingsDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    const before = this.settings.getMarketingAttributionAppsPublic();
    const ctx = this.writeCtx(
      'marketing_attribution_apps',
      'settings.marketing-attribution-apps.update',
      before,
      user,
    );
    const next = await this.settings.updateMarketingAttributionApps(dto, ctx);
    if (!ctx) {
      await this.audit.record({
        actorId: user?.id,
        action: 'settings.marketing-attribution-apps.update',
        entity: 'PlatformSetting',
        entityId: 'marketing_attribution_apps',
        before,
        after: next,
      });
    }
    return next;
  }

  @Post('sms-gateway/test')
  @Roles('SUPERADMIN')
  async testSmsGateway(
    @Body() dto: TestSmsDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    let result: {
      sent: boolean;
      provider: string | null;
      messageId?: string;
      segments: number;
    };
    try {
      result = await this.smsGateway.testSend(dto.to);
    } catch (err) {
      // SmsGatewayError messages are our own text (no provider bodies,
      // no secrets) — safe to surface. not_configured / invalid_number
      // are operator errors (503/400); anything else is a 502.
      if (err instanceof SmsGatewayError) {
        if (err.code === 'not_configured') {
          throw new HttpException(err.message, 503);
        }
        if (err.code === 'invalid_number') {
          throw new HttpException(err.message, 400);
        }
        throw new BadGatewayException(err.message);
      }
      if (err instanceof HttpException) throw err;
      throw new BadGatewayException('SMS gateway request failed');
    }
    await this.audit.record({
      actorId: user?.id,
      action: 'settings.sms-gateway.test',
      entity: 'PlatformSetting',
      entityId: 'sms_gateway',
      after: {
        to: maskPhone(dto.to),
        sent: result.sent,
        provider: result.provider,
        segments: result.segments,
      },
    });
    return result;
  }

  @Get('sms-gateway/balance')
  @Roles(...READ_ROLES)
  getSmsGatewayBalance() {
    return this.smsGateway.getBalance();
  }

  @Get('saas-sms')
  @Roles(...READ_ROLES)
  getSaasSms() {
    return this.settings.getSaasSms();
  }

  @Patch('saas-sms')
  @Roles('SUPERADMIN')
  async updateSaasSms(
    @Body() dto: UpdateSaasSmsSettingsDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    const before = this.settings.getSaasSms();
    const ctx = this.writeCtx(
      'saas_sms',
      'settings.saas-sms.update',
      before,
      user,
    );
    const next = await this.settings.updateSaasSms(dto, ctx);
    if (!ctx) {
      await this.audit.record({
        actorId: user?.id,
        action: 'settings.saas-sms.update',
        entity: 'PlatformSetting',
        entityId: 'saas_sms',
        before,
        after: next,
      });
    }
    return next;
  }

  @Get('retention')
  @Roles(...READ_ROLES)
  getRetention() {
    return this.settings.getRetentionSettings();
  }

  /**
   * Media retention (Slice 3): platform-owned media retention in whole
   * months. Tenant media retention is per-tenant (override > plan >
   * 30-day default) and is set on the tenant / plan, not here.
   */
  @Patch('retention')
  @Roles('SUPERADMIN')
  async updateRetention(
    @Body() dto: UpdateRetentionSettingsDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    const before = this.settings.getRetentionSettings();
    const ctx = this.writeCtx(
      'retention_settings',
      'settings.retention.update',
      before,
      user,
    );
    const next = await this.settings.updateRetentionSettings(dto, ctx);
    if (!ctx) {
      await this.audit.record({
        actorId: user?.id,
        action: 'settings.retention.update',
        entity: 'PlatformSetting',
        entityId: 'retention_settings',
        before,
        after: next,
      });
    }
    return next;
  }

  @Get('ad-tracking')
  @Roles(...READ_ROLES)
  getAdTracking() {
    return this.settings.getAdTracking();
  }

  /**
   * Per-platform ad tracking config (CMS batch 2, item 21). The audit
   * record carries the public view only — the access token never
   * appears in before/after (it is not in the public view at all).
   */
  @Patch('ad-tracking/:platform')
  @Roles('SUPERADMIN')
  async updateAdTracking(
    @Param('platform') platform: string,
    @Body() dto: UpdateAdTrackingSettingsDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    const before = this.settings.getAdTracking()[platform] ?? null;
    const ctx = this.writeCtx(
      'ad_tracking',
      'settings.ad-tracking.update',
      before,
      user,
    );
    const next = await this.settings.updateAdTracking(platform, dto, ctx);
    if (!ctx) {
      await this.audit.record({
        actorId: user?.id,
        action: 'settings.ad-tracking.update',
        entity: 'PlatformSetting',
        entityId: 'ad_tracking',
        before,
        after: next,
      });
    }
    return next;
  }
}
