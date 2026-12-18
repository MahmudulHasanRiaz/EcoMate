import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { HrPaymentsService } from './hr-payments.service';
import { HrPaymentsController } from './hr-payments.controller';
import { PrismaModule } from '../prisma/prisma.module';
import { AccountingModule } from '../accounting/accounting.module';

@Module({
  imports: [PrismaModule, AccountingModule, DatabaseModule, ClosureFlagsModule],
  controllers: [HrPaymentsController],
  providers: [HrPaymentsService],
  exports: [HrPaymentsService],
})
export class HrPaymentsModule {}
