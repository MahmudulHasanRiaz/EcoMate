import { Module } from '@nestjs/common';
import { PurchasesService } from './purchases.service';
import { PurchasesController } from './purchases.controller';
import { PrismaModule } from '../prisma/prisma.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';
import { StoresModule } from '../stores/stores.module';

@Module({
  // DatabaseModule + ClosureFlagsModule: 'purchases.reads' dual-path
  // (default OFF, lazy pool — flag-off boot unchanged).
  // StoresModule: StockStatusSyncService for packet24 GRN
  // post-commit notify (inventory pattern; already loaded via
  // StockModule, Nest dedupes the instance).
  imports: [PrismaModule, DatabaseModule, ClosureFlagsModule, ShadowModule, StoresModule],
  controllers: [PurchasesController],
  providers: [PurchasesService],
  exports: [PurchasesService],
})
export class PurchasesModule {}
