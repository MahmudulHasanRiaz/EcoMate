import { Module } from '@nestjs/common';
import { CheckoutLeadsController } from './checkout-leads.controller';
import { CheckoutLeadsService } from './checkout-leads.service';
import { CustomersModule } from '../customers/customers.module';
import { SalesChannelModule } from '../sales-channel/sales-channel.module';
import { TrackingModule } from '../tracking/tracking.module';
import { AccountingModule } from '../accounting/accounting.module';
import { OrdersModule } from '../orders/orders.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle paths ('checkout-leads.reads' +
 * packet18c 'checkout-leads.writes'
 * via DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_CHECKOUT_LEADS_READS,
 * gated by the DRIZZLE_DATABASE_ENABLED master switch). Safe
 * while flags are off: DatabaseService construction never
 * connects — the pg pool is created lazily on the first
 * withTenant call, which only happens when the closure is
 * enabled. The 'checkout-leads.reads' registry entry +
 * DRIZZLE_CLOSURE_CHECKOUT_LEADS_READS (+_TENANTS) companions in
 * docker-compose.yml, .env.example, apps/backend/.env.example
 * and portainer/portainer-stack.json land in the integration
 * packet (change-completeness rule); defaults are off
 * (fail-to-Prisma).
 */

@Module({
  controllers: [CheckoutLeadsController],
  providers: [CheckoutLeadsService],
  exports: [CheckoutLeadsService],
  imports: [
    CustomersModule,
    TrackingModule,
    SalesChannelModule,
    AccountingModule,
    OrdersModule,
    DatabaseModule,
    ClosureFlagsModule,
    // Packet40-B: findAll/findOne dual-read shadow, companions OFF.
    ShadowModule,
  ],
})
export class CheckoutLeadsModule {}
