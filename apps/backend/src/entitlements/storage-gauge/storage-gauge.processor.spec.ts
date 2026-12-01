import { dhakaDateString } from '../../common/utils/dhaka-time';
import { StorageGaugeProcessor } from './storage-gauge.processor';
import { STORAGE_GAUGE_JOB } from './storage-gauge.service';

const TENANT = {
  id: '11111111-1111-4111-8111-111111111111',
  slug: 'canary',
  status: 'ACTIVE',
};

describe('StorageGaugeProcessor', () => {
  function makeProcessor() {
    const gauge = { recordDailyGauge: jest.fn().mockResolvedValue({}) };
    const registry = { list: () => [TENANT] } as any;
    const processor = new StorageGaugeProcessor(gauge as any, registry);
    return { processor, gauge };
  }

  it('records yesterday (the completed Dhaka day) for each ACTIVE tenant', async () => {
    const { processor, gauge } = makeProcessor();
    const yesterday = dhakaDateString(new Date(Date.now() - 86_400_000));
    await processor.process({ name: STORAGE_GAUGE_JOB } as any);
    expect(gauge.recordDailyGauge).toHaveBeenCalledWith(TENANT.id, yesterday);
  });

  it('ignores jobs that are not the storage-gauge tick', async () => {
    const { processor, gauge } = makeProcessor();
    await processor.process({ name: 'something-else' } as any);
    expect(gauge.recordDailyGauge).not.toHaveBeenCalled();
  });

  it('does not throw when a tenant gauge fails (next tick retries)', async () => {
    const { processor, gauge } = makeProcessor();
    gauge.recordDailyGauge.mockRejectedValue(new Error('db down'));
    // runPerTenant isolates the failure per tenant and returns a
    // { succeeded, failed } count — the processor logs and resolves.
    await expect(
      processor.process({ name: STORAGE_GAUGE_JOB } as any),
    ).resolves.toBeUndefined();
  });
});
