import { Module } from '@nestjs/common';
import { BillingModule } from '../billing/billing.module';
import {
  ClosureFlagsModule,
  PlatformDatabaseModule,
} from '../database';
import { DomainConfigModule } from '../config/domain-config.module';
import { EmailBalanceModule } from '../email-balance/email-balance.module';
import { SmsBalanceModule } from '../sms-balance/sms-balance.module';
import { EncryptionModule } from '../common/encryption.module';
import { DomainsModule } from '../domains/domains.module';
import { ExternalStoresModule } from '../external-stores/external-stores.module';
import { AlertsModule } from '../observability/alerts.module';
import { PricingModule } from '../pricing/pricing.module';
import { ExportProgressRegistry } from './export-progress.registry';
import { ImpersonationService } from './impersonation.service';
import { TenantLifecycleService } from './tenant-lifecycle.service';
import { TenantsController } from './tenants.controller';
import { PublicTenantLookupController } from './public-tenant-lookup.controller';
import { TenantsService } from './tenants.service';

@Module({
  imports: [
    BillingModule,
    DomainConfigModule,
    DomainsModule,
    AlertsModule,
    EmailBalanceModule,
    SmsBalanceModule,
    EncryptionModule,
    ExternalStoresModule,
    PricingModule,
    // tenants.reads dual-path (flag OFF = Prisma; construction never
    // connects — the pool is lazy and closure flags fail to Prisma).
    PlatformDatabaseModule,
    ClosureFlagsModule,
  ],
  controllers: [TenantsController, PublicTenantLookupController],
  providers: [
    TenantsService,
    TenantLifecycleService,
    ImpersonationService,
    ExportProgressRegistry,
  ],
  exports: [
    TenantsService,
    TenantLifecycleService,
    ImpersonationService,
    ExportProgressRegistry,
  ],
})
export class TenantsModule {}
