import { Module, Global } from '@nestjs/common';
import { StockService } from './stock.service';
import { StockRouterService } from './stock-router.service';
import { CostingLotService } from './costing-lot.service';
import { CancelReturnStockService } from './cancel-return-stock.service';
import { OrderStockDeductService } from './order-stock-deduct.service';
import { StockReconciliationService } from './stock-reconciliation.service';
import { StoresModule } from '../stores/stores.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

@Global()
@Module({
  // P5: choke-point stock notify resolves StockStatusSyncService from here.
  // Acyclic: StoresModule imports only PrismaModule + its own queues.
  // DatabaseModule + ClosureFlagsModule are imported for the
  // packet10 'stock.reads' dual-path read cluster (flag-off by
  // default; DatabaseService construction never connects — the
  // pg pool is lazy — so flag-off boot is unchanged).
  imports: [StoresModule, RealtimeModule, DatabaseModule, ClosureFlagsModule, ShadowModule],
  providers: [
    StockService,
    StockRouterService,
    CostingLotService,
    CancelReturnStockService,
    OrderStockDeductService,
    StockReconciliationService,
  ],
  exports: [
    StockService,
    StockRouterService,
    CostingLotService,
    CancelReturnStockService,
    OrderStockDeductService,
    StockReconciliationService,
  ],
})
export class StockModule {}
