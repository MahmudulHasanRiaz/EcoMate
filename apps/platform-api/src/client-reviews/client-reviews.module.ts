import { Module } from '@nestjs/common';
import {
  ClosureFlagsModule,
  PlatformDatabaseModule,
} from '../database';
import { ClientReviewsController } from './client-reviews.controller';
import { ClientReviewsService } from './client-reviews.service';
import { PublicClientReviewsController } from './public-client-reviews.controller';

@Module({
  imports: [
    // client-reviews.reads dual-path (flag OFF = Prisma; construction never
    // connects — the pool is lazy and closure flags fail to Prisma).
    PlatformDatabaseModule,
    ClosureFlagsModule,
  ],
  controllers: [ClientReviewsController, PublicClientReviewsController],
  providers: [ClientReviewsService],
  exports: [ClientReviewsService],
})
export class ClientReviewsModule {}
