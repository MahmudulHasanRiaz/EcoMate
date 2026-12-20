import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { Prisma } from '@prisma/client';
import { MonitoringService } from '../monitoring.service';
import { DlqService } from '../dlq.service';
import { MonitoringDateRange, buildPresetRange } from '../dto/monitoring.dto';

describe('MonitoringService — Phase 6 aggregate queries', () => {
  const snapshotGroupBy = jest.fn();
  const dispatchGroupBy = jest.fn();
  const dispatchCount = jest.fn();
  const snapshotCount = jest.fn();
  const contextCount = jest.fn();
  const outboxFindMany = jest.fn();
  const outboxCount = jest.fn();
  const outboxFindFirst = jest.fn();
  const dispatchEventCount = jest.fn();
  const dispatchFindMany = jest.fn();
  const orderCount = jest.fn();
  const queryRaw = jest.fn();
  const systemSettingFindMany = jest.fn();
  const orderFindMany = jest.fn();
  const snapshotFindMany = jest.fn();

  const prisma = {
    trackingSnapshot: { groupBy: snapshotGroupBy, count: snapshotCount, findMany: snapshotFindMany },
    trackingDispatch: {
      groupBy: dispatchGroupBy,
      count: dispatchCount,
      findMany: dispatchFindMany,
    },
    trackingContext: { count: contextCount },
    trackingOutbox: { findMany: outboxFindMany, count: outboxCount, findFirst: outboxFindFirst },
    trackingDispatchEvent: { count: dispatchEventCount },
    order: { count: orderCount, findMany: orderFindMany },
    systemSetting: { findMany: systemSettingFindMany },
    $queryRaw: queryRaw,
  } as any;

  const dlq = { getStats: jest.fn() } as unknown as DlqService;
  const settings = { get: jest.fn() } as any;
  const queue = { getJobCounts: jest.fn(), isPaused: jest.fn() } as any;
  const service = new MonitoringService(attachSqlFake(prisma), dlq, settings, queue, attachSqlFake(prisma) as never);

  // Use a fixed date range for tests
  const range: MonitoringDateRange = buildPresetRange('today');

  beforeEach(() => {
    jest.clearAllMocks();
    snapshotGroupBy.mockResolvedValue([]);
    dispatchGroupBy.mockResolvedValue([]);
    snapshotCount.mockResolvedValue(0);
    contextCount.mockResolvedValue(0);
    outboxFindMany.mockResolvedValue([]);
    outboxCount.mockResolvedValue(0);
    outboxFindFirst.mockResolvedValue(null);
    dispatchEventCount.mockResolvedValue(0);
    dispatchCount.mockResolvedValue(0);
    dispatchFindMany.mockResolvedValue([]);
    orderCount.mockResolvedValue(0);
    queryRaw.mockResolvedValue([{ count: BigInt(0) }]);
    systemSettingFindMany.mockResolvedValue([]);
    orderFindMany.mockResolvedValue([]);
    snapshotFindMany.mockResolvedValue([]);
    queue.getJobCounts.mockResolvedValue({
      waiting: 1, active: 2, delayed: 0, failed: 0, completed: 5,
    });
    queue.isPaused.mockResolvedValue(false);
    (dlq.getStats as jest.Mock).mockResolvedValue({ deadCount: 5, dlqDepth: 2 });
  });

  it('getVolumeByEventType groups snapshots by eventType over the window', async () => {
    snapshotGroupBy.mockResolvedValue([
      { eventType: 'Purchase', _count: 12 },
      { eventType: 'AddToCart', _count: 34 },
    ]);

    await expect(service.getVolumeByEventType(range)).resolves.toEqual([
      { eventType: 'Purchase', count: 12 },
      { eventType: 'AddToCart', count: 34 },
    ]);
    expect(snapshotGroupBy).toHaveBeenCalledWith({
      by: ['eventType'],
      _count: true,
      where: { createdAt: { gte: range.from, lte: range.to } },
    });
  });

  it('getDispatchFunnel defaults every status to 0 and fills matched rows', async () => {
    dispatchGroupBy.mockResolvedValue([
      { status: 'PENDING', _count: 3 },
      { status: 'SENT', _count: 7 },
      { status: 'DEAD', _count: 1 },
    ]);

    await expect(service.getDispatchFunnel('meta', range)).resolves.toEqual({
      pending: 3,
      sending: 0,
      sent: 7,
      retry: 0,
      failed: 0,
      dead: 1,
      skipped: 0,
      deduped: 0,
    });
    expect(dispatchGroupBy).toHaveBeenCalledWith({
      by: ['status'],
      _count: true,
      where: { provider: 'meta', createdAt: { gte: range.from, lte: range.to } },
    });
  });

  it('getDispatchFunnel covers every DISPATCH_STATUS key (funnel completeness)', async () => {
    dispatchGroupBy.mockResolvedValue([
      { status: 'PENDING', _count: 1 },
      { status: 'SENDING', _count: 1 },
      { status: 'SENT', _count: 1 },
      { status: 'RETRY', _count: 1 },
      { status: 'FAILED', _count: 1 },
      { status: 'DEAD', _count: 1 },
      { status: 'SKIPPED', _count: 1 },
      { status: 'DEDUPED', _count: 1 },
    ]);

    const funnel = await service.getDispatchFunnel('meta', range);
    expect(Object.values(funnel)).toEqual([1, 1, 1, 1, 1, 1, 1, 1]);
    expect(Object.keys(funnel).sort()).toEqual(
      ['dead', 'deduped', 'failed', 'pending', 'retry', 'sending', 'sent', 'skipped'].sort(),
    );
  });

  it('getDeadStats delegates to DlqService.getStats', async () => {
    await expect(service.getDeadStats()).resolves.toEqual({ deadCount: 5, dlqDepth: 2 });
    expect(dlq.getStats).toHaveBeenCalledTimes(1);
  });

  it('getRetryHistogram groups by attemptCount and sorts ascending', async () => {
    dispatchGroupBy.mockResolvedValue([
      { attemptCount: 3, _count: 2 },
      { attemptCount: 1, _count: 10 },
      { attemptCount: 2, _count: 4 },
    ]);

    await expect(service.getRetryHistogram()).resolves.toEqual([
      { attemptCount: 1, count: 10 },
      { attemptCount: 2, count: 4 },
      { attemptCount: 3, count: 2 },
    ]);
    expect(dispatchGroupBy).toHaveBeenCalledWith({
      by: ['attemptCount'],
      _count: true,
      where: { attemptCount: { gt: 0 } },
    });
  });

  it('getTopFailures groups non-null errorMsg for FAILED/DEAD, truncates to 300 chars, orders by count desc', async () => {
    const long = 'x'.repeat(400);
    dispatchGroupBy.mockResolvedValue([
      { errorMsg: long, _count: 9 },
      { errorMsg: 'timeout', _count: 3 },
    ]);

    const result = await service.getTopFailures(5);
    expect(result).toEqual([
      { errorMsg: 'x'.repeat(300), count: 9 },
      { errorMsg: 'timeout', count: 3 },
    ]);
    expect(dispatchGroupBy).toHaveBeenCalledWith({
      by: ['errorMsg'],
      _count: true,
      where: { errorMsg: { not: null }, status: { in: ['FAILED', 'DEAD'] } },
      orderBy: { _count: { errorMsg: 'desc' } },
      take: 5,
    });
  });

  it('getTopFailures defaults limit to 10', async () => {
    dispatchGroupBy.mockResolvedValue([]);
    await service.getTopFailures();
    expect(dispatchGroupBy).toHaveBeenCalledWith(expect.objectContaining({ take: 10 }));
  });

  it('getFreshness computes mean and nearest-rank p95 of capture->dispatch latency in seconds', async () => {
    const base = new Date('2026-08-02T00:00:00.000Z');
    const rows = Array.from({ length: 20 }, (_, i) => ({
      createdAt: base,
      // 1..20 seconds of capture->dispatch latency
      dispatchedAt: new Date(base.getTime() + (i + 1) * 1000),
    }));
    outboxFindMany.mockResolvedValue(rows);

    const stats = await service.getFreshness(range);
    expect(stats.avgCaptureToDispatchSec).toBeCloseTo(10.5, 5);
    // nearest-rank p95: ceil(0.95 * 20) = 19th sorted value (1-based) => 19 sec
    expect(stats.p95CaptureToDispatchSec).toBeCloseTo(19, 5);
    expect(outboxFindMany).toHaveBeenCalledWith({
      where: { dispatchedAt: { not: null }, createdAt: { gte: range.from, lte: range.to } },
      select: { createdAt: true, dispatchedAt: true },
    });
  });

  it('getFreshness returns zeros when no dispatched outbox is in the window', async () => {
    outboxFindMany.mockResolvedValue([]);
    await expect(service.getFreshness(range)).resolves.toEqual({
      avgCaptureToDispatchSec: 0,
      p95CaptureToDispatchSec: 0,
    });
  });

  it('getDedupKeyUsage counts event_id snapshots and external_id/fbp/fbc context rows', async () => {
    snapshotCount.mockResolvedValueOnce(50);
    contextCount
      .mockResolvedValueOnce(40) // external_id — every TrackingContext row carries one
      .mockResolvedValueOnce(30) // fbp
      .mockResolvedValueOnce(12); // fbc

    await expect(service.getDedupKeyUsage(range)).resolves.toEqual([
      { key: 'event_id', events: 50 },
      { key: 'context_external_id', events: 40 },
      { key: 'fbp', events: 30 },
      { key: 'fbc', events: 12 },
    ]);
    expect(snapshotCount).toHaveBeenCalledTimes(1);
    expect(contextCount).toHaveBeenNthCalledWith(1, {
      where: { createdAt: { gte: range.from, lte: range.to } },
    });
    expect(contextCount).toHaveBeenNthCalledWith(2, {
      where: {
        createdAt: { gte: range.from, lte: range.to },
        identifiers: { path: ['meta', 'fbp', 'value'], not: Prisma.DbNull },
      },
    });
    expect(contextCount).toHaveBeenNthCalledWith(3, {
      where: {
        createdAt: { gte: range.from, lte: range.to },
        identifiers: { path: ['meta', 'fbc', 'value'], not: Prisma.DbNull },
      },
    });
  });

  it('getRelayHealth reports relay on/off plus outbox backlog depth and oldest pending age', async () => {
    (settings.get as jest.Mock).mockResolvedValue('true');
    outboxCount.mockResolvedValueOnce(3).mockResolvedValueOnce(1); // pending, claimed
    outboxFindFirst.mockResolvedValue({ nextAttemptAt: new Date(Date.now() - 60_000) });

    await expect(service.getRelayHealth()).resolves.toEqual({
      relayEnabled: true,
      pendingCount: 3,
      claimedCount: 1,
      oldestPendingAgeSec: 60,
    });
    expect(settings.get).toHaveBeenCalledWith('tracking_relay_enabled', 'TRACKING_RELAY_ENABLED');
  });

  it('getRelayHealth returns null oldest age when nothing is due and relay off', async () => {
    (settings.get as jest.Mock).mockResolvedValue(null);
    outboxCount.mockResolvedValueOnce(0).mockResolvedValueOnce(0);
    outboxFindFirst.mockResolvedValue({ nextAttemptAt: new Date(Date.now() + 5_000) });

    await expect(service.getRelayHealth()).resolves.toEqual({
      relayEnabled: false,
      pendingCount: 0,
      claimedCount: 0,
      oldestPendingAgeSec: null,
    });
  });

  it('getMirrorCapture computes the browser-origin share of captures', async () => {
    outboxCount.mockResolvedValueOnce(10).mockResolvedValueOnce(59); // browser, total

    await expect(service.getMirrorCapture(range)).resolves.toEqual({
      totalSnapshots: 59,
      browserOrigin: 10,
      serverOrigin: 49,
      browserMirrorRatio: 10 / 59,
    });
    expect(outboxCount).toHaveBeenNthCalledWith(1, {
      where: {
        createdAt: { gte: range.from, lte: range.to },
        configSnapshot: { path: ['source'], equals: 'browser' },
      },
    });
    expect(outboxCount).toHaveBeenNthCalledWith(2, {
      where: { createdAt: { gte: range.from, lte: range.to } },
    });
  });

  it('getMirrorCapture returns a zero ratio when there are no captures', async () => {
    outboxCount.mockResolvedValueOnce(0).mockResolvedValueOnce(0);
    await expect(service.getMirrorCapture(range)).resolves.toEqual({
      totalSnapshots: 0,
      browserOrigin: 0,
      serverOrigin: 0,
      browserMirrorRatio: 0,
    });
  });

  it('getRuntimeHealth returns relay/redis/queue/dispatcher runtime health', async () => {
    // relay off
    (settings.get as jest.Mock).mockResolvedValue(null);
    outboxCount.mockResolvedValueOnce(0).mockResolvedValueOnce(0);
    outboxFindFirst.mockResolvedValue({ nextAttemptAt: new Date(Date.now() + 1_000) });
    // dispatcher sending rows
    dispatchCount.mockResolvedValueOnce(2);
    // queue + redis reachable via the mocks in beforeEach

    await expect(service.getRuntimeHealth()).resolves.toEqual({
      relay: {
        relayEnabled: false,
        pendingCount: 0,
        claimedCount: 0,
        oldestPendingAgeSec: null,
      },
      redis: { connected: true },
      queue: {
        waiting: 1, active: 2, delayed: 0, failed: 0, completed: 5, reachable: true,
      },
      dispatcher: { sending: 2 },
    });
  });

  it('getRuntimeHealth degrades redis/queue when the queue is unreachable', async () => {
    // redisConnected() probes Redis via queue.isPaused(), which rejects when
    // the Redis connection is down — simulate that, plus a failing job-count read.
    queue.isPaused.mockRejectedValue(new Error('redis down'));
    queue.getJobCounts.mockRejectedValue(new Error('redis down'));
    dispatchCount.mockResolvedValueOnce(0);

    const health = await service.getRuntimeHealth();
    expect(health.redis.connected).toBe(false);
    expect(health.queue.reachable).toBe(false);
    expect(health.queue.active).toBe(-1);
    expect(health.dispatcher.sending).toBe(0);
  });

  it('getEmqProxy computes the flagged share of windowed dispatches', async () => {
    // Step 3: the denominator is a dispatch-ROW count (one row per destination
    // delivery), not a lifecycle-event count — an event-based denominator was
    // inflated by the events each delivery emits and drifted with destination
    // fan-out.
    dispatchEventCount.mockResolvedValueOnce(3); // quality-flagged
    dispatchCount.mockResolvedValueOnce(10); // destination delivery rows
    await expect(service.getEmqProxy(range)).resolves.toEqual({
      windowedDispatches: 10,
      qualityFlagged: 3,
      noEmPhShare: 0.3,
    });
    expect(dispatchEventCount).toHaveBeenNthCalledWith(1, {
      where: {
        createdAt: { gte: range.from, lte: range.to },
        message: { startsWith: 'match-key quality:' },
      },
    });
    expect(dispatchCount).toHaveBeenNthCalledWith(1, {
      where: { createdAt: { gte: range.from, lte: range.to } },
    });
  });

  it('getEmqProxy returns a zero share when there are no dispatches', async () => {
    dispatchEventCount.mockResolvedValueOnce(0);
    dispatchCount.mockResolvedValueOnce(0);
    await expect(service.getEmqProxy(range)).resolves.toEqual({
      windowedDispatches: 0,
      qualityFlagged: 0,
      noEmPhShare: 0,
    });
  });

  describe('getQualityRates (Wave-2.4 MON-3)', () => {
    it('combines the terminal funnel, replay volume, dedup/retry rates, and EMQ + mirror proxies', async () => {
      dispatchGroupBy.mockResolvedValue([
        { status: 'SENT', _count: 40 },
        { status: 'DEDUPED', _count: 10 },
        { status: 'FAILED', _count: 3 },
        { status: 'DEAD', _count: 2 },
        { status: 'RETRY', _count: 5 },
      ]);
      // getQualityRates reads (Step 3): dispatch rows that needed a retry, then
      // windowed dispatch rows; then replay transitions; getEmqProxy adds the
      // quality-flagged event count + a windowed dispatch-row count; the
      // capture-dedup marker count + the windowed snapshot count close it out.
      // getMirrorCapture adds outboxCount ×2.
      dispatchCount
        .mockResolvedValueOnce(8) // rows with attemptCount > 0 (retriedRows)
        .mockResolvedValueOnce(120) // windowed destination delivery rows
        .mockResolvedValueOnce(120); // getEmqProxy windowed rows
      dispatchEventCount
        .mockResolvedValueOnce(2) // replay transitions
        .mockResolvedValueOnce(30) // quality-flagged
        .mockResolvedValueOnce(10); // 'capture dedup' markers
      snapshotCount.mockResolvedValueOnce(100); // capturedSnapshots
      outboxCount.mockResolvedValueOnce(60).mockResolvedValueOnce(120);

      const quality = await service.getQualityRates(range);
      expect(quality).toMatchObject({
        windowedDispatches: 120,
        sent: 40,
        deduped: 10,
        failed: 3,
        dead: 2,
        retried: 5,
        replayed: 2,
        dedupedCaptures: 10,
        capturedSnapshots: 100,
        dedupRate: 10 / 110,
        // retriedRows / windowedDispatches — fan-out invariant.
        retryRate: 8 / 120,
      });
      expect(quality.emq).toEqual({
        windowedDispatches: 120,
        qualityFlagged: 30,
        noEmPhShare: 0.25,
      });
      expect(quality.mirror).toMatchObject({
        browserOrigin: 60,
        totalSnapshots: 120,
        browserMirrorRatio: 0.5,
      });
    });

    it('zero-fills the rated fields when nothing dispatched in the window', async () => {
      dispatchGroupBy.mockResolvedValue([]);
      const quality = await service.getQualityRates(range);
      expect(quality).toMatchObject({
        windowedDispatches: 0,
        sent: 0,
        deduped: 0,
        failed: 0,
        dead: 0,
        retried: 0,
        replayed: 0,
        dedupRate: 0,
        retryRate: 0,
      });
      expect(quality.emq.noEmPhShare).toBe(0);
    });

    it('retryRate is a share of destination DELIVERIES (fan-out invariant)', async () => {
      // 8 of 120 destination deliveries needed a retry. Because both terms are
      // dispatch ROWS, adding a second destination per event scales numerator and
      // denominator together — the rate stays 8/120 instead of being diluted by
      // the destination count (the pre-Step-3 event-based denominator scaled with
      // lifecycle events per delivery AND with fan-out).
      dispatchCount
        .mockResolvedValueOnce(8) // rows with attemptCount > 0
        .mockResolvedValueOnce(120) // windowed destination delivery rows
        .mockResolvedValueOnce(120); // getEmqProxy windowed rows
      dispatchEventCount.mockResolvedValue(0);

      const quality = await service.getQualityRates(range);

      expect(quality.retryRate).toBeCloseTo(8 / 120);
      expect(dispatchCount).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ attemptCount: { gt: 0 } }),
        }),
      );
      // The denominator is a row count, never a lifecycle-event count.
      expect(dispatchCount).toHaveBeenCalledWith({
        where: { createdAt: { gte: range.from, lte: range.to } },
      });
    });
  });

  describe('getPurchaseReconciliation (Step 3 — canonical counts are not multiplied by destinations)', () => {
    const reconcile = async (dispatchRows: unknown[]) => {
      orderCount.mockResolvedValue(1);
      snapshotCount.mockResolvedValue(1); // canonicalPurchases = 1 business event
      snapshotGroupBy.mockResolvedValue([{ eventId: 'purchase_ord-1' }]);
      queryRaw.mockResolvedValue([{ count: BigInt(1) }]);
      dispatchFindMany.mockResolvedValue(dispatchRows);
      orderFindMany.mockResolvedValue([]);
      snapshotFindMany.mockResolvedValue([{ payload: { triggerMode: 'instant' }, id: 's1', eventId: 'purchase_ord-1', orderId: 'ord-1', createdAt: new Date() }]);
      systemSettingFindMany.mockResolvedValue([
        { key: 'tracking_meta_purchase_mode', value: 'instant' },
        { key: 'tracking_send_website_orders', value: 'true' },
      ]);
      dispatchEventCount.mockResolvedValue(0);
      return service.getPurchaseReconciliation(range);
    };

    it('counts ONE business Purchase while delivery rows fan out per destination', async () => {
      const result = await reconcile([
        { provider: 'meta', destinationId: 'primary', status: 'SENT', orderId: 'ord-1' },
        { provider: 'meta', destinationId: 'secondary', status: 'SENT', orderId: 'ord-1' },
      ]);

      // Canonical, snapshot/outbox-level — NOT multiplied by the destination count.
      expect(result.newOrders).toBe(1);
      expect(result.canonicalPurchases).toBe(1);

      // Provider delivery counts ARE per destination.
      const metaProvider = result.providerReconciliation.find((p: any) => p.provider === 'meta');
      expect(metaProvider).toBeDefined();
      expect(metaProvider!.sent).toBe(2);
      expect(metaProvider!.pending).toBe(0);
      expect(metaProvider!.failed).toBe(0);
      expect(metaProvider!.skipped).toBe(0);
    });

    it('keys a destination-less legacy row as provider:default', async () => {
      const result = await reconcile([
        { provider: 'meta', destinationId: null, status: 'FAILED', orderId: 'ord-1' },
        { provider: 'tiktok', destinationId: 'default', status: 'SKIPPED', orderId: 'ord-1' },
      ]);

      const metaProvider = result.providerReconciliation.find((p: any) => p.provider === 'meta');
      const tiktokProvider = result.providerReconciliation.find((p: any) => p.provider === 'tiktok');
      expect(metaProvider).toBeDefined();
      expect(tiktokProvider).toBeDefined();
      expect(metaProvider!.failed).toBe(1);
      expect(tiktokProvider!.skipped).toBe(1);
      // Still one canonical business event despite multiple delivery states.
      expect(result.canonicalPurchases).toBe(1);
    });

    it('buckets DEAD and FAILED together, and PENDING/RETRY as pending', async () => {
      const result = await reconcile([
        { provider: 'meta', destinationId: 'a', status: 'DEAD', orderId: 'ord-1' },
        { provider: 'meta', destinationId: 'b', status: 'PENDING', orderId: 'ord-1' },
        { provider: 'meta', destinationId: 'c', status: 'RETRY', orderId: 'ord-1' },
        { provider: 'meta', destinationId: 'd', status: 'SENT', orderId: 'ord-1' },
      ]);

      const metaProvider = result.providerReconciliation.find((p: any) => p.provider === 'meta');
      expect(metaProvider).toBeDefined();
      expect(metaProvider!.sent).toBe(1);
      expect(metaProvider!.pending).toBe(2);
      expect(metaProvider!.failed).toBe(1);
      expect(metaProvider!.skipped).toBe(0);
    });

    it('matches a snapshot stored under displayId to its eligible order (UUID vs displayId)', async () => {
      // Snapshots store orderId = displayId (ORD-…); the business side keys on
      // the internal UUID. Matching on one form only produced Matched 0 with
      // Missing = UUIDs and Unexpected = displayIds.
      orderFindMany.mockResolvedValue([
        {
          id: 'uuid-1',
          displayId: 'ORD-261007-0018',
          timeline: [],
          source: 'website',
          salesChannel: null,
          sourcePlatform: null,
          sourceType: null,
          posSessionId: null,
          status: { name: 'Pending' },
        },
      ]);
      snapshotFindMany.mockResolvedValue([
        {
          payload: { triggerMode: 'instant' },
          id: 's1',
          eventId: 'purchase_uuid-1',
          orderId: 'ORD-261007-0018',
          createdAt: new Date(),
        },
      ]);
      systemSettingFindMany.mockResolvedValue([
        { key: 'tracking_meta_purchase_mode', value: 'instant' },
        { key: 'tracking_send_website_orders', value: 'true' },
      ]);
      orderCount.mockResolvedValue(1);
      dispatchFindMany.mockResolvedValue([]);
      dispatchEventCount.mockResolvedValue(0);

      const result = await service.getPurchaseReconciliation(range);

      expect(result.matchedPurchases).toBe(1);
      expect(result.missingOrderIds).toEqual([]);
      expect(result.unexpectedPurchases).toBe(0);
      expect(result.unexpectedOrderIds).toEqual([]);
    });
  });

  describe('getIdentityCoverage (incident follow-up, 2026-08-10)', () => {
    it('reports per-field coverage ratios over snapshot payloads and contexts', async () => {
      snapshotCount
        .mockResolvedValueOnce(80) // email
        .mockResolvedValueOnce(10) // phone
        .mockResolvedValueOnce(25) // firstName
        .mockResolvedValueOnce(5) // lastName
        .mockResolvedValueOnce(12) // city
        .mockResolvedValueOnce(0) // state
        .mockResolvedValueOnce(0) // zip
        .mockResolvedValueOnce(12) // country
        .mockResolvedValueOnce(100); // snapshot base
      contextCount
        .mockResolvedValueOnce(30) // ip
        .mockResolvedValueOnce(28) // userAgent
        .mockResolvedValueOnce(40); // context base

      const rows = await service.getIdentityCoverage(range);

      expect(rows).toEqual([
        { field: 'email', base: 'snapshot', count: 80, total: 100, coverage: 0.8 },
        { field: 'phone', base: 'snapshot', count: 10, total: 100, coverage: 0.1 },
        { field: 'firstName', base: 'snapshot', count: 25, total: 100, coverage: 0.25 },
        { field: 'lastName', base: 'snapshot', count: 5, total: 100, coverage: 0.05 },
        { field: 'city', base: 'snapshot', count: 12, total: 100, coverage: 0.12 },
        { field: 'state', base: 'snapshot', count: 0, total: 100, coverage: 0 },
        { field: 'zip', base: 'snapshot', count: 0, total: 100, coverage: 0 },
        { field: 'country', base: 'snapshot', count: 12, total: 100, coverage: 0.12 },
        { field: 'ip', base: 'context', count: 30, total: 40, coverage: 0.75 },
        { field: 'userAgent', base: 'context', count: 28, total: 40, coverage: 0.7 },
      ]);
      expect(snapshotCount).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            payload: { path: ['customer', 'email'], not: Prisma.DbNull },
          }),
        }),
      );
    });

    it('returns zero-filled rows when nothing was captured', async () => {
      const rows = await service.getIdentityCoverage(range);
      expect(rows.every((r) => r.count === 0 && r.coverage === 0)).toBe(true);
    });
  });

  describe('getWatchdog (Wave-2.4 MON-4)', () => {
    // Persistent (non-OwOnce) mocks: getWatchdog fans out to getRuntimeHealth +
    // getQualityRates concurrently, so a sequential mock queue would be order-racy.
    // A prior test rejects queue.isPaused to simulate a Redis outage;
    // restore the healthy value for the tests that need Redis up.
    const restoreRedisUp = () => {
      queue.isPaused.mockResolvedValue(false);
    };

    it('reports no violations on a healthy pipeline', async () => {
      restoreRedisUp();
      (settings.get as jest.Mock).mockResolvedValue('true'); // relay enabled
      outboxFindFirst.mockResolvedValue({
        nextAttemptAt: new Date(Date.now() + 5_000), // relay current
      });
      outboxCount.mockResolvedValue(0);
      dispatchCount.mockResolvedValue(0);
      dispatchGroupBy.mockResolvedValue([]);
      dispatchEventCount.mockResolvedValue(0);

      await expect(service.getWatchdog(range)).resolves.toEqual([]);
    });

    it('flags retry-rate-high from the destination-row retry rate (fan-out invariant)', async () => {
      restoreRedisUp();
      (settings.get as jest.Mock).mockResolvedValue('true');
      outboxFindFirst.mockResolvedValue({
        nextAttemptAt: new Date(Date.now() + 5_000), // relay current
      });
      outboxCount.mockResolvedValue(0);
      dispatchGroupBy.mockResolvedValue([]);
      dispatchEventCount.mockResolvedValue(0);
      snapshotCount.mockResolvedValue(0);
      contextCount.mockResolvedValue(0);
      // getWatchdog fans out to four services concurrently, so key the mock on the
      // WHERE clause instead of call order (an OwOnce queue would be racy):
      //   attemptCount  -> rows that needed a retry
      //   status        -> getRuntimeHealth's in-flight dispatcher count
      //   otherwise     -> windowed destination delivery rows
      // 60/120 = 0.5, above RETRY_RATE_MAX (0.2).
      dispatchCount.mockImplementation(({ where }: any) =>
        Promise.resolve(
          where?.attemptCount ? 60 : where?.status ? 0 : 120,
        ),
      );

      const violations = await service.getWatchdog(range);

      expect(violations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: 'retry-rate-high', severity: 'warning' }),
        ]),
      );
    });

    it('does NOT flag retry-rate-high when the row-based rate is under the threshold', async () => {
      restoreRedisUp();
      (settings.get as jest.Mock).mockResolvedValue('true');
      outboxFindFirst.mockResolvedValue({
        nextAttemptAt: new Date(Date.now() + 5_000),
      });
      outboxCount.mockResolvedValue(0);
      dispatchGroupBy.mockResolvedValue([]);
      dispatchEventCount.mockResolvedValue(0);
      snapshotCount.mockResolvedValue(0);
      contextCount.mockResolvedValue(0);
      // 12/120 = 0.1, under the 0.2 threshold.
      dispatchCount.mockImplementation(({ where }: any) =>
        Promise.resolve(
          where?.attemptCount ? 12 : where?.status ? 0 : 120,
        ),
      );

      const violations = await service.getWatchdog(range);

      expect(
        violations.some((v) => v.code === 'retry-rate-high'),
      ).toBe(false);
    });

    it('flags a critical relay backlog when the oldest pending outbox is stale', async () => {
      restoreRedisUp();
      (settings.get as jest.Mock).mockResolvedValue('true');
      outboxFindFirst.mockResolvedValue({
        nextAttemptAt: new Date(Date.now() - 90_000), // 90s past due
      });
      outboxCount.mockResolvedValue(0);
      dispatchCount.mockResolvedValue(0);
      dispatchGroupBy.mockResolvedValue([]);
      dispatchEventCount.mockResolvedValue(0);

      const violations = await service.getWatchdog(range);
      expect(violations).toEqual([
        expect.objectContaining({
          severity: 'critical',
          code: 'relay-backlog',
        }),
      ]);
    });

    it('flags critical redis + queue outages and info relay-disabled', async () => {
      queue.isPaused.mockRejectedValue(new Error('redis down'));
      queue.getJobCounts.mockRejectedValue(new Error('redis down'));
      (settings.get as jest.Mock).mockResolvedValue(null); // relay disabled
      outboxCount.mockResolvedValue(0);
      outboxFindFirst.mockResolvedValue(null);
      dispatchCount.mockResolvedValue(0);
      dispatchGroupBy.mockResolvedValue([]);
      dispatchEventCount.mockResolvedValue(0);

      const codes = (await service.getWatchdog(range)).map((v) => v.code);
      expect(codes).toEqual(expect.arrayContaining(['redis-down', 'queue-down', 'relay-disabled']));
      expect(
        (await service.getWatchdog(range)).filter((v) => v.severity === 'critical').map((v) => v.code),
      ).toEqual(expect.arrayContaining(['redis-down', 'queue-down']));
    });

    it('flags elevated retry rate, terminal-failure spike, and EMQ match gap', async () => {
      restoreRedisUp();
      (settings.get as jest.Mock).mockResolvedValue('true'); // relay enabled
      queue.getJobCounts.mockResolvedValue({
        waiting: 1, active: 2, delayed: 0, failed: 0, completed: 5,
      });
      outboxFindFirst.mockResolvedValue({
        nextAttemptAt: new Date(Date.now() + 5_000), // relay current
      });
      outboxCount.mockResolvedValue(0);
      snapshotCount.mockResolvedValue(0);
      contextCount.mockResolvedValue(0);
      dispatchGroupBy.mockResolvedValue([
        { status: 'SENT', _count: 5 },
        { status: 'FAILED', _count: 12 },
        { status: 'DEAD', _count: 3 },
      ]);
      // Step 3 row-based rates: key mocks on the WHERE clause (concurrent fan-out).
      //   attemptCount -> rows that needed a retry (30/100 = 0.3 > 0.2)
      //   status       -> dispatcher in-flight count (0, no back-pressure)
      //   otherwise    -> windowed destination delivery rows (100)
      dispatchCount.mockImplementation(({ where }: any) =>
        Promise.resolve(
          where?.attemptCount ? 30 : where?.status ? 0 : 100,
        ),
      );
      //   replay marker -> 0; quality flag -> 60 (60/100 = 0.6 >= 0.5); else 0.
      dispatchEventCount.mockImplementation((args: any) => {
        const msg = args?.where?.message;
        if (msg && typeof msg === 'object' && typeof msg.startsWith === 'string')
          return Promise.resolve(60);
        return Promise.resolve(0);
      });

      const violations = await service.getWatchdog(range);
      const codes = violations.map((v) => v.code);
      expect(codes).toEqual(
        expect.arrayContaining(['dead-failure-spike', 'retry-rate-high', 'emq-match-gap']),
      );
      for (const code of ['dead-failure-spike', 'retry-rate-high', 'emq-match-gap']) {
        expect(violations.find((v) => v.code === code)?.severity).toBe('warning');
      }
    });

    it('flags the DLQ pile-up, mirror collapse, and low identity coverage (2026-08-10 signals)', async () => {
      restoreRedisUp();
      (settings.get as jest.Mock).mockResolvedValue('true');
      outboxFindFirst.mockResolvedValue({
        nextAttemptAt: new Date(Date.now() + 5_000),
      });
      // deep DLQ + dead outbox rows
      (dlq.getStats as jest.Mock).mockResolvedValue({ deadCount: 9000, dlqDepth: 9000 });
      // mirror: total 200, browser 50 → ratio 0.25 < 0.5.
      // getWatchdog Fans out concurrently, so value mocks must be order-agnostic:
      // inspect the where-clause instead of sequencing mockResolvedValueOnce.
      outboxCount.mockImplementation((args: any) =>
        args?.where?.configSnapshot?.path?.[0] === 'source' ? 50 : 200,
      );
      // identity coverage: email 20/200, ip 50/150 (context base 150)
      snapshotCount.mockImplementation((args: any) => {
        const path = args?.where?.payload?.path;
        if (Array.isArray(path)) return path[1] === 'email' ? 20 : 0;
        return 200; // snapshot base + capturedSnapshots
      });
      contextCount.mockImplementation((args: any) => {
        if (args?.where?.ip) return 50;
        if (args?.where?.userAgent) return 50;
        return 150; // context base
      });
      dispatchEventCount.mockResolvedValue(0);
      dispatchGroupBy.mockResolvedValue([]);
      dispatchCount.mockResolvedValue(0);

      const violations = await service.getWatchdog(range);
      const codes = violations.map((v) => v.code);
      expect(codes).toEqual(
        expect.arrayContaining(['dlq-depth-high', 'mirror-collapse', 'identity-coverage-low', 'context-coverage-low']),
      );
      expect(violations.filter((v) => v.code === 'dlq-depth-high').length).toBe(1);
    });
  });

  describe('getHealthScore (Wave-2.4 MON-4)', () => {
    // The getWatchdog redis-outage test rejects queue.isPaused; restore the
    // healthy value for the health-score tests that need Redis up.
    const restoreRedisUp = () => {
      queue.isPaused.mockResolvedValue(false);
    };

    it('scores 100 / grade A on a healthy pipeline with no penalties', async () => {
      restoreRedisUp();
      (settings.get as jest.Mock).mockResolvedValue('true');
      outboxFindFirst.mockResolvedValue({
        nextAttemptAt: new Date(Date.now() + 5_000),
      });
      outboxCount.mockResolvedValue(0);
      dispatchCount.mockResolvedValue(0);
      dispatchGroupBy.mockResolvedValue([]);
      dispatchEventCount.mockResolvedValue(0);

      await expect(service.getHealthScore(range)).resolves.toEqual({
        score: 100,
        grade: 'A',
        penalties: [],
      });
    });

    it('penalizes a relay backlog (20) and queue outage (20) → 60 / D', async () => {
      restoreRedisUp();
      (settings.get as jest.Mock).mockResolvedValue('true');
      outboxFindFirst.mockResolvedValue({
        nextAttemptAt: new Date(Date.now() - 90_000),
      });
      queue.getJobCounts.mockRejectedValue(new Error('queue down'));
      outboxCount.mockResolvedValue(0);
      dispatchCount.mockResolvedValue(0);
      dispatchGroupBy.mockResolvedValue([]);
      dispatchEventCount.mockResolvedValue(0);

      const result = await service.getHealthScore(range);
      expect(result.score).toBe(60);
      expect(result.grade).toBe('D');
      expect(result.penalties).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: 'relay-backlog', points: 20 }),
          expect.objectContaining({ code: 'queue-down', points: 20 }),
        ]),
      );
    });

    it('clamps the score at 0 when penalties exceed 100', async () => {
      (settings.get as jest.Mock).mockResolvedValue('true');
      outboxFindFirst.mockResolvedValue({
        nextAttemptAt: new Date(Date.now() - 90_000), // relay-backlog -20
      });
      queue.getJobCounts.mockRejectedValue(new Error('redis down')); // queue-down -20
      queue.isPaused.mockRejectedValue(new Error('redis down')); // redis-down -20
      // Step 3 row-based rates: 60/100 retried (retry-rate-high -10) and 60/100
      // quality-flagged (emq-match-gap -10). Together with relay-backlog (20) +
      // redis-down (20) + queue-down (20) + dead-failure-spike (20) = 100 -> 0.
      dispatchCount.mockImplementation(({ where }: any) =>
        Promise.resolve(
          where?.attemptCount ? 60 : where?.status ? 0 : 100,
        ),
      );
      dispatchEventCount.mockImplementation((args: any) => {
        const msg = args?.where?.message;
        if (msg && typeof msg === 'object' && typeof msg.startsWith === 'string')
          return Promise.resolve(60);
        return Promise.resolve(0);
      });
      dispatchGroupBy.mockResolvedValue([
        { status: 'FAILED', _count: 100 }, // dead-failure-spike -20
        { status: 'DEAD', _count: 100 },
      ]);
      outboxCount.mockResolvedValue(0);
      snapshotCount.mockResolvedValue(0);
      contextCount.mockResolvedValue(0);

      const result = await service.getHealthScore(range);
      expect(result.score).toBe(0);
      expect(result.grade).toBe('F');
    });
  });
});
