import { Module } from '@nestjs/common';
import { RefundsController } from './refunds.controller';
import { RefundsService } from './refunds.service';
import { CodMismatchModule } from '../cod-mismatch/cod-mismatch.module';
import { DispatchCancelModule } from '../dispatch-cancel/dispatch-cancel.module';
import { RefundPermissionGuard } from './refund-permission.guard';
import { AccountingModule } from '../accounting/accounting.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';
import { RealtimeModule } from '../realtime/realtime.module';

@Module({
  // DatabaseModule + ClosureFlagsModule: 'refunds.reads' dual-path
  // (default OFF, lazy pool — flag-off boot unchanged).
  imports: [
    // WS-first topic publishers (ADR-010).
    RealtimeModule,
    CodMismatchModule,
    DispatchCancelModule,
    AccountingModule,
    DatabaseModule,
    ClosureFlagsModule,
    ShadowModule,
  ],
  controllers: [RefundsController],
  providers: [RefundsService, RefundPermissionGuard],
})
export class RefundsModule {}
