import { Module } from '@nestjs/common';
import { ExpenseCategoriesController } from './expense-categories.controller';
import { ExpenseCategoriesService } from './expense-categories.service';
import { PrismaModule } from '../prisma/prisma.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle read path ('expense-categories.reads'
 * via DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_EXPENSE_CATEGORIES_READS,
 * gated by the DRIZZLE_DATABASE_ENABLED master switch). Safe while
 * flags are off: DatabaseService construction never connects — the
 * pg pool is created lazily on the first withTenant call, which only
 * happens when the closure is enabled.
 * The 'expense-categories.reads' registry entry +
 * DRIZZLE_CLOSURE_EXPENSE_CATEGORIES_READS (+_TENANTS) companions in
 * docker-compose.yml, .env.example, apps/backend/.env.example and
 * portainer/portainer-stack.json land in the integration packet
 * (change-completeness rule); defaults are off (fail-to-Prisma).
 * PrismaModule is @Global but was already imported here before this
 * conversion; it is kept as-is rather than churned in a read-path
 * batch (suppliers precedent). CacheService comes from the @Global
 * CacheModule, as before.
 */
@Module({
  imports: [PrismaModule, DatabaseModule, ClosureFlagsModule],
  controllers: [ExpenseCategoriesController],
  providers: [ExpenseCategoriesService],
  exports: [ExpenseCategoriesService],
})
export class ExpenseCategoriesModule {}
