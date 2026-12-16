import { Controller, Get, Post, UseGuards } from '@nestjs/common';
import { Public } from '../common/decorators/public.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { SkipTenant } from '../tenancy/skip-tenant.decorator';
import { SkipSubscription } from '../tenancy/skip-subscription.decorator';
import { TenantEntitlementsService } from '../tenancy/tenant-entitlements.service';
import { TenantRegistrySyncService } from '../tenancy/tenant-registry-sync.service';
import { PlatformServiceTokenGuard } from './platform-service-token.guard';
import { TenantLimitsService } from './tenant-limits.service';

@SkipSubscription()
@Controller('entitlements')
export class EntitlementsController {
  constructor(
    private readonly entitlements: TenantEntitlementsService,
    private readonly limits: TenantLimitsService,
    private readonly registrySync: TenantRegistrySyncService,
  ) {}

  // Staff-only: tenant plan/usage metadata, read by the admin layout. No
  // storefront or POS caller; customers have no use for it.
  // Cashier included: the dashboard Subscription card/banner (visible to
  // every role) reads /me, and the hub Overview reads /usage. Both are
  // read-only plan metadata; billing reads stay employee-and-up.
  @Roles('superadmin', 'admin', 'employee', 'cashier')
  @Get('me')
  async getMine() {
    return {
      ...(this.entitlements.getSnapshot() ?? {}),
      quotaState: await this.entitlements.getQuotaState(),
      trustedPostpaid: this.entitlements.getTrustedPostpaid(),
    };
  }

  @Roles('superadmin', 'admin', 'employee', 'cashier')
  @Get('usage')
  getUsage() {
    return this.limits.getUsageSnapshot();
  }

  @Public()
  @Get('public')
  getPublic() {
    return {
      planName: this.entitlements.getPlanName(),
      features: this.entitlements.getActiveFeatures(),
      accessState: this.entitlements.getAccessState(),
    };
  }

  /**
   * Platform → tenant push: pull the registry again now instead of waiting for
   * the next poll. The platform calls this on every instance after a plan,
   * subscription or domain change.
   */
  @Public()
  @SkipTenant()
  @UseGuards(PlatformServiceTokenGuard)
  @Post('refresh')
  async refresh() {
    const refreshed = await this.registrySync.refreshNow();
    this.entitlements.clearQuotaCache();
    return { refreshed, ...this.registrySync.getStatus() };
  }
}
