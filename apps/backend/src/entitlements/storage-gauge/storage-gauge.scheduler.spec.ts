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

  function makeScheduler(repeatables: Array<{ name: string }> = []) {
    const queue = {
      getRepeatableJobs: jest.fn().mockResolvedValue(repeatables),
      add: jest.fn().mockResolvedValue({}),
    } as any;
    return { scheduler: new StorageGaugeScheduler(queue), queue };
  }

  it('registers the daily repeatable when missing', async () => {
    const { scheduler, queue } = makeScheduler();
    await scheduler.onModuleInit();
    expect(queue.add).toHaveBeenCalledWith(
      STORAGE_GAUGE_JOB,
      { fanOut: true },
      {
        repeat: { pattern: STORAGE_GAUGE_CRON, tz: STORAGE_GAUGE_TZ },
        removeOnComplete: 20,
        removeOnFail: 20,
      },
    );
    expect(STORAGE_GAUGE_CRON).toBe('5 0 * * *');
    expect(STORAGE_GAUGE_TZ).toBe('Asia/Dhaka');
  });

  it('does not re-register when the repeatable already exists', async () => {
    const { scheduler, queue } = makeScheduler([{ name: STORAGE_GAUGE_JOB }]);
    await scheduler.onModuleInit();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('never throws when Redis is unavailable', async () => {
    const queue = {
      getRepeatableJobs: jest
        .fn()
        .mockRejectedValue(new Error('ECONNREFUSED')),
      add: jest.fn(),
    } as any;
    const scheduler = new StorageGaugeScheduler(queue);
    await expect(scheduler.onModuleInit()).resolves.toBeUndefined();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('skips registration in worker mode (api owns scheduling)', async () => {
    process.env.WORKER_MODE = 'worker';
    const { scheduler, queue } = makeScheduler();
    await scheduler.onModuleInit();
    expect(queue.getRepeatableJobs).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
  });
});
