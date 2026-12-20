import { Module } from '@nestjs/common';
import { PlatformDatabaseModule } from '../database';
import { AdDispatchController } from './ad-dispatch.controller';
import { AdDispatchService } from './ad-dispatch.service';
import { AdSenderRegistry } from './ad-sender.registry';

@Module({
  // Prisma, audit and settings are all global modules.
  // ad-dispatch.reads dual-path (flag OFF = Prisma; lazy pool).
  imports: [PlatformDatabaseModule],
  controllers: [AdDispatchController],
  providers: [AdDispatchService, AdSenderRegistry],
  exports: [AdDispatchService],
})
export class AdDispatchModule {}
