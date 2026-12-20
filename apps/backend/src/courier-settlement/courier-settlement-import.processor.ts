// ── Background import worker (§17): runs commit() for large invoices that
// were claimed into IMPORTING by commitOrSchedule(). Progress columns
// (importProgress / importStage) are polled by the admin while the job runs.
//
// Idempotency: the queue jobId is `cs-commit-<invoiceId>` (BullMQ forbids `:`
// in custom job ids); commit() re-accepts
// the IMPORTING state and the existingRows guard inside its transaction makes a
// replay harmless. A retry after a post-commit failure hits ConflictException
// (already imported) and is treated as success.

import { Processor } from '@nestjs/bullmq';
import { Inject } from '@nestjs/common';
import { Logger, Optional } from '@nestjs/common';
import type { Job } from 'bullmq';
import type { CourierSettlementInvoiceState } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ConflictException } from '@nestjs/common';
import { CourierSettlementImportService } from './courier-settlement-import.service';
import { TenantJobData, TenantWorkerHost } from '../tenancy/tenant-job';
import { TenantRegistryService } from '../tenancy/tenant-registry.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import { courierSettlementImportCommitDrizzle } from './courier-settlement-import-drizzle.repository';

export interface CourierSettlementImportJob extends TenantJobData {
  invoiceId: string;
  actor: string | null;
  previousState: CourierSettlementInvoiceState;
}

@Processor('courier-settlement-import')
export class CourierSettlementImportProcessor extends TenantWorkerHost<CourierSettlementImportJob> {
  private readonly logger = new Logger(CourierSettlementImportProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly imports: CourierSettlementImportService,
    @Optional() tenantRegistry?: TenantRegistryService,
    // Packet24-D import-commit closure (flag OFF), appended.
    @Optional() @Inject(DATABASE_SERVICE) private database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
  ) {
    super(tenantRegistry);
  }

  protected async handle(job: Job<CourierSettlementImportJob>): Promise<void> {
    const { invoiceId, actor, previousState } = job.data;
    this.logger.log(`Importing invoice ${invoiceId} in the background`);
    await this.stage(invoiceId, 15, 'preparing');
    try {
      await this.imports.commit(invoiceId, actor);
      await this.stage(invoiceId, 100, 'done');
    } catch (e) {
      if (e instanceof ConflictException) {
        // Replayed after the rows already landed — honest success.
        await this.stage(invoiceId, 100, 'done');
        return;
      }
      // Release the claim so the operator can retry from the UI; BullMQ keeps
      // retrying this job (attempts/backoff from the root queue config).
      const drizzle = courierSettlementImportCommitDrizzle(
        this.database,
        this.flags,
      );
      await (drizzle
        ? drizzle.repository.releaseImportClaim(
            drizzle.tenantId,
            invoiceId,
            previousState,
          )
        : this.prisma.courierSettlementInvoice.updateMany({
            where: { id: invoiceId, state: 'IMPORTING' },
            data: { state: previousState, importProgress: 0, importStage: 'failed' },
          })
      ).catch(() => undefined);
      this.logger.error(`Background import failed for ${invoiceId}: ${(e as Error).message}`);
      throw e;
    }
  }

  private async stage(invoiceId: string, progress: number, stage: string): Promise<void> {
    const drizzle = courierSettlementImportCommitDrizzle(
      this.database,
      this.flags,
    );
    if (drizzle) {
      await drizzle.repository.stageImport(
        drizzle.tenantId,
        invoiceId,
        progress,
        stage,
      );
      return;
    }
    await this.prisma.courierSettlementInvoice.updateMany({
      where: { id: invoiceId },
      data: { importProgress: progress, importStage: stage },
    });
  }
}
