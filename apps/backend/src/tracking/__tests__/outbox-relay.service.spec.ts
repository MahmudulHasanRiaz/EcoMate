import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { getRetryBackoffMs, OutboxRelayService } from '../outbox-relay.service';

describe('OutboxRelayService', () => {
  const prisma = { trackingOutbox: {} } as any;
  const trackingQueue = { add: jest.fn() } as any;
  const settings = { get: jest.fn() } as any;
  // Queue-based fake DatabaseService: claim returns staged rows,
  // releaseLock SELECT returns the staged attemptCount, UPDATEs recorded.
  let claimRows: any[] = [];
  let releaseAttemptCount = 0;
  const sqlCalls: Array<{ sql: string; params?: unknown[] }> = [];
  const database = {
    withTenant: async (_t: string, fn: any) =>
      fn({
        query: async (sql: string, params?: unknown[]) => {
          sqlCalls.push({ sql, params });
          if (sql.includes('SKIP LOCKED')) return claimRows;
          if (sql.startsWith('SELECT')) return [{ attemptCount: releaseAttemptCount }];
          return [];
        },
      }),
  };
  const service = new OutboxRelayService(attachSqlFake(prisma), trackingQueue, settings, undefined, database as never);
  const releaseUpdates = () =>
    sqlCalls.filter((c) => c.sql.includes("SET status = 'PENDING'"));

  beforeEach(() => {
    jest.clearAllMocks();
    claimRows = [];
    releaseAttemptCount = 0;
    sqlCalls.length = 0;
    settings.get.mockResolvedValue('true');
  });

  it('claims PENDING rows and enqueues one job per row with a composite jobId', async () => {
    claimRows = [
      { id: 'outbox-1', snapshotId: 'snap-1', attemptCount: 0 },
      { id: 'outbox-2', snapshotId: 'snap-2', attemptCount: 0 },
    ];
    trackingQueue.add.mockResolvedValue({ id: 'job' });

    const enqueued = await service.poll(50, 'relay-1');

    expect(enqueued).toBe(2);
    expect(trackingQueue.add).toHaveBeenCalledTimes(2);
    expect(trackingQueue.add).toHaveBeenNthCalledWith(
      1,
      'send',
      expect.objectContaining({
        snapshotId: 'snap-1',
        outboxId: 'outbox-1',
        attemptCount: 0,
        tenantId: expect.any(String),
      }),
      {
        jobId: 'outbox-1-0',
        removeOnComplete: 100,
        removeOnFail: 1000,
        attempts: 3,
        backoff: { type: 'exponential', delay: 2000 },
      },
    );
    expect(trackingQueue.add).toHaveBeenNthCalledWith(
      2,
      'send',
      expect.objectContaining({
        snapshotId: 'snap-2',
        outboxId: 'outbox-2',
        attemptCount: 0,
        tenantId: expect.any(String),
      }),
      expect.objectContaining({ jobId: 'outbox-2-0' }),
    );
    // Rows were claimed via raw SQL with the instance id and batch size.
    expect(sqlCalls).toHaveLength(1);
    expect(sqlCalls[0].sql).toContain('SKIP LOCKED');
    expect(sqlCalls[0].sql).toContain('"TrackingOutbox"');
    expect(sqlCalls[0].params).toEqual([expect.any(String), 50, 'relay-1']);
  });

  it('releases the lock with attemptCount++ and backoff, excluding the row from the count when enqueue fails', async () => {
    claimRows = [
      { id: 'outbox-1', snapshotId: 'snap-1', attemptCount: 1 },
      { id: 'outbox-2', snapshotId: 'snap-2', attemptCount: 2 },
    ];
    trackingQueue.add
      .mockRejectedValueOnce(new Error('redis down'))
      .mockResolvedValueOnce({ id: 'job' });
    // releaseLock reads the current row to compute the next attempt + backoff.
    releaseAttemptCount = 1;

    const enqueued = await service.poll();

    expect(enqueued).toBe(1);
    const updates = releaseUpdates();
    expect(updates).toHaveLength(1);
    expect(updates[0].sql).toContain('"lockedAt" = NULL');
    expect(updates[0].params?.[1]).toBe('outbox-1');
    expect(updates[0].params?.[2]).toBe(2);
    // nextAttemptAt follows the 1m/10m/1h/6h/24h schedule for the next attempt.
    const nextAttemptAt = new Date(`${updates[0].params?.[3]}Z`);
    const expected = Date.now() + getRetryBackoffMs(2);
    expect(nextAttemptAt.getTime()).toBeGreaterThanOrEqual(expected - 1000);
    expect(nextAttemptAt.getTime()).toBeLessThanOrEqual(expected + 1000);
  });

  it('releaseLock resets a PENDING row to the next backoff step and clears the lock directly', async () => {
    releaseAttemptCount = 4;

    await (service as any).releaseLock('outbox-1');

    const updates = releaseUpdates();
    expect(updates).toHaveLength(1);
    expect(updates[0].params?.[1]).toBe('outbox-1');
    expect(updates[0].params?.[2]).toBe(5);
    const nextAttemptAt = new Date(`${updates[0].params?.[3]}Z`);
    const expected = Date.now() + getRetryBackoffMs(5); // 5th retry -> 24h
    expect(nextAttemptAt.getTime()).toBeGreaterThanOrEqual(expected - 1000);
    expect(nextAttemptAt.getTime()).toBeLessThanOrEqual(expected + 1000);
  });

  it('returns 0 without claiming or enqueueing when the relay is disabled', async () => {
    settings.get.mockResolvedValue('false');

    const enqueued = await service.poll();

    expect(enqueued).toBe(0);
    expect(sqlCalls).toHaveLength(0);
    expect(trackingQueue.add).not.toHaveBeenCalled();
  });

  it('skips starting the interval when the relay is disabled', async () => {
    settings.get.mockResolvedValue('false');

    await service.start();

    expect(sqlCalls).toHaveLength(0);
    await service.stop(); // no-op, no timer
  });

  it('onModuleInit starts the poll loop when the relay is enabled', async () => {
    jest.useFakeTimers();
    const startSpy = jest.spyOn(service, 'start').mockResolvedValue(undefined);

    try {
      await service.onModuleInit();
      expect(startSpy).toHaveBeenCalledTimes(1);
    } finally {
      startSpy.mockRestore();
      jest.useRealTimers();
    }
  });

  it('getRetryBackoffMs follows the 1m/10m/1h/6h/24h schedule and caps at 24h', () => {
    expect(getRetryBackoffMs(1)).toBe(60_000);
    expect(getRetryBackoffMs(2)).toBe(600_000);
    expect(getRetryBackoffMs(3)).toBe(3_600_000);
    expect(getRetryBackoffMs(4)).toBe(21_600_000);
    expect(getRetryBackoffMs(5)).toBe(86_400_000);
    expect(getRetryBackoffMs(6)).toBe(86_400_000); // capped
    expect(getRetryBackoffMs(0)).toBe(60_000); // defensive: treat as 1st retry
  });
});
