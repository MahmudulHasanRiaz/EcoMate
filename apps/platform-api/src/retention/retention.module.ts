import { Module } from '@nestjs/common';
import {
  PlatformDatabaseModule,
} from '../database';
import { MediaModule } from '../media/media.module';
import { RetentionService } from './retention.service';

@Module({
  imports: [
    MediaModule,
    // retention.reads dual-path (flag OFF = Prisma; pool is lazy).
    PlatformDatabaseModule,
    ],
  providers: [RetentionService],
  exports: [RetentionService],
})
export class RetentionModule {}
