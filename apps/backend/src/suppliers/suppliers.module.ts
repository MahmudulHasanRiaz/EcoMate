import { Module } from '@nestjs/common';
import { SuppliersService } from './suppliers.service';
import { SuppliersController } from './suppliers.controller';
import { PrismaModule } from '../prisma/prisma.module';
import { AccountingModule } from '../accounting/accounting.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle read path ('suppliers.reads' via
 * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_SUPPLIERS_READS, gated by the
 * DRIZZLE_DATABASE_ENABLED master switch). Safe while flags are off:
 * DatabaseService construction never connects — the pg pool is
 * created lazily on the first withTenant call, which only happens
 * when the closure is enabled.
 * 'suppliers.reads' registration in closure-flags.registry.ts and
 * its DRIZZLE_CLOSURE_SUPPLIERS_READS(+_TENANTS) companions in
 * docker-compose.yml, .env.example, apps/backend/.env.example and
 * portainer/portainer-stack.json are integrated by the packet
 * coordinator (change-completeness rule); defaults are off
 * (fail-to-Prisma). PrismaModule is @Global but was already imported
 * here before this conversion (AccountingModule chain); it is kept
 * as-is rather than churned in a read-path batch.
 */
@Module({
  imports: [PrismaModule, AccountingModule, DatabaseModule, ClosureFlagsModule],
  controllers: [SuppliersController],
  providers: [SuppliersService],
  exports: [SuppliersService],
})
export class SuppliersModule {}
