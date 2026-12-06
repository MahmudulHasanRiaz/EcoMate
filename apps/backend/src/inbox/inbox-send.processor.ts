/**
 * Outbound Unified Inbox send queue. BullMQ retries retryable
 * provider failures with exponential backoff; non-retryable failures
 * are marked FAILED on the message row by the channels service.
 */
import { Processor } from '@nestjs/bullmq';
import { Optional } from '@nestjs/common';
import type { Job } from 'bullmq';
import { TenantWorkerHost } from '../tenancy/tenant-job';
import { TenantRegistryService } from '../tenancy/tenant-registry.service';
import { InboxChannelsService } from './inbox-channels.service';

export interface InboxSendJob {
  tenantId: string;
  messageId: string;
}

@Processor('inbox-send')
export class InboxSendProcessor extends TenantWorkerHost<InboxSendJob> {
  constructor(
    private readonly channels: InboxChannelsService,
    @Optional() tenantRegistry?: TenantRegistryService,
  ) {
    super(tenantRegistry);
  }

  protected async handle(job: Job<InboxSendJob>): Promise<void> {
    try {
      await this.channels.attemptSend(job.data.messageId);
    } catch (error) {
      // Last attempt exhausted -> honest FAILED state, then rethrow so
      // BullMQ records the failure.
      const attemptsMade = job.attemptsMade + 1;
      const maxAttempts = job.opts.attempts ?? 1;
      if (attemptsMade >= maxAttempts) {
        await this.channels.markFailed(
          job.data.messageId,
          error instanceof Error ? error.message : String(error),
        );
      }
      throw error;
    }
  }
}
