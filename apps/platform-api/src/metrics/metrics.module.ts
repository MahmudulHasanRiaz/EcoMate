import { Module } from '@nestjs/common';
import {
  ClosureFlagsModule,
  PlatformDatabaseModule,
} from '../database';
import { METRICS_CLOCK } from './metrics.clock';
import { MetricsController } from './metrics.controller';
import { MetricsService } from './metrics.service';

@Module({
  // metrics.reads dual-path (flag OFF = Prisma; pool is lazy).
  imports: [PlatformDatabaseModule, ClosureFlagsModule],
  controllers: [MetricsController],
  providers: [
    MetricsService,
    { provide: METRICS_CLOCK, useValue: () => new Date() },
  ],
  exports: [MetricsService],
})
export class MetricsModule {}
