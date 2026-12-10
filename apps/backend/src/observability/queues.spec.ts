jest.mock('@nestjs/bullmq', () => ({ getQueueToken: (n: string) => 'queue:' + n }), { virtual: true });

import { OBSERVED_QUEUES } from './queues';

describe('OBSERVED_QUEUES inventory (gorust-audit-c)', () => {
  it('covers every registerQueue name in the backend', () => {
    // Source of truth: grep BullModule.registerQueue in apps/backend/src.
    const registered = [
      'backup', 'email', 'import', 'media', 'tracking', 'tracking-dlq',
      'marketing', 'metering', 'security-events', 'security-aggregate',
      'courier-settlement-import', 'inbox-send', 'tenant-backup', 'order-sms',
      'store-product-sync', 'store-stock-sync', 'store-order-ingest',
      'store-order-push', 'store-reconcile', 'store-maintenance',
      'store-product-import', 'store-product-import-images',
    ];
    for (const name of registered) {
      expect(OBSERVED_QUEUES).toContain(name);
    }
    expect(OBSERVED_QUEUES).toHaveLength(registered.length);
  });
});
