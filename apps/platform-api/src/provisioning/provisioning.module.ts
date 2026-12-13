import { Global, Module } from '@nestjs/common';
import { BillingModule } from '../billing/billing.module';
import { DomainConfigModule } from '../config/domain-config.module';
import { EmailBalanceModule } from '../email-balance/email-balance.module';
import { SmsBalanceModule } from '../sms-balance/sms-balance.module';
import { ProvisioningService } from './provisioning.service';

@Global()
@Module({
  // BillingModule: direct-purchase signup creates its invoice (and
  // zero-total activation) during provisioning. No cycle back —
  // BillingModule never imports ProvisioningModule.
  imports: [
    DomainConfigModule,
    EmailBalanceModule,
    SmsBalanceModule,
    BillingModule,
  ],
  providers: [ProvisioningService],
  exports: [ProvisioningService],
})
export class ProvisioningModule {}
