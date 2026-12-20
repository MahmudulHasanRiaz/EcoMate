import { Module } from '@nestjs/common';
import { CustomerCreditService } from './customer-credit.service';
import { CustomerCreditController } from './customer-credit.controller';
import { CodMismatchModule } from '../cod-mismatch/cod-mismatch.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

@Module({
  // DatabaseModule + ClosureFlagsModule for the flag-gated
  // Drizzle read path ('customer-credit.reads', packet16-G).
  // Safe while off: lazy pool, fail-to-Prisma.
  imports: [
    CodMismatchModule,
    DatabaseModule,
    ClosureFlagsModule,
    ShadowModule,
  ],
  controllers: [CustomerCreditController],
  providers: [CustomerCreditService],
  exports: [CustomerCreditService],
})
export class CustomerCreditModule {}
