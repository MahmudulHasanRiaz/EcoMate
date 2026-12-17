import { Module } from '@nestjs/common';
import { DiscountsController } from './discounts.controller';
import { DiscountsService } from './discounts.service';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';

/**
 * DatabaseModule + ClosureFlagsModule for the flag-gated Drizzle
 * admin read path ('discounts.reads', default off). Evaluation
 * money path stays on Prisma. Construction never connects.
 */
@Module({
  imports: [DatabaseModule, ClosureFlagsModule],
  controllers: [DiscountsController],
  providers: [DiscountsService],
  exports: [DiscountsService],
})
export class DiscountsModule {}
