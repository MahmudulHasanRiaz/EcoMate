import { Module } from '@nestjs/common';
import {
  ClosureFlagsModule,
  PlatformDatabaseModule,
} from '../database';
import { PlansController } from './plans.controller';
import { PlansService } from './plans.service';
import { PublicPlansController } from './public-plans.controller';

@Module({
  imports: [
    // plans.reads dual-path (flag OFF = Prisma; construction never
    // connects — the pool is lazy and closure flags fail to Prisma).
    PlatformDatabaseModule,
    ClosureFlagsModule,
  ],
  controllers: [PlansController, PublicPlansController],
  providers: [PlansService],
  exports: [PlansService],
})
export class PlansModule {}
