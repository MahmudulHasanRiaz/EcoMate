import { Module } from '@nestjs/common';
import { AccountsService } from './accounts.service';
import { AccountsController } from './accounts.controller';
import { AccountingEnabledGuard } from '../accounting/accounting-enabled.guard';
import { PrismaModule } from '../prisma/prisma.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * DatabaseModule + ClosureFlagsModule imported for the
 * closure-flag-gated Drizzle read path ('accounts.reads',
 * packet16-E). Safe while off: lazy pool, fail-to-Prisma.
 */
@Module({
  imports: [PrismaModule, DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [AccountsController],
  providers: [AccountsService, AccountingEnabledGuard],
  exports: [AccountsService],
})
export class AccountsModule {}
