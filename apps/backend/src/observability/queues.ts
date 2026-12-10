import { getQueueToken } from '@nestjs/bullmq';
import type { ModuleRef } from '@nestjs/core';
import type { Queue } from 'bullmq';

/** Every BullMQ queue in the backend. Keep in sync with every
 * BullModule.registerQueue call — gorust-audit-c found 10 of 20 queues
 * missing here, so queue-watcher/metrics/Bull Board were blind to the
 * store-sync queues (the highest-volume ones), metering and inbox-send. */
export const OBSERVED_QUEUES = [
  'backup',
  'tenant-backup',
  'courier-settlement-import',
  'marketing',
  'media',
  'email',
  'import',
  'security-events',
  'security-aggregate',
  'tracking',
  'tracking-dlq',
  'metering',
  'inbox-send',
  'order-sms',
  'store-product-sync',
  'store-stock-sync',
  'store-order-ingest',
  'store-order-push',
  'store-reconcile',
  'store-maintenance',
  'store-product-import',
  'store-product-import-images',
] as const;

export type ObservedQueueName = (typeof OBSERVED_QUEUES)[number];

export interface QueueCounts {
  waiting: number;
  active: number;
  delayed: number;
  failed: number;
  completed: number;
}

/**
 * Resolve the live Queue instances from the application context without
 * importing the queue-owning modules (which would invite import cycles).
 * Queues that cannot be resolved are skipped — the caller logs the gap.
 */
export function resolveQueues(
  moduleRef: ModuleRef | undefined,
): Map<ObservedQueueName, Queue> {
  const resolved = new Map<ObservedQueueName, Queue>();
  if (!moduleRef) return resolved;
  for (const name of OBSERVED_QUEUES) {
    try {
      const queue = moduleRef.get<Queue>(getQueueToken(name), {
        strict: false,
      });
      if (queue) resolved.set(name, queue);
    } catch {
      // Missing queue: the caller decides whether to warn.
    }
  }
  return resolved;
}

export async function getQueueCounts(queue: Queue): Promise<QueueCounts> {
  const counts = await queue.getJobCounts(
    'waiting',
    'active',
    'delayed',
    'failed',
    'completed',
  );
  return {
    waiting: counts.waiting ?? 0,
    active: counts.active ?? 0,
    delayed: counts.delayed ?? 0,
    failed: counts.failed ?? 0,
    completed: counts.completed ?? 0,
  };
}
