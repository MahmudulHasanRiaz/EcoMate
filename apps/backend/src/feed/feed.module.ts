import { Module } from '@nestjs/common';
import { FeedController } from './feed.controller';
import { FeedService } from './feed.service';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';

/**
 * DatabaseModule + ClosureFlagsModule for the closure-flag-gated
 * Drizzle read path ('feed.reads', packet13e; registry/env in the
 * integration packet, defaults off fail-to-Prisma). Pool is lazy —
 * flag-off boot unchanged.
 */
@Module({
  imports: [DatabaseModule, ClosureFlagsModule],
  controllers: [FeedController],
  providers: [FeedService],
})
export class FeedModule {}
