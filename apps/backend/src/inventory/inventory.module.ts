import { Module } from '@nestjs/common';
import { InventoryController } from './inventory.controller';
import { PhysicalInventoryController } from './physical-inventory.controller';
import { InventoryService } from './inventory.service';
import { ManagedStockLedgerService } from './managed-stock-ledger.service';
import { ReconciliationFinderService } from '../reconciliation/reconciliation-finder.service';
import { ReconciliationApplyService } from '../reconciliation/reconciliation-apply.service';
import { ReconciliationFixAllService } from '../reconciliation/reconciliation-fix-all.service';
import { Q8SettleService } from '../reconciliation/q8-settle.service';
import { BackupModule } from '../backup/backup.module';
import { StockModule } from '../stock/stock.module';
import { StoresModule } from '../stores/stores.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';
import { RealtimeModule } from '../realtime/realtime.module';

@Module({
  controllers: [InventoryController, PhysicalInventoryController],
  providers: [
    InventoryService,
    ManagedStockLedgerService,
    ReconciliationFinderService,
    ReconciliationApplyService,
    ReconciliationFixAllService,
    Q8SettleService,
  ],
  exports: [
    InventoryService,
    ManagedStockLedgerService,
    ReconciliationFinderService,
    ReconciliationApplyService,
    ReconciliationFixAllService,
    Q8SettleService,
  ],
  // P5: inventory writers notify StockStatusSyncService post-commit.
  // DatabaseModule + ClosureFlagsModule: 'inventory.reads' dual-path
  // (default OFF, lazy pool — flag-off boot unchanged).
  imports: [
    // WS-first topic publishers (ADR-010).
    RealtimeModule,
    StockModule, BackupModule, StoresModule, DatabaseModule, ClosureFlagsModule, ShadowModule],
})
export class InventoryModule {}
