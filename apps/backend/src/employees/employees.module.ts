import { Module } from '@nestjs/common';
import { EmployeesService } from './employees.service';
import { EmployeesController } from './employees.controller';
import { EmployeeBankAccountsController } from './employees-bank-accounts.controller';
import { PrismaModule } from '../prisma/prisma.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle read path ('employees.reads' via
 * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_EMPLOYEES_READS, gated by the
 * DRIZZLE_DATABASE_ENABLED master switch). Safe while flags are off:
 * DatabaseService construction never connects — the pg pool is
 * created lazily on the first withTenant call, which only happens
 * when the closure is enabled. 'employees.reads' is already
 * registered in closure-flags.registry.ts; defaults are off
 * (fail-to-Prisma) and must stay off until the DEC-22 golden proof,
 * including Decimal salary equivalence, passes.
 */
@Module({
  imports: [PrismaModule, DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [EmployeesController, EmployeeBankAccountsController],
  providers: [EmployeesService],
  exports: [EmployeesService],
})
export class EmployeesModule {}
