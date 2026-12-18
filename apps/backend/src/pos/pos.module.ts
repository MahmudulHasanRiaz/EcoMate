import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';
import { SessionsController } from './sessions.controller';
import { SessionsService } from './sessions.service';
import { PosOrdersController } from './pos-orders.controller';
import { PosOrdersService } from './pos-orders.service';
import { MediaModule } from '../media/media.module';
import { TrackingModule } from '../tracking/tracking.module';
import { CommissionsModule } from '../commissions/commissions.module';
import { CustomersModule } from '../customers/customers.module';
import { SalesChannelModule } from '../sales-channel/sales-channel.module';
import { AccountingModule } from '../accounting/accounting.module';
import { StoresModule } from '../stores/stores.module';

@Module({
  imports: [
    MediaModule,
    TrackingModule,
    CommissionsModule,
    CustomersModule,
    SalesChannelModule,
    AccountingModule,
    // Packet24-C: StockStatusSyncService for pos.sale-create notify.
    StoresModule,
    DatabaseModule,
    ClosureFlagsModule,
    // Packet40-B: session reads dual-read shadow, companions OFF.
    ShadowModule,
  ],
  controllers: [SessionsController, PosOrdersController],
  providers: [SessionsService, PosOrdersService],
})
export class PosModule {}
