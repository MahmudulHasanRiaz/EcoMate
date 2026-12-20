import { Global, Module } from '@nestjs/common';
import { TenantGuard } from './tenant.guard';
import { TenantMiddleware } from './tenant.middleware';
import { TenantPrismaManager } from './tenant-prisma.manager';
import { TenantRegistryService } from './tenant-registry.service';
import { TenantRegistrySyncService } from './tenant-registry-sync.service';
import { RlsCoverageService } from './rls-coverage.service';
import { TenantEntitlementsService } from './tenant-entitlements.service';
import { TenantSubscriptionGuard } from './tenant-subscription.guard';
import { TenantResolveController } from './tenant-resolve.controller';
import { InternalRegistryController } from './internal-registry.controller';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';
import { RealtimeModule } from '../realtime/realtime.module';

@Global()
@Module({
  // 'feature-flags.reads' quota-count dual-path (packet15-H);
  // DatabaseModule/ClosureFlagsModule import nothing from tenancy
  // (no cycle), pool is lazy, flag-off boot unchanged.
  imports: [
    // WS-first topic publishers (ADR-010).
    RealtimeModule,
    DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [TenantResolveController, InternalRegistryController],
  providers: [
    TenantRegistryService,
    TenantRegistrySyncService,
    TenantPrismaManager,
    RlsCoverageService,
    TenantEntitlementsService,
    TenantMiddleware,
    TenantGuard,
    TenantSubscriptionGuard,
  ],
  exports: [
    TenantRegistryService,
    TenantRegistrySyncService,
    TenantPrismaManager,
    RlsCoverageService,
    TenantEntitlementsService,
    TenantMiddleware,
    TenantGuard,
    TenantSubscriptionGuard,
  ],
})
export class TenancyModule {}
