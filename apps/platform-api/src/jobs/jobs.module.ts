import { Module } from '@nestjs/common';
import { BillingModule } from '../billing/billing.module';
import {
  ClosureFlagsModule,
  PlatformDatabaseModule,
} from '../database';
import { DomainConfigModule } from '../config/domain-config.module';
import { EmailBalanceModule } from '../email-balance/email-balance.module';
import { SmsBalanceModule } from '../sms-balance/sms-balance.module';
import { RetentionModule } from '../retention/retention.module';
import { AlertsModule } from '../observability/alerts.module';
import { ObservabilityModule } from '../observability/observability.module';
import { PlanChangeRequestsModule } from '../plan-change-requests/plan-change-requests.module';
import { PricingModule } from '../pricing/pricing.module';
import { TenantsModule } from '../tenants/tenants.module';
import { BillingJobsService } from './billing-jobs.service';
import { JobFailureWatcherService } from './job-failure-watcher.service';
import { JobsController } from './jobs.controller';
import { QuotesService } from '../billing/quotes.service';
import { TlsHealthService } from './tls-health.service';

@Module({
  imports: [
    // jobs.writes dual-path (flag OFF = Prisma; lazy pool).
    PlatformDatabaseModule,
    ClosureFlagsModule,
    BillingModule,
    TenantsModule,
    PricingModule,
    PlanChangeRequestsModule,
    AlertsModule,
    DomainConfigModule,
    EmailBalanceModule,
    SmsBalanceModule,
    ObservabilityModule,
    RetentionModule,
  ],
  controllers: [JobsController],
  // QuotesService is provided here (not in BillingModule): its deps are
  // PlatformPrismaService + AuditService (both @Global()), TenantsService
  // (TenantsModule) and PricingService (PricingModule) — all already
  // imported by this module. BillingModule cannot provide it: it imports
  // neither TenantsModule nor PricingModule, and both of those import
  // BillingModule, so providing it there would need a forwardRef cycle.
  // Without this provider the full app graph does not compile
  // (BillingJobsService injects QuotesService for the expire-due job) —
  // the boot spec fails and the production container cannot start.
  providers: [BillingJobsService, TlsHealthService, JobFailureWatcherService, QuotesService],
  exports: [BillingJobsService, TlsHealthService],
})
export class JobsModule {}
