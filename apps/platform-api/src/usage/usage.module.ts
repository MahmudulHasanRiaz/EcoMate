import { Module } from '@nestjs/common';
import { EmailBalanceModule } from '../email-balance/email-balance.module';
import { UsageController } from './usage.controller';
import { UsageService } from './usage.service';

@Module({
  // EmailBalanceModule is imported for the U3 email meter: refreshTenant
  // counts the current Dhaka month's ledger SEND rows (the ledger IS
  // the counter, D3). No cycle: BillingModule (which EmailBalanceModule
  // pulls in via forwardRef) does not import UsageModule.
  imports: [EmailBalanceModule],
  controllers: [UsageController],
  providers: [UsageService],
  exports: [UsageService],
})
export class UsageModule {}
