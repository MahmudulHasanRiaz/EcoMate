import { Logger, Module, OnModuleInit } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';
import { AccountingService } from './accounting.service';
import { AccountingController } from './accounting.controller';
import { AccountingEnabledGuard } from './accounting-enabled.guard';
import { PaymentJournalService } from './payment-journal.service';
import { PrismaModule } from '../prisma/prisma.module';
import { FinancialPeriodsModule } from '../financial-periods/financial-periods.module';
import { FinancialPeriodsService } from '../financial-periods/financial-periods.service';

@Module({
  imports: [
    PrismaModule,
    FinancialPeriodsModule,
    DatabaseModule,
    ClosureFlagsModule,
    ShadowModule,
  ],
  controllers: [AccountingController],
  providers: [AccountingService, AccountingEnabledGuard, PaymentJournalService],
  exports: [AccountingService, AccountingEnabledGuard, PaymentJournalService],
})
export class AccountingModule implements OnModuleInit {
  private readonly logger = new Logger(AccountingModule.name);

  constructor(private financialPeriods: FinancialPeriodsService) {}

  async onModuleInit() {
    try {
      const { created, existing } =
        await this.financialPeriods.ensureCurrentYearPeriods();

      if (created > 0) {
        this.logger.log(
          `Ensured accounting periods for the current year: ${created} created, ${existing} already present`,
        );
      } else {
        this.logger.debug(
          `Accounting periods already present for the current year (${existing})`,
        );
      }
    } catch (err: any) {
      // Bootstrap must never crash the app: accounting stays gated by
      // AccountingEnabledGuard on SystemSetting.accounting_enabled.
      this.logger.error(
        `Failed to ensure current-year accounting periods: ${err?.message ?? err}`,
      );
    }
  }
}
