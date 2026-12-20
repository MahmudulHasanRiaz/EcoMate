import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
import {
  BYTES_PER_GB,
  StorageGaugeService,
  storageWindowRange,
} from './storage-gauge.service';

const TENANT = '11111111-1111-4111-8111-111111111111';
installTenantContext(TENANT);

function makeService() {
  const aggregate = jest.fn().mockResolvedValue({ _sum: { size: 0 } });
  const upsert = jest.fn().mockResolvedValue({});
  const findMany = jest.fn().mockResolvedValue([]);
  const gaugeAggregate = jest.fn().mockResolvedValue({ _count: { _all: 0 }, _sum: { bytes: 0 }, gaugeDays: '0', totalBytes: '0' });
  const prisma = {
    media: { aggregate },
    storageDailyGauge: { upsert, findMany, aggregate: gaugeAggregate },
  } as any;
  return {
    service: new StorageGaugeService(attachSqlFake(prisma), attachSqlFake(prisma) as never),
    aggregate,
    upsert,
    findMany,
    gaugeAggregate,
  };
}

describe('StorageGaugeService', () => {
  describe('recordDailyGauge', () => {
    it('upserts the summed media bytes for the day (idempotent)', async () => {
      const { service, aggregate, upsert } = makeService();
      aggregate.mockResolvedValue({ _sum: { size: 123_456 } });

      const result = await service.recordDailyGauge(TENANT, '2026-11-30');

      expect(result).toEqual({ date: '2026-11-30', bytes: 123_456n });
      expect(upsert).toHaveBeenCalledWith({
        where: {
          tenantId_date: { tenantId: TENANT, date: '2026-11-30' },
        },
        create: expect.objectContaining({
          date: '2026-11-30',
          bytes: '123456',
        }),
        update: { bytes: '123456' },
      });
    });

    it('records zero when the tenant holds no media', async () => {
      const { service, upsert } = makeService();
      const result = await service.recordDailyGauge(TENANT, '2026-11-30');
      expect(result.bytes).toBe(0n);
      expect(upsert.mock.calls[0][0].create.bytes).toBe('0');
    });

    it('rejects a malformed date instead of writing a bad gauge', async () => {
      const { service, upsert } = makeService();
      await expect(
        service.recordDailyGauge(TENANT, '30-11-2026'),
      ).rejects.toThrow('YYYY-MM-DD');
      expect(upsert).not.toHaveBeenCalled();
    });
  });

  describe('getStorageGbMonths', () => {
    it('averages the daily gauges over the window (GB-month)', async () => {
      const { service, gaugeAggregate } = makeService();
      gaugeAggregate.mockResolvedValue({ _count: { _all: 3 }, _sum: { bytes: 6 * BYTES_PER_GB }, gaugeDays: '3', totalBytes: String(6 * BYTES_PER_GB) });

      const result = await service.getStorageGbMonths({
        from: new Date('2026-12-01T00:00:00+06:00'),
        to: new Date('2026-12-04T00:00:00+06:00'),
      });

      expect(result.gbMonths).toBe(2);
      expect(result.gaugeDays).toBe(3);
      expect(result.windowDays).toBe(3);
      expect(result.fallbackUsed).toBe(false);
      expect(gaugeAggregate).toHaveBeenCalled();
    });

    it('averages over gauged days only when coverage is partial', async () => {
      const { service, gaugeAggregate } = makeService();
      // Only 1 gauge in a 3-day window: average over the 1 gauged day,
      // and disclose the gap — never average missing days as zero.
      gaugeAggregate.mockResolvedValue({ _count: { _all: 1 }, _sum: { bytes: 2 * BYTES_PER_GB }, gaugeDays: '1', totalBytes: String(2 * BYTES_PER_GB) });
      const result = await service.getStorageGbMonths({
        from: new Date('2026-12-01T00:00:00+06:00'),
        to: new Date('2026-12-04T00:00:00+06:00'),
      });
      expect(result.gbMonths).toBe(2);
      expect(result.gaugeDays).toBe(1);
      expect(result.windowDays).toBe(3);
      expect(result.fallbackUsed).toBe(false);
    });

    it('falls back to the live count — and says so — when no gauge exists', async () => {
      const { service, aggregate } = makeService();
      aggregate.mockResolvedValue({ _sum: { size: 5 * BYTES_PER_GB } });

      const result = await service.getStorageGbMonths({
        from: new Date('2026-12-01T00:00:00+06:00'),
        to: new Date('2026-12-04T00:00:00+06:00'),
      });

      expect(result.gbMonths).toBe(5);
      expect(result.gaugeDays).toBe(0);
      expect(result.fallbackUsed).toBe(true);
    });
  });

  describe('storageWindowRange', () => {
    it('covers whole overlapping Dhaka days', () => {
      const range = storageWindowRange({
        from: new Date('2026-12-09T18:00:00.000Z'),
        to: new Date('2026-12-12T18:00:00.000Z'),
      });
      // from = noon UTC = 18:00 Dhaka Dec 9; to = noon UTC Dec 12 =
      // 18:00 Dhaka Dec 12, so the last overlapping day is Dec 12.
      expect(range.from).toEqual(new Date('2026-12-09T18:00:00.000Z'));
      expect(range.to).toEqual(new Date('2026-12-12T18:00:00.000Z'));
    });
  });
});
