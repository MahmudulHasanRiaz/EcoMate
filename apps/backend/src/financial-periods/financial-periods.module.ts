import { Module } from '@nestjs/common';
import { FinancialPeriodsService } from './financial-periods.service';
import { FinancialPeriodsController } from './financial-periods.controller';
import { AccountingEnabledGuard } from '../accounting/accounting-enabled.guard';
import { PrismaModule } from '../prisma/prisma.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

@Module({
  // DatabaseModule + ClosureFlagsModule for the flag-gated
  // Drizzle read path ('financial-periods.reads', packet16-G).
  // Safe while off: lazy pool, fail-to-Prisma.
  imports: [PrismaModule, DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [FinancialPeriodsController],
  providers: [FinancialPeriodsService, AccountingEnabledGuard],
  exports: [FinancialPeriodsService],
})
export class FinancialPeriodsModule {}
