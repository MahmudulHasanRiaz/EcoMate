import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { Roles } from '../common/decorators/roles.decorator';
import { OwnScoped } from '../common/decorators/own-scoped.decorator';
import { Public } from '../common/decorators/public.decorator';
import { RequiresFeature } from '@ecomate/feature-flags';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { RateLimitPolicy } from '../common/rate-limit/rate-limit-policy.decorator';
import { ReferralsService } from './referrals.service';
import { ClaimReferralDto } from './dto/claim-referral.dto';
import { ReferralSettingsDto, SetReferralActiveDto } from './dto/referral-settings.dto';

/**
 * One feature = one flag (Boss 2026-12-09): the whole referral feature —
 * storefront customer side AND admin manage side — is gated by the single
 * storefront-group add-on flag `storefront_referral` (requires storefront).
 * The legacy `admin_referrals` flag is being consolidated away; do not
 * reintroduce it here.
 */
const REFERRAL_FEATURE = 'storefront_referral';

@Controller('referrals')
export class ReferralsController {
  constructor(private readonly referralsService: ReferralsService) {}

  @Roles('superadmin', 'admin', 'employee')
  @RequiresFeature(REFERRAL_FEATURE)
  @Get()
  async findAll(@Query('page') page?: string, @Query('perPage') perPage?: string) {
    return this.referralsService.findAll(
      page ? parseInt(page) : 1,
      perPage ? parseInt(perPage) : 20,
    );
  }

  @Roles('superadmin', 'admin')
  @RequiresFeature(REFERRAL_FEATURE)
  @Get('settings')
  async getSettings() {
    return this.referralsService.getSettings();
  }

  @Roles('superadmin', 'admin')
  @RequiresFeature(REFERRAL_FEATURE)
  @Patch('settings')
  async updateSettings(@Body() dto: ReferralSettingsDto) {
    return this.referralsService.updateSettings(dto);
  }

  @OwnScoped()
  @RequiresFeature(REFERRAL_FEATURE)
  @Get('my')
  async getMyReferral(@CurrentUser() user: { userId: string }) {
    return this.referralsService.getOrCreateReferral(user.userId);
  }

  @Public()
  @RequiresFeature(REFERRAL_FEATURE)
  @Get('validate/:code')
  async validateCode(@Param('code') code: string) {
    return this.referralsService.validateCode(code);
  }

  @Public()
  @RequiresFeature(REFERRAL_FEATURE)
  @RateLimitPolicy('checkout')
  @Post('claim')
  async claimReferral(@Body() dto: ClaimReferralDto) {
    return this.referralsService.claimReferral(dto);
  }

  @Roles('superadmin', 'admin', 'employee')
  @RequiresFeature(REFERRAL_FEATURE)
  @Get(':id')
  async findOne(@Param('id') id: string) {
    return this.referralsService.findOne(id);
  }

  @Roles('superadmin', 'admin')
  @RequiresFeature(REFERRAL_FEATURE)
  @Patch(':id/active')
  async setActive(@Param('id') id: string, @Body() dto: SetReferralActiveDto) {
    return this.referralsService.setActive(id, dto.isActive);
  }

  @Roles('superadmin', 'admin', 'employee')
  @RequiresFeature(REFERRAL_FEATURE)
  @Get(':id/leads')
  async findLeads(
    @Param('id') id: string,
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
  ) {
    return this.referralsService.findLeads(
      id,
      page ? parseInt(page) : 1,
      perPage ? parseInt(perPage) : 20,
    );
  }

  /** Manual qualify/issue from admin when an order was placed offline. */
  @Roles('superadmin', 'admin')
  @RequiresFeature(REFERRAL_FEATURE)
  @Post('leads/:leadId/convert')
  async convertLead(@Param('leadId') leadId: string) {
    return this.referralsService.convertLead(leadId);
  }
}
