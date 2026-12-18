import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { PrismaModule } from '../../prisma/prisma.module';
import { StorageService } from '../../storage/storage.service';
import { MediaQueueService } from './media-queue.service';
import { MediaQueueProcessor } from './media-queue.processor';
import { processorsEnabled } from '../../common/worker-mode';
import { DatabaseModule } from '../../database/database.module';
import { ClosureFlagsModule } from '../../database/flags';
import { ShadowModule } from '../../database/shadow';

@Module({
  imports: [
    BullModule.registerQueue({ name: 'media' }),
    PrismaModule,
    DatabaseModule,
    ClosureFlagsModule,
    // Packet62-G shadow (OFF): media.queue-scans dual-read
    // compare; construction parses env only, defaults OFF.
    ShadowModule,
  ],
  providers: [
    MediaQueueService,
    // Worker split (WORKER_MODE): the processor runs only in `worker`/`all`
    // modes. In `api` mode the queue itself (registerQueue above) stays —
    // HTTP paths must still enqueue — but no BullMQ Worker is created.
    ...(processorsEnabled() ? [MediaQueueProcessor] : []),
    StorageService,
  ],
  exports: [MediaQueueService],
})
export class MediaQueueModule {}
