import { Module } from '@nestjs/common';
import { CodMismatchService } from './cod-mismatch.service';
import { CodMismatchController } from './cod-mismatch.controller';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';

/**
 * DatabaseModule + ClosureFlagsModule imported for the
 * closure-flag-gated Drizzle read path ('cod-mismatch.reads',
 * packet16-H). Safe while off: lazy pool, fail-to-Prisma.
 */
@Module({
  imports: [DatabaseModule, ClosureFlagsModule],
  controllers: [CodMismatchController],
  providers: [CodMismatchService],
  exports: [CodMismatchService],
})
export class CodMismatchModule {}
