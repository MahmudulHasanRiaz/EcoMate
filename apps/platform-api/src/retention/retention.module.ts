import { Module } from '@nestjs/common';
import {
  ClosureFlagsModule,
  PlatformDatabaseModule,
} from '../database';
import { MediaModule } from '../media/media.module';
import { PrismaModule } from '../prisma/prisma.module';
import { RetentionService } from './retention.service';

@Module({
  imports: [
    PrismaModule,
    MediaModule,
    // retention.reads dual-path (flag OFF = Prisma; pool is lazy).
    PlatformDatabaseModule,
    ClosureFlagsModule,
  ],
  providers: [RetentionService],
  exports: [RetentionService],
})
export class RetentionModule {}
