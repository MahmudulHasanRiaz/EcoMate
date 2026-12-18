import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { CustomersController } from './customers.controller';
import { CustomersService } from './customers.service';
import { CustomerLinkingService } from './customer-linking.service';
import { CustomerAddressService } from './customer-address.service';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle paths ('customers.reads' +
 * packet18c 'customers.writes' via
 * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_CUSTOMERS_READS, gated by the
 * DRIZZLE_DATABASE_ENABLED master switch). Safe while flags are
 * off: DatabaseService construction never connects — the pg pool
 * is created lazily on the first withTenant call, which only
 * happens when the closure is enabled.
 * The 'customers.reads' registry entry +
 * DRIZZLE_CLOSURE_CUSTOMERS_READS (+_TENANTS) companions in
 * docker-compose.yml, .env.example, apps/backend/.env.example and
 * portainer/portainer-stack.json land in the integration packet
 * (change-completeness rule); defaults are off (fail-to-Prisma).
 * Existing PrismaModule import is kept as-is.
 */
@Module({
  imports: [PrismaModule, DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [CustomersController],
  providers: [CustomersService, CustomerLinkingService, CustomerAddressService],
  exports: [CustomersService, CustomerLinkingService, CustomerAddressService],
})
export class CustomersModule {}
