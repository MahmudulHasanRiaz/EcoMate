import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { TrackingContextService } from './tracking-context.service';
import { IdentityResolutionService } from './identity-resolution.service';
import { TrackingController } from './tracking.controller';
import { PageViewBufferService } from './page-view-buffer.service';
import { TrackingSettingsService } from './tracking-settings.service';
import { TrackingCaptureService } from './tracking-capture.service';
import { TrackingDispatcherService } from './tracking-dispatcher.service';
import { TrackingDispatcherProcessor } from './tracking-dispatcher.processor';
import { OutboxRelayService } from './outbox-relay.service';
import { ReconcilerService } from './reconciler.service';
import { DlqService } from './dlq.service';
import { ReplayService } from './replay.service';
import { ReplayController } from './replay.controller';
import { MonitoringService } from './monitoring.service';
import { MonitoringController } from './monitoring.controller';
import { RetentionCleanupService } from './retention-cleanup.service';
import { DeletionService } from './tracking-deletion.service';
import { DeletionController } from './deletion.controller';
import { OrderSourcePolicyService } from './order-source-policy';
import { OrderSourcePolicyController } from './order-source-policy.controller';
import { TrackingEligibilityGate } from './tracking-eligibility-gate';
import { PrismaModule } from '../prisma/prisma.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';
import { processorsEnabled } from '../common/worker-mode';

@Module({
  imports: [
    PrismaModule,
    // DatabaseModule + ClosureFlagsModule are imported for the
    // 'tracking.reads' dual-path reads (packet9 monitoring +
    // packet11-B purchase-reconciliation/replay/identity/
    // context/source-policy/reconciler-audit, flag-off
    // fail-to-Prisma); construction never connects (lazy pool),
    // so flag-off boot is unchanged.
    DatabaseModule,
    ClosureFlagsModule,
    ShadowModule,
    BullModule.registerQueue({ name: 'tracking' }),
    // DLQ mirror of DEAD outbox rows (design §7.3) — no worker: jobs are a
    // bounded ops-visibility mirror; the DB DEAD rows are the durable record.
    BullModule.registerQueue({
      name: 'tracking-dlq',
      defaultJobOptions: { removeOnComplete: 0, removeOnFail: 1000 },
    }),
  ],
  controllers: [
    TrackingController,
    ReplayController,
    MonitoringController,
    DeletionController,
    OrderSourcePolicyController,
  ],
  providers: [
    TrackingContextService,
    IdentityResolutionService,
    PageViewBufferService,
    TrackingSettingsService,
    TrackingCaptureService,
    TrackingDispatcherService,
    // Worker split (WORKER_MODE): the processor runs only in `worker`/`all`
    // modes. In `api` mode the queue itself (registerQueue above) stays —
    // HTTP paths must still enqueue — but no BullMQ Worker is created.
    ...(processorsEnabled() ? [TrackingDispatcherProcessor] : []),
    OutboxRelayService,
    ReconcilerService,
    DlqService,
    ReplayService,
    MonitoringService,
    RetentionCleanupService,
    DeletionService,
    OrderSourcePolicyService,
    TrackingEligibilityGate,
  ],
  exports: [
    TrackingContextService,
    IdentityResolutionService,
    PageViewBufferService,
    TrackingSettingsService,
    TrackingCaptureService,
    TrackingDispatcherService,
    DlqService,
    ReplayService,
    MonitoringService,
    OrderSourcePolicyService,
    TrackingEligibilityGate,
  ],
})
export class TrackingModule {}
