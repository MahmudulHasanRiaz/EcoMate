import { Module } from '@nestjs/common';
import { ExpensesService } from './expenses.service';
import { CompensationExpenseService } from './compensation-expense.service';
import { ExpensesController } from './expenses.controller';
import { PrismaModule } from '../prisma/prisma.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * DatabaseModule + ClosureFlagsModule for the flag-gated Drizzle
 * read path ('expenses.reads', default off, fail-to-Prisma).
 * Construction never connects (lazy pool).
 */
@Module({
  imports: [PrismaModule, RealtimeModule, DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [ExpensesController],
  providers: [ExpensesService, CompensationExpenseService],
  exports: [ExpensesService, CompensationExpenseService],
})
export class ExpensesModule {}
