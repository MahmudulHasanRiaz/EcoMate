import { Module } from '@nestjs/common';
import { CodMismatchService } from './cod-mismatch.service';
import { CodMismatchController } from './cod-mismatch.controller';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * DatabaseModule + ClosureFlagsModule imported for the
 * closure-flag-gated Drizzle read path ('cod-mismatch.reads',
 * packet16-H). Safe while off: lazy pool, fail-to-Prisma.
 */
@Module({
  imports: [DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [CodMismatchController],
  providers: [CodMismatchService],
  exports: [CodMismatchService],
})
export class CodMismatchModule {}
