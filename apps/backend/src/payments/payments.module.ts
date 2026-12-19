import { Module } from '@nestjs/common';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { CodMismatchModule } from '../cod-mismatch/cod-mismatch.module';
import { CustomerCreditModule } from '../customer-credit/customer-credit.module';
import { AccountingModule } from '../accounting/accounting.module';
import { RealtimeModule } from '../realtime/realtime.module';

@Module({
  imports: [
    // WS-first topic publishers (ADR-010).
    RealtimeModule,
    CodMismatchModule, CustomerCreditModule, AccountingModule],
  controllers: [PaymentsController],
  providers: [PaymentsService],
})
export class PaymentsModule {}
