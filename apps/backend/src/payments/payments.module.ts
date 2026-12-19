import { Module } from '@nestjs/common';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { CodMismatchModule } from '../cod-mismatch/cod-mismatch.module';
import { CustomerCreditModule } from '../customer-credit/customer-credit.module';
import { AccountingModule } from '../accounting/accounting.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';
import { RealtimeModule } from '../realtime/realtime.module';

@Module({
  // DatabaseModule + ClosureFlagsModule for the flag-gated
  // Drizzle read path ('payments.reads', packet16-G). Safe
  // while off: lazy pool, fail-to-Prisma.
  imports: [
    // WS-first topic publishers (ADR-010).
    RealtimeModule,
    CodMismatchModule,
    CustomerCreditModule,
    AccountingModule,
    DatabaseModule,
    ClosureFlagsModule,
    // Packet40-B: findAll/getPaymentSettings shadow, companions OFF.
    ShadowModule,
  ],
  controllers: [PaymentsController],
  providers: [PaymentsService],
})
export class PaymentsModule {}
