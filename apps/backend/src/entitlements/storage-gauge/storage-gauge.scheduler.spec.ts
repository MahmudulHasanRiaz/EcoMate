import { StorageGaugeScheduler } from './storage-gauge.scheduler';
import {
  STORAGE_GAUGE_CRON,
  STORAGE_GAUGE_JOB,
  STORAGE_GAUGE_TZ,
} from './storage-gauge.service';

describe('StorageGaugeScheduler', () => {
  const OLD_WORKER_MODE = process.env.WORKER_MODE;

  afterEach(() => {
    if (OLD_WORKER_MODE === undefined) delete process.env.WORKER_MODE;
    else process.env.WORKER_MODE = OLD_WORKER_MODE;
    jest.restoreAllMocks();
  });

  function makeScheduler() {
    const queue = {
      getRepeatableJobs: jest.fn().mockResolvedValue([]),
      upsertJobScheduler: jest.fn().mockResolvedValue({}),
    } as any;
    return { scheduler: new StorageGaugeScheduler(queue), queue };
  }

  it('registers the daily scheduler via upsertJobScheduler', async () => {
    const { scheduler, queue } = makeScheduler();
    await scheduler.onModuleInit();
    // BullMQ 6 Job Scheduler: scheduler id is the job name, pattern + tz
    // carry the daily cadence, data carries fanOut, opts carry retention.
    expect(queue.upsertJobScheduler).toHaveBeenCalledTimes(1);
    expect(queue.upsertJobScheduler).toHaveBeenCalledWith(
      STORAGE_GAUGE_JOB,
      { pattern: STORAGE_GAUGE_CRON, tz: STORAGE_GAUGE_TZ },
      {
        name: STORAGE_GAUGE_JOB,
        data: { fanOut: true },
        opts: { removeOnComplete: 20, removeOnFail: 1000 },
      },
    );
    expect(STORAGE_GAUGE_CRON).toBe('5 0 * * *');
    expect(STORAGE_GAUGE_TZ).toBe('Asia/Dhaka');
  });

  it('does not check for existing jobs first (upsert is idempotent)', async () => {
    const { scheduler, queue } = makeScheduler();
    await scheduler.onModuleInit();
    // The v5 getRepeatableJobs existence check is gone: registration is a
    // single idempotent upsert, so no probe may run before it.
    expect(queue.getRepeatableJobs).not.toHaveBeenCalled();
    expect(queue.upsertJobScheduler).toHaveBeenCalledTimes(1);
  });

  it('never throws when Redis is unavailable', async () => {
    const queue = {
      upsertJobScheduler: jest
        .fn()
        .mockRejectedValue(new Error('ECONNREFUSED')),
    } as any;
    const scheduler = new StorageGaugeScheduler(queue);
    await expect(scheduler.onModuleInit()).resolves.toBeUndefined();
    expect(queue.upsertJobScheduler).toHaveBeenCalledTimes(1);
  });

  it('skips registration in worker mode (api owns scheduling)', async () => {
    process.env.WORKER_MODE = 'worker';
    const { scheduler, queue } = makeScheduler();
    await scheduler.onModuleInit();
    expect(queue.getRepeatableJobs).not.toHaveBeenCalled();
    expect(queue.upsertJobScheduler).not.toHaveBeenCalled();
  });
});
