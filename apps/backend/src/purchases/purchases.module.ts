import { Module } from '@nestjs/common';
import { PurchasesService } from './purchases.service';
import { PurchasesController } from './purchases.controller';
import { PrismaModule } from '../prisma/prisma.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';

@Module({
  // DatabaseModule + ClosureFlagsModule: 'purchases.reads' dual-path
  // (default OFF, lazy pool — flag-off boot unchanged).
  imports: [PrismaModule, DatabaseModule, ClosureFlagsModule],
  controllers: [PurchasesController],
  providers: [PurchasesService],
  exports: [PurchasesService],
})
export class PurchasesModule {}
