import { Module } from '@nestjs/common';
import { AuditModule } from '../common/audit.module';
import {
  PlatformDatabaseModule,
} from '../database';
import { PricingModule } from '../pricing/pricing.module';
import { FeaturesController } from './features.controller';
import { FeaturesService } from './features.service';

@Module({
  imports: [
    AuditModule,
    PricingModule,
    // features.reads dual-path (flag OFF = Prisma; construction never
    // connects — the pool is lazy and closure flags fail to Prisma).
    PlatformDatabaseModule,
    ],
  controllers: [FeaturesController],
  providers: [FeaturesService],
  exports: [FeaturesService],
})
export class FeaturesModule {}
