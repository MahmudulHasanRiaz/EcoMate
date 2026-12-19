import { Module } from '@nestjs/common';
import { OrdersController } from './orders.controller';
import { OrderStatusController } from './order-status.controller';
import { OrdersService } from './orders.service';
import { CustomizationService } from '../customization/customization.service';
import { OrderOthersService } from './order-others.service';
import { OrderEditLockService } from './order-edit-lock.service';
import { OrdersEventService } from './orders-event.service';
import { OrderStaffPerformanceService } from './order-staff-performance.service';
import { TrackingModule } from '../tracking/tracking.module';
import { CustomersModule } from '../customers/customers.module';
import { SalesChannelModule } from '../sales-channel/sales-channel.module';
import { InventoryModule } from '../inventory/inventory.module';
import { CouponsModule } from '../coupons/coupons.module';
import { DiscountsModule } from '../discounts/discounts.module';
import { BlockedEntriesModule } from '../blocked-entries/blocked-entries.module';
import { MarketingModule } from '../marketing/marketing.module';
import { CommissionsModule } from '../commissions/commissions.module';
import { CodMismatchModule } from '../cod-mismatch/cod-mismatch.module';
import { DispatchCancelModule } from '../dispatch-cancel/dispatch-cancel.module';
import { AccountingModule } from '../accounting/accounting.module';
import { StoresModule } from '../stores/stores.module';
import { ReferralsModule } from '../referrals/referrals.module';
import { OrderSmsModule } from '../order-sms/order-sms.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';
import { RealtimeModule } from '../realtime/realtime.module';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle read path ('orders.reads' via
 * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_ORDERS_READS, gated by
 * the DRIZZLE_DATABASE_ENABLED master switch). Safe while
 * flags are off: DatabaseService construction never connects
 * — the pg pool is created lazily on the first withTenant
 * call, which only happens when the closure is enabled.
 * The 'orders.reads' registry entry (none exists yet —
 * checked packet10) + DRIZZLE_CLOSURE_ORDERS_READS
 * (+_TENANTS) companions in docker-compose.yml,
 * .env.example, apps/backend/.env.example and
 * portainer/portainer-stack.json land in the packet10
 * integration packet (change-completeness rule); defaults
 * are off (fail-to-Prisma).
 */

@Module({
  controllers: [OrdersController, OrderStatusController],
  providers: [
    OrdersService,
    OrdersEventService,
    OrderEditLockService,
    OrderOthersService,
    OrderStaffPerformanceService,
    CustomizationService,
  ],
  exports: [
    OrdersService,
    OrderEditLockService,
    OrdersEventService,
    OrderOthersService,
    OrderStaffPerformanceService,
  ],
  imports: [RealtimeModule, 
    TrackingModule,
    CustomersModule,
    SalesChannelModule,
    InventoryModule,
    BlockedEntriesModule,
    CouponsModule,
    DiscountsModule,
    MarketingModule,
    CommissionsModule,
    CodMismatchModule,
    DispatchCancelModule,
    AccountingModule,
    // P7 §8.6: order hooks notify StoreOrderPushService post-commit
    // (acyclic: StoresModule never imports the orders module — ingest
    // resolves OrdersService lazily via ModuleRef). NO ChannelBackfillService
    // — the no-backfill contract (§3.12) forbids the upstream backfill.
    StoresModule,
    // Referral auto-issuance order hook (acyclic: ReferralsModule imports
    // nothing from orders). OrdersService injects ReferralsService
    // @Optional; the hook itself is flag/settings/trigger-conditional.
    ReferralsModule,
    // Transactional order SMS hook (acyclic: OrderSmsModule imports only
    // Prisma + its own BullMQ queue). OrdersService injects OrderSmsService
    // @Optional; the hook is opt-in per tenant template setting.
    OrderSmsModule,
    DatabaseModule,
    ClosureFlagsModule,
    // Packet40-B: orders.reads + orders.others-read shadow, OFF.
    ShadowModule,
  ],
})
export class OrdersModule {}
