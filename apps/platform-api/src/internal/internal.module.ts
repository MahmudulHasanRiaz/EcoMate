import { Module } from '@nestjs/common';
import { BillingModule } from '../billing/billing.module';
import { DomainConfigModule } from '../config/domain-config.module';
import { EmailBalanceModule } from '../email-balance/email-balance.module';
import { SmsBalanceModule } from '../sms-balance/sms-balance.module';
import { RetentionModule } from '../retention/retention.module';
import { TenantsModule } from '../tenants/tenants.module';
import { ClosureFlagsModule, PlatformDatabaseModule } from '../database';
import { InternalController } from './internal.controller';
import { InternalServiceGuard } from './internal-service.guard';

@Module({
  imports: [
    // internal.reads dual-path (flag OFF = Prisma; lazy pool).
    PlatformDatabaseModule,
    ClosureFlagsModule,
    BillingModule,
    TenantsModule,
    EmailBalanceModule,
    SmsBalanceModule,
    DomainConfigModule,
    RetentionModule,
  ],
  controllers: [InternalController],
  providers: [InternalServiceGuard],
})
export class InternalModule {}
