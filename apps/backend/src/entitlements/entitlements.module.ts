import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { processorsEnabled } from '../common/worker-mode';
import { TenancyModule } from '../tenancy/tenancy.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';
import { MediaModule } from '../media/media.module';
import { EntitlementsController } from './entitlements.controller';
import { InternalMediaController } from './internal-media.controller';
import { InternalUsageController } from './internal-usage.controller';
import { TenantLimitsService } from './tenant-limits.service';
import { StorageGaugeProcessor } from './storage-gauge/storage-gauge.processor';
import { StorageGaugeScheduler } from './storage-gauge/storage-gauge.scheduler';
import {
  STORAGE_GAUGE_QUEUE,
  StorageGaugeService,
} from './storage-gauge/storage-gauge.service';
import { StorefrontMeterController } from './storefront-meter/storefront-meter.controller';
import { StorefrontMeterInterceptor } from './storefront-meter/storefront-meter.interceptor';
import { StorefrontMeterService } from './storefront-meter/storefront-meter.service';

@Module({
  imports: [
    TenancyModule,
    MediaModule,
    // Closure-flag-gated Drizzle read path ('entitlements.reads',
    // packet13-C). Safe while flags are off: DatabaseService
    // construction never connects — the pg pool is created lazily
    // on the first withTenant call, which only happens when the
    // closure is enabled. The registry entry + env companions
    // land in the packet13 integration packet; defaults are off
    // (fail-to-Prisma).
    DatabaseModule,
    ClosureFlagsModule,
    ShadowModule,
    BullModule.registerQueue({ name: STORAGE_GAUGE_QUEUE }),
  ],
  controllers: [
    EntitlementsController,
    InternalUsageController,
    InternalMediaController,
    StorefrontMeterController,
  ],
  providers: [
    TenantLimitsService,
    StorefrontMeterService,
    StorageGaugeService,
    StorageGaugeScheduler,
    ...(processorsEnabled() ? [StorageGaugeProcessor] : []),
    {
      provide: APP_INTERCEPTOR,
      useClass: StorefrontMeterInterceptor,
    },
  ],
  exports: [TenantLimitsService, StorefrontMeterService, StorageGaugeService],
})
export class EntitlementsModule {}
