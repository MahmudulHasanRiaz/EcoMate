import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  IsBoolean,
  IsEmail,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { CurrentPlatformUser } from '../auth/current-platform-user.decorator';
import { CentralSessionAuthGuard } from '../auth/central-session-auth.guard';
import { READ_ROLES, Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { AuditService } from '../common/audit.service';
import { RedisRateLimitService } from '../common/rate-limit/redis-rate-limit.service';
import { clientIpFromRequest } from '../common/client-ip';
import {
  OWN_TRACKING_EVENTS,
  OWN_TRACKING_SETTING_KEY,
  OwnTrackingService,
} from './own-tracking.service';

/**
 * Partial update; omitted fields keep their value. ga4ApiSecret omitted
 * = keep the stored secret, empty string clears it. The secret is never
 * returned by any read.
 */
export class UpdateOwnTrackingDto {
  @IsOptional() @IsString() @MaxLength(30) ga4MeasurementId?: string;
  @IsOptional() @IsString() @MaxLength(200) ga4ApiSecret?: string;
  @IsOptional() @IsBoolean() ga4Enabled?: boolean;
  @IsOptional() @IsString() @MaxLength(30) clarityProjectId?: string;
  @IsOptional() @IsBoolean() clarityEnabled?: boolean;
  @IsOptional() @IsString() @MaxLength(30) googleAdsConversionId?: string;
  @IsOptional() @IsString() @MaxLength(60) googleAdsSignupLabel?: string;
  @IsOptional() @IsString() @MaxLength(60) googleAdsLeadLabel?: string;
  @IsOptional() @IsBoolean() googleAdsEnabled?: boolean;
  @IsOptional() @IsBoolean() consentRequired?: boolean;
}

/** Browser relay payload: allowlisted event + shared dedup id + match keys. */
export class OwnTrackingEventDto {
  @IsIn(OWN_TRACKING_EVENTS) event!: string;
  @IsString() @MaxLength(100) eventId!: string;
  @IsOptional() @IsEmail() @MaxLength(254) email?: string;
  @IsOptional() @IsString() @MaxLength(2048) eventSourceUrl?: string;
  @IsOptional() @IsString() @MaxLength(200) fbp?: string;
  @IsOptional() @IsString() @MaxLength(500) fbc?: string;
  @IsOptional() @IsString() @MaxLength(500) ttclid?: string;
  @IsOptional() @IsString() @MaxLength(200) ttp?: string;
  @IsOptional() @IsString() @MaxLength(100) ga4ClientId?: string;
  @IsOptional() @IsBoolean() ga4BrowserFired?: boolean;
}

/** Operator settings (console Settings → Tracking). */
@Controller('settings/own-tracking')
@UseGuards(CentralSessionAuthGuard, RolesGuard)
export class OwnTrackingSettingsController {
  constructor(
    private readonly tracking: OwnTrackingService,
    private readonly audit: AuditService,
  ) {}

  @Get()
  @Roles(...READ_ROLES)
  get() {
    return this.tracking.getPublic();
  }

  /** Audit carries the public view only — the secret is never in it. */
  @Patch()
  @Roles('SUPERADMIN')
  async update(
    @Body() dto: UpdateOwnTrackingDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    const before = this.tracking.getPublic();
    // P12-C: when settings.secret is on, the audit row
    // lands in-tx (D1, public views only) and record() is skipped.
    const ctx = this.tracking.secretWritesEnabled()
      ? { actor: user, before }
      : undefined;
    const next = await this.tracking.update(dto, ctx);
    if (!ctx) {
      await this.audit.record({
        actorId: user?.id,
        action: 'settings.own-tracking.update',
        entity: 'PlatformSetting',
        entityId: OWN_TRACKING_SETTING_KEY,
        before,
        after: next,
      });
    }
    return next;
  }
}

/**
 * Public surface for the landing + console browser tags. No auth guard
 * (same pattern as PublicBrandingController): the config carries only
 * browser-safe ids that are printed into page HTML anyway, and the
 * event relay is allowlisted + rate-limited per IP. Secrets never
 * appear in either response.
 */
@Controller('public')
export class PublicOwnTrackingController {
  constructor(
    private readonly tracking: OwnTrackingService,
    private readonly rateLimit: RedisRateLimitService,
  ) {}

  @Get('tracking-config')
  @Header('Cache-Control', 'public, max-age=300')
  config() {
    return this.tracking.getBrowserConfig();
  }

  /**
   * Server copy of a browser conversion (Meta CAPI / TikTok Events API
   * / GA4 MP) sharing the browser event_id for dedup. Fire-and-forget
   * from the client; dispatch failures never surface as signup errors.
   */
  @Post('tracking-event')
  @HttpCode(202)
  async event(
    @Body() dto: OwnTrackingEventDto,
    @Req()
    req: {
      ip?: string;
      headers?: Record<string, string | string[] | undefined>;
      socket?: { remoteAddress?: string };
    },
  ) {
    const ip = clientIpFromRequest(req);
    await this.rateLimit.assert(`own-tracking:ip:${ip}`, 30, 60_000);
    const userAgent = req.headers?.['user-agent'];
    return this.tracking.dispatch({
      ...dto,
      ip: ip === 'unknown' ? undefined : ip,
      userAgent: typeof userAgent === 'string' ? userAgent : undefined,
    });
  }
}
