import { Module, OnApplicationBootstrap } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { PrismaModule } from '../prisma/prisma.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';
import { AccountingModule } from '../accounting/accounting.module';
import { MarketingPlatformsService } from './marketing-platforms.service';
import { MarketingConnectionsService } from './marketing-connections.service';
import { MarketingSyncService } from './marketing-sync.service';
import { MarketingConsumptionService } from './marketing-consumption.service';
import { MarketingAllocationService } from './marketing-allocation.service';
import { MarketingFundingService } from './marketing-funding.service';
import { MarketingAttributionService } from './marketing-attribution.service';
import { MarketingAnalysisService } from './marketing-analysis.service';
import { MarketingSnapshotService } from './marketing-snapshot.service';
import { MarketingPaymentService } from './marketing-payment.service';
import { MetaGraphService } from './meta-graph.service';
import { MetaProviderAdapter } from './meta-provider.adapter';
import { GoogleProviderAdapter } from './google-provider.adapter';
import { TikTokProviderAdapter } from './tiktok-provider.adapter';
import { ProviderAdapterFactory } from './provider-factory';
import { AD_PROVIDER_ADAPTER } from './ad-provider.adapter';
import { MarketingSyncProcessor } from './marketing-sync.processor';
import { MarketingController } from './marketing.controller';
import { MarketingFundingController } from './marketing-funding.controller';
import { MarketingAnalysisController } from './marketing-analysis.controller';
import { MarketingSnapshotController } from './marketing-snapshot.controller';
import { MarketingCaptureController } from './marketing-capture.controller';
import { MarketingWebhooksController } from './marketing-webhooks.controller';
import { MarketingPaymentController } from './marketing-payment.controller';
import {
  MarketingOAuthAdminController,
  MarketingOAuthController,
} from './oauth/marketing-oauth.controller';
import { MarketingOAuthService } from './oauth/marketing-oauth.service';
import { MarketingOAuthAppsClient } from './oauth/marketing-oauth-apps.client';
import { MarketingEntitiesController } from './marketing-entities.controller';
import { MarketingEntitiesService } from './marketing-entities.service';
import {
  MARKETING_QUEUE,
  DEFAULT_SYNC_INTERVAL_HOURS,
  SYNC_INTERVAL_SETTING,
} from './marketing.constants';
import { PrismaService } from '../prisma/prisma.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  MarketingPinnedDrizzleRepository,
  marketingPinnedOptional,
} from './marketing-pinned-drizzle.repository';
import { Inject, Optional } from '@nestjs/common';
import { EncryptionService } from '../common/utils/encryption';
import { Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { processorsEnabled, schedulersEnabled } from '../common/worker-mode';

@Module({
  imports: [
    PrismaModule,
    AccountingModule,
    // DatabaseModule + ClosureFlagsModule for the closure-flag-gated
    // Drizzle read path ('marketing.reads' via DRIZZLE_CLOSURES /
    // DRIZZLE_CLOSURE_MARKETING_READS, gated by the
    // DRIZZLE_DATABASE_ENABLED master switch). Safe while flags are
    // off: DatabaseService construction never connects — the pg pool
    // is created lazily on the first withTenant call, which only
    // happens when the closure is enabled. The 'marketing.reads'
    // registry entry + env companions land in the packet10
    // integration packet; defaults off (fail-to-Prisma).
    DatabaseModule,
    ClosureFlagsModule,
    ShadowModule,
    BullModule.registerQueue({ name: MARKETING_QUEUE }),
  ],
  controllers: [
    MarketingController,
    MarketingFundingController,
    MarketingAnalysisController,
    MarketingSnapshotController,
    MarketingCaptureController,
    MarketingWebhooksController,
    MarketingPaymentController,
    MarketingOAuthController,
    MarketingOAuthAdminController,
    MarketingEntitiesController,
  ],
  providers: [
    MarketingPlatformsService,
    MarketingConnectionsService,
    MarketingSyncService,
    MarketingConsumptionService,
    MarketingAllocationService,
    MarketingFundingService,
    MarketingAttributionService,
    MarketingAnalysisService,
    MarketingSnapshotService,
    MarketingPaymentService,
    MetaGraphService,
    MetaProviderAdapter,
    GoogleProviderAdapter,
    TikTokProviderAdapter,
    { provide: AD_PROVIDER_ADAPTER, useClass: MetaProviderAdapter },
    ProviderAdapterFactory,
    MarketingOAuthService,
    MarketingOAuthAppsClient,
    MarketingEntitiesService,
    EncryptionService,
    // Worker split (WORKER_MODE): the processor runs only in `worker`/`all`
    // modes. In `api` mode the queue itself (registerQueue above) stays —
    // HTTP paths must still enqueue — but no BullMQ Worker is created.
    ...(processorsEnabled() ? [MarketingSyncProcessor] : []),
  ],
  exports: [
    MarketingAttributionService,
    MarketingAllocationService,
    MarketingSyncService,
    MarketingPlatformsService,
    MarketingPaymentService,
  ],
})
export class MarketingModule implements OnApplicationBootstrap {
  private readonly logger = new Logger(MarketingModule.name);

  private readonly pinnedRepo?: MarketingPinnedDrizzleRepository;

  constructor(
    @InjectQueue(MARKETING_QUEUE) private marketingQueue: Queue,
    private prisma: PrismaService,
    private platforms: MarketingPlatformsService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
  ) {
    this.pinnedRepo = database
      ? new MarketingPinnedDrizzleRepository(database)
      : undefined;
  }

  async onApplicationBootstrap() {
    try {
      await this.platforms.ensureDefaults();

      // Worker split (WORKER_MODE): the sync-all enqueue + scheduler are
      // scheduler work — the api process owns them. In `worker` mode this
      // process only consumes jobs. (ensureDefaults above stays: idempotent
      // seeding, harmless in both processes.)
      if (!schedulersEnabled()) {
        this.logger.log(
          'Marketing sync scheduling skipped (WORKER_MODE=worker — api owns scheduling)',
        );
        return;
      }

      // Context-less bootstrap: no tenant is resolved yet, so
      // this reads the setting only when a tenant context
      // exists and otherwise uses the default interval (the
      // old Prisma leg likewise resolved no tenant row here).
      const pinned = marketingPinnedOptional(this.pinnedRepo);
      const settingValue = pinned
        ? await pinned.repository.systemSettingValue(
            pinned.tenantId,
            SYNC_INTERVAL_SETTING,
          )
        : null;
      const hours = settingValue
        ? parseInt(settingValue, 10)
        : DEFAULT_SYNC_INTERVAL_HOURS;
      const intervalMs =
        Math.max(1, isNaN(hours) ? DEFAULT_SYNC_INTERVAL_HOURS : hours) *
        3600 *
        1000;

      await this.marketingQueue.add('sync-all', { type: 'sync-all' } as any, {
        jobId: 'marketing-sync-immediate',
        removeOnComplete: 1,
        removeOnFail: 1000,
      });
      // BullMQ 6 Job Scheduler (repeat removed in v6): the scheduler id
      // is the stable identity — upserting is idempotent, replacing the old
      // jobId-based dedup. Schedulers cannot set a custom jobId.
      await this.marketingQueue.upsertJobScheduler(
        'marketing-sync-repeat',
        { every: intervalMs },
        {
          name: 'sync-all',
          data: { type: 'sync-all' } as any,
          opts: { removeOnComplete: 1, removeOnFail: 1000 },
        },
      );
      this.logger.log(
        `Marketing sync repeat job scheduled every ${intervalMs / 3600 / 1000}h`,
      );
    } catch (err) {
      this.logger.warn(
        `Marketing sync bootstrap skipped: ${err instanceof Error ? err.message : err}`,
      );
    }
  }
}
