import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { TrackingDispatcherService, DispatchJob } from '../tracking-dispatcher.service';
import {
  DispatchResult,
  TrackingProviderAdapter,
} from '../adapters';
import { buildAdapterRegistry } from '../adapters';

jest.mock('../adapters', () => ({
  ...jest.requireActual('../adapters'),
  buildAdapterRegistry: jest.fn(),
}));

const mockBuildAdapterRegistry = buildAdapterRegistry as jest.MockedFunction<
  typeof buildAdapterRegistry
>;

const okResult = (over: Partial<DispatchResult> = {}) => ({
  ok: true,
  retryable: false,
  providerEventId: 'purchase_ord-1',
  httpStatus: 200,
  rawResponse: '{"ok":true}',
  ...over,
});

const buildPayload = (eventType = 'Purchase') => ({
  eventName: eventType,
  eventId: 'purchase_ord-1',
  eventTime: 1722585600,
  eventType,
});

describe('TrackingDispatcherService (outbox -> adapters -> dispatch rows)', () => {
  const snapshotFindUnique = jest.fn();
  const outboxFindUnique = jest.fn();
  const outboxUpdate = jest.fn();
  const dispatchFindUnique = jest.fn();
  const dispatchCreate = jest.fn();
  const dispatchUpdate = jest.fn();
  const dispatchEventCreate = jest.fn();
  const contextGetByCtxId = jest.fn();
  const settingsGet = jest.fn();
  const getTestEventCode = jest.fn();
  const isEnabledOrDefault = jest.fn();
  const getMetaDestinations = jest.fn();
  const configGet = jest.fn();
  const dlqMirror = jest.fn();
  const replayArchive = jest.fn();
  const archiveFindUnique = jest.fn();

  const prisma = {
    trackingSnapshot: { findFirst: snapshotFindUnique },
    trackingReplayArchive: { findFirst: archiveFindUnique },
    trackingOutbox: { findFirst: outboxFindUnique, update: outboxUpdate },
    trackingDispatch: {
      findFirst: dispatchFindUnique,
      create: dispatchCreate,
      update: dispatchUpdate,
    },
    trackingDispatchEvent: { create: dispatchEventCreate },
  } as any;
  const context = { getByCtxId: contextGetByCtxId } as any;
  const settings = {
    get: settingsGet,
    getTestEventCode,
    isEnabledOrDefault,
    // Step 3 — the dispatcher resolves the live destination list for the
    // removal check and for per-destination credentials. Default: no configured
    // destinations, so a legacy snapshot dispatches through the legacy path.
    getMetaDestinations,
  } as any;
  const config = { get: configGet } as any;
  const dlq = { mirror: dlqMirror } as any;
  const replay = { archive: replayArchive } as any;
  const identity = { resolveForOrder: jest.fn(), resolveFbLoginIdForCustomer: jest.fn() } as any;
  const service = new TrackingDispatcherService(attachSqlFake(prisma), context, settings, config, dlq, replay, identity, attachSqlFake(prisma) as never);

  const snapshot = {
    id: 'snap-1',
    eventId: 'purchase_ord-1',
    eventType: 'Purchase',
    orderId: 'ord-1',
    ctxId: 'ctx-1',
    eventTime: BigInt(1722585600),
    actionSource: 'website',
    schemaVersion: 1,
    payload: { value: 100, currency: 'BDT', orderId: 'ord-1' },
  };
  const outbox = {
    id: 'outbox-1',
    snapshotId: 'snap-1',
    configSnapshot: { enabledProviders: ['meta', 'tiktok'], successPolicy: 'ALL_SENT' },
    status: 'CLAIMED',
    attemptCount: 0,
  };
  const contextRow = {
    ctxId: 'ctx-1',
    externalId: 'ext-1',
    ip: '1.2.3.4',
    userAgent: 'Mozilla/5.0',
    url: 'https://ecomate.example/checkout',
    referrer: 'https://ecomate.example/product/sku-1',
    identifiers: {
      meta: {
        fbp: { value: 'fbp.1', firstSeenAt: '' },
        fbc: { value: 'fbc.2', firstSeenAt: '' },
      },
      google: {
        gaClientId: { value: 'ga-1', firstSeenAt: '' },
        gclid: { value: 'gcl-1', firstSeenAt: '' },
      },
      tiktok: { ttclid: { value: 'ttc-1', firstSeenAt: '' } },
    },
  };

  const metaSend = jest.fn();
  const tiktokSend = jest.fn();
  const fakeMeta: TrackingProviderAdapter = {
    provider: 'meta',
    version: 1,
    providerApiVersion: 'v22.0',
    supports: () => true,
    build: (snapshot) => buildPayload(snapshot.eventType),
    send: metaSend,
  };
  const fakeTiktok: TrackingProviderAdapter = {
    provider: 'tiktok',
    version: 1,
    providerApiVersion: 'v1.3',
    supports: () => true,
    build: (snapshot) => buildPayload(snapshot.eventType),
    send: tiktokSend,
  };

  const job: DispatchJob = { snapshotId: 'snap-1', outboxId: 'outbox-1', attemptCount: 0 };

  beforeEach(() => {
    jest.clearAllMocks();
    (prisma as any).__sqlClear?.();
    snapshotFindUnique.mockResolvedValue(snapshot);
    outboxFindUnique.mockResolvedValue(outbox);
    contextGetByCtxId.mockResolvedValue(contextRow);
    dispatchFindUnique.mockResolvedValue(null);
    dispatchCreate.mockImplementation(({ data }: any) =>
      Promise.resolve({
        // Legacy ('default') rows keep the historical `d-<provider>` id so the
        // pre-Step-3 assertions still hold; a real destination gets its own id so
        // per-destination assertions can address rows individually.
        id:
          data.destinationId && data.destinationId !== 'default'
            ? `d-${data.provider}-${data.destinationId}`
            : `d-${data.provider}`,
        ...data,
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
    );
    dispatchUpdate.mockResolvedValue({});
    dispatchEventCreate.mockResolvedValue({});
    outboxUpdate.mockResolvedValue({});
    settingsGet.mockResolvedValue(null);
    getTestEventCode.mockResolvedValue(null);
    getMetaDestinations.mockResolvedValue([]);
    // Wave-1 safety guards default OFF in the harness so existing tests (whose
    // snapshots carry old eventTimes) keep dispatching; guard tests override.
    isEnabledOrDefault.mockResolvedValue(false);
    configGet.mockReturnValue(undefined);
    dlqMirror.mockResolvedValue(undefined);
    replayArchive.mockResolvedValue(undefined);
    mockBuildAdapterRegistry.mockReturnValue([fakeMeta, fakeTiktok]);
    metaSend.mockResolvedValue(okResult());
    tiktokSend.mockResolvedValue(okResult());
    // Wave-2.1 identity default = flag-off passthrough (journey uuid unchanged).
    identity.resolveForOrder.mockImplementation(
      async (_customerId: string | undefined, ctxExternalId: string | undefined) =>
        ctxExternalId ?? undefined,
    );
    // fb_login_id default = unresolvable (no FB account).
    identity.resolveFbLoginIdForCustomer.mockResolvedValue(undefined);
  });

  it('dispatches every eligible provider independently and SENTs the outbox when all succeed', async () => {
    await service.process(job, 'job-1');

    expect(metaSend).toHaveBeenCalledTimes(1);
    expect(tiktokSend).toHaveBeenCalledTimes(1);

    // find-or-create under @@unique([snapshotId, provider]) — one row per provider.
    const creates = dispatchCreate.mock.calls.map((c) => c[0].data);
    expect(creates).toHaveLength(2);
    expect(creates.map((d) => d.provider).sort()).toEqual(['meta', 'tiktok']);
    expect(creates.find((d) => d.provider === 'meta')).toMatchObject({
      snapshotId: 'snap-1',
      eventId: 'purchase_ord-1',
      orderId: 'ord-1',
      ctxId: 'ctx-1',
      providerEventId: 'purchase_ord-1',
      status: 'PENDING',
      adapterVersion: 1,
      providerApiVersion: 'v22.0',
      payloadVersion: 1,
      normalizerVersion: 2,
    });

    // Each provider advanced its own row to SENT with attemptCount++ and versions.
    expect(dispatchUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: expect.any(String) },
        data: expect.objectContaining({ status: 'SENT', attemptCount: 1, httpStatus: 200 }),
      }),
    );
    expect(dispatchUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: expect.any(String) },
        data: expect.objectContaining({ status: 'SENT', attemptCount: 1, httpStatus: 200 }),
      }),
    );

    // Outbox reached SENT with dispatchedAt.
    expect(outboxUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'outbox-1' },
        data: expect.objectContaining({ status: 'SENT', dispatchedAt: expect.any(Date) }),
      }),
    );

    // TrackingDispatchEvent rows appended for dispatch + outbox transitions.
    expect(dispatchEventCreate).toHaveBeenCalled();
    const toStatuses = dispatchEventCreate.mock.calls.map((c) => c[0].data.toStatus);
    expect(toStatuses).toContain('SENT');
  });

  it('keeps the outbox PENDING (retryable) and clears the lock when a provider fails transiently', async () => {
    tiktokSend.mockResolvedValue({
      ok: false,
      retryable: true,
      httpStatus: 500,
      rawResponse: 'upstream down',
    });

    await service.process(job, 'job-1');

    // SENT provider untouched; failing provider -> RETRY with attemptCount++.
    expect(metaSend).toHaveBeenCalledTimes(1);
    expect(dispatchUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: expect.any(String) },
        data: expect.objectContaining({
          status: 'RETRY',
          attemptCount: 1,
          httpStatus: 500,
          errorMsg: 'upstream down',
        }),
      }),
    );

    // Outbox CLAIMED -> PENDING with backoff, lock cleared.
    expect(outboxUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'outbox-1' },
        data: expect.objectContaining({
          status: 'PENDING',
          attemptCount: 1,
          lockedAt: null,
          lockedBy: null,
          nextAttemptAt: expect.any(Date),
        }),
      }),
    );

    // Outbox transition event appended.
    expect(dispatchEventCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          provider: null,
          fromStatus: 'CLAIMED',
          toStatus: 'PENDING',
          attempt: 1,
        }),
      }),
    );
  });

  it('never re-runs terminal SENT dispatch rows (work-set) but re-runs RETRY rows', async () => {
    dispatchFindUnique
      .mockResolvedValueOnce({ id: 'd-meta', provider: 'meta', status: 'SENT', attemptCount: 1 })
      .mockResolvedValueOnce({ id: 'd-tiktok', provider: 'tiktok', status: 'RETRY', attemptCount: 2 });

    await service.process(job, 'job-2');

    expect(metaSend).not.toHaveBeenCalled(); // SENT -> never re-send
    expect(tiktokSend).toHaveBeenCalledTimes(1); // RETRY -> re-run
    expect(dispatchCreate).not.toHaveBeenCalled(); // upsert found the existing rows

    expect(dispatchUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: expect.any(String) },
        data: expect.objectContaining({ status: 'SENT', attemptCount: 3 }),
      }),
    );

    // All dispatch rows terminal -> outbox SENT.
    expect(outboxUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'SENT' }),
      }),
    );
  });

  it('records SKIPPED for an unsupported provider and SENTs the outbox as a NOOP when zero are eligible', async () => {
    const fakeGa4: TrackingProviderAdapter = {
      provider: 'ga4',
      version: 1,
      providerApiVersion: 'mp/collect',
      supports: (eventType) => eventType !== 'Purchase', // instant mode suppresses Purchase
      build: jest.fn(),
      send: jest.fn(),
    };
    mockBuildAdapterRegistry.mockReturnValue([fakeGa4]);
    outboxFindUnique.mockResolvedValue({
      ...outbox,
      configSnapshot: { enabledProviders: ['ga4'], successPolicy: 'ALL_SENT' },
    });

    await service.process(job, 'job-1');

    expect(fakeGa4.send).not.toHaveBeenCalled();
    expect(dispatchCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ provider: 'ga4', status: 'SKIPPED', adapterVersion: null }),
      }),
    );
    expect(outboxUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'outbox-1' },
        data: expect.objectContaining({ status: 'SENT', dispatchedAt: expect.any(Date) }),
      }),
    );
  });

  it('dispatches PageView CAPI to Meta only; TikTok records an observable SKIPPED', async () => {
    const { MetaAdapter } = jest.requireActual('../adapters/meta.adapter') as typeof import('../adapters/meta.adapter');
    const { TikTokAdapter } = jest.requireActual('../adapters/tiktok.adapter') as typeof import('../adapters/tiktok.adapter');
    mockBuildAdapterRegistry.mockReturnValue([new MetaAdapter(), new TikTokAdapter()]);
    // Real adapters hit the network — stub fetch as a Meta success.
    const realFetch = global.fetch;
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => '{"success":true}',
      json: async () => ({ success: true }),
    }) as any;
    try {
      snapshotFindUnique.mockResolvedValue({
        ...snapshot,
        eventId: 'page_view_abc123',
        eventType: 'PageView',
        orderId: null,
        payload: {},
      });
      // Meta needs pixel + token from live settings on PageView too.
      settingsGet.mockImplementation((key: string) =>
        Promise.resolve(key === 'tracking_meta_pixel_id' ? 'PIXEL-1' : null),
      );
      getMetaDestinations.mockResolvedValue([
        {
          id: 'default',
          label: 'Default',
          pixelId: 'PIXEL-1',
          accessToken: 'TOKEN-1',
          enabled: true,
          browserPixelEnabled: true,
          testEventCode: '',
          testMode: false,
          removedAt: null,
        },
      ]);
      await service.process(job, 'job-1');

      // Meta dispatched the SAME event_id the browser Pixel fired (dedup pair).
      const [url, init] = (global.fetch as jest.Mock).mock.calls[0];
      expect(url).toContain('PIXEL-1/events');
      expect(JSON.parse(init.body).data[0].event_id).toBe('page_view_abc123');
      // TikTok has no PageView web event → observable SKIPPED, never a send.
      expect(dispatchCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ provider: 'tiktok', status: 'SKIPPED' }),
        }),
      );
      // Meta SENT + TikTok SKIPPED are both terminal → outbox SENT.
      expect(outboxUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'SENT' }),
        }),
      );
    } finally {
      global.fetch = realFetch;
    }
  });

  it('marks the outbox DEAD (with lastError) when a required provider permanently fails under ALL_SENT', async () => {
    tiktokSend.mockResolvedValue({
      ok: false,
      retryable: false,
      httpStatus: 400,
      rawResponse: 'invalid token',
    });

    await service.process(job, 'job-1');

    expect(dispatchUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: expect.any(String) },
        data: expect.objectContaining({ status: 'FAILED', errorMsg: 'invalid token' }),
      }),
    );
    expect(outboxUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'outbox-1' },
        data: expect.objectContaining({
          status: 'DEAD',
          lastError: expect.stringContaining('invalid token'),
        }),
      }),
    );
  });

  it('marks the outbox DEAD once retry attempts exceed the max', async () => {
    tiktokSend.mockResolvedValue({
      ok: false,
      retryable: true,
      httpStatus: 500,
      rawResponse: 'still down',
    });
    outboxFindUnique.mockResolvedValue({ ...outbox, attemptCount: 5 });

    await service.process(job, 'job-1');

    expect(outboxUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'outbox-1' },
        data: expect.objectContaining({ status: 'DEAD' }),
      }),
    );
  });

  it('marks a provider SKIPPED when build() refuses the payload', async () => {
    fakeMeta.build = () => null;

    await service.process(job, 'job-1');

    expect(metaSend).not.toHaveBeenCalled();
    expect(dispatchUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: expect.any(String) },
        data: expect.objectContaining({ status: 'SKIPPED' }),
      }),
    );
    // tiktok succeeded + meta SKIPPED -> all terminal -> SENT.
    expect(outboxUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'SENT' }),
      }),
    );
  });

  it('turns a build() skipReason into a terminal SKIPPED row — never POSTs a guaranteed-reject payload (P1 fix)', async () => {
    fakeMeta.build = () => ({
      ...buildPayload('Purchase'),
      skipReason: 'no identity for Meta user_data (rejected with 2804050)',
    });

    await service.process(job, 'job-1');

    expect(metaSend).not.toHaveBeenCalled(); // doomed POST never happens
    expect(dispatchUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: expect.any(String) },
        data: expect.objectContaining({
          status: 'SKIPPED',
          errorMsg: expect.stringContaining('2804050'),
        }),
      }),
    );
    // tiktok SENT + meta SKIPPED -> all terminal -> outbox SENT (not DEAD).
    expect(outboxUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'SENT' }),
      }),
    );
  });

  it('maps the context view (externalId/ip/fbp/fbc/gaClientId/gclid/ttclid) for adapter build()', async () => {
    let capturedCtx: any;
    fakeMeta.build = (snapshot, ctx) => {
      capturedCtx = ctx;
      return buildPayload(snapshot.eventType);
    };

    await service.process(job, 'job-1');

    expect(capturedCtx).toMatchObject({
      externalId: 'ext-1',
      ip: '1.2.3.4',
      userAgent: 'Mozilla/5.0',
      url: 'https://ecomate.example/checkout',
      referrer: 'https://ecomate.example/product/sku-1',
      fbp: 'fbp.1',
      fbc: 'fbc.2',
      gaClientId: 'ga-1',
      gclid: 'gcl-1',
      ttclid: 'ttc-1',
    });
  });

  it('never creates duplicate dispatch rows when the same snapshot is re-processed', async () => {
    await service.process(job, 'job-1');
    expect(dispatchCreate).toHaveBeenCalledTimes(2);
    expect(metaSend).toHaveBeenCalledTimes(1);
    expect(tiktokSend).toHaveBeenCalledTimes(1);

    // Re-claimed run: rows now SENT -> work-set skips them, no creates, no sends.
    dispatchFindUnique.mockResolvedValue({
      id: 'd-meta',
      provider: 'meta',
      status: 'SENT',
      attemptCount: 1,
    });
    await service.process(job, 'job-2');

    expect(dispatchCreate).toHaveBeenCalledTimes(2); // unchanged — upsert, not create
    expect(metaSend).toHaveBeenCalledTimes(1);
    expect(tiktokSend).toHaveBeenCalledTimes(1);
  });

  it('returns early without touching dispatch rows when the outbox is already terminal', async () => {
    outboxFindUnique.mockResolvedValue({ ...outbox, status: 'SENT' });

    await service.process(job, 'job-1');

    expect(metaSend).not.toHaveBeenCalled();
    expect(dispatchFindUnique).not.toHaveBeenCalled();
    expect(dispatchCreate).not.toHaveBeenCalled();
    expect(outboxUpdate).not.toHaveBeenCalled();
  });

  it('propagates the business eventTime (BigInt column) into the adapter payload as a number', async () => {
    let captured: any;
    fakeMeta.build = (snapshot) => {
      captured = snapshot;
      return buildPayload(snapshot.eventType);
    };

    await service.process(job, 'job-1');

    expect(captured.eventTime).toBe(Number(snapshot.eventTime)); // Number(BigInt(1722585600))
    expect(typeof captured.eventTime).toBe('number');
  });

  it('strips null eventTime from the payload passed to the adapter (corrupted row guard)', async () => {
    snapshotFindUnique.mockResolvedValueOnce({
      ...snapshot,
      eventTime: null,
    });
    let receivedSnapshot: any;
    fakeMeta.build = (snap) => {
      receivedSnapshot = snap;
      return buildPayload(snap.eventType);
    };

    await service.process(job, 'job-1');

    // null eventTime → dispatcher strips it from the payload → adapter receives no eventTime
    expect(receivedSnapshot.eventTime).toBeUndefined();
  });

  it('strips zero eventTime from the payload passed to the adapter (invalid timestamp)', async () => {
    snapshotFindUnique.mockResolvedValueOnce({
      ...snapshot,
      eventTime: BigInt(0),
    });
    let receivedSnapshot: any;
    fakeMeta.build = (snap) => {
      receivedSnapshot = snap;
      return buildPayload(snap.eventType);
    };

    await service.process(job, 'job-1');

    // BigInt(0) → Number(BigInt(0)) = 0 → 0 > 0 is false → eventTime stripped
    expect(receivedSnapshot.eventTime).toBeUndefined();
  });

  it('releases a stuck CLAIMED outbox (PENDING, lock cleared) when process() throws', async () => {
    snapshotFindUnique.mockRejectedValueOnce(new Error('boom'));

    await expect(service.process(job, 'job-1')).rejects.toThrow('boom');

    // Best-effort release fired: row re-claimable — PENDING, attempts++, lock cleared.
    expect(outboxUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'outbox-1' },
        data: expect.objectContaining({
          status: 'PENDING',
          attemptCount: 1,
          lockedAt: null,
          lockedBy: null,
          nextAttemptAt: expect.any(Date),
        }),
      }),
    );
  });

  it('mirrors the DEAD outbox to the DLQ (deterministic job identity) on a permanent provider failure', async () => {
    tiktokSend.mockResolvedValue({
      ok: false,
      retryable: false,
      httpStatus: 400,
      rawResponse: 'invalid token',
    });

    await service.process(job, 'job-1');

    expect(dlqMirror).toHaveBeenCalledWith(
      'outbox-1',
      'snap-1',
      null,
      expect.stringContaining('invalid token'),
      outbox.attemptCount,
    );
  });

  it('mirrors the DEAD outbox to the DLQ once retry attempts exceed the max', async () => {
    tiktokSend.mockResolvedValue({
      ok: false,
      retryable: true,
      httpStatus: 500,
      rawResponse: 'still down',
    });
    outboxFindUnique.mockResolvedValue({ ...outbox, attemptCount: 5 });

    await service.process(job, 'job-1');

    expect(dlqMirror).toHaveBeenCalledWith(
      'outbox-1',
      'snap-1',
      null,
      expect.stringContaining('max attempts'),
      5,
    );
  });

  it('never mirrors a terminal SENT outbox', async () => {
    await service.process(job, 'job-1');

    expect(outboxUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'SENT' }),
      }),
    );
    expect(dlqMirror).not.toHaveBeenCalled();
  });

  it('a DLQ mirror failure does not affect the dispatch result (best-effort)', async () => {
    tiktokSend.mockResolvedValue({
      ok: false,
      retryable: false,
      httpStatus: 400,
      rawResponse: 'invalid token',
    });
    dlqMirror.mockRejectedValue(new Error('redis down'));

    await expect(service.process(job, 'job-1')).resolves.toBeUndefined();

    expect(outboxUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'outbox-1' },
        data: expect.objectContaining({ status: 'DEAD' }),
      }),
    );
  });

  it('archives the DEAD outbox (snapshot + payload + configSnapshot + pinned versions) for replay', async () => {
    tiktokSend.mockResolvedValue({
      ok: false,
      retryable: false,
      httpStatus: 400,
      rawResponse: 'invalid token',
    });

    await service.process(job, 'job-1');

    expect(replayArchive).toHaveBeenCalledTimes(1);
    const arg = replayArchive.mock.calls[0][0];
    expect(arg).toMatchObject({
      snapshotId: 'snap-1',
      eventId: 'purchase_ord-1',
      eventType: 'Purchase',
      eventTime: BigInt(1722585600),
      configSnapshot: outbox.configSnapshot,
    });
    // The archived payload is the enriched canonical payload (eventType/eventId/eventTime present).
    expect(arg.payload).toMatchObject({
      eventType: 'Purchase',
      eventId: 'purchase_ord-1',
      eventTime: Number(snapshot.eventTime),
      value: 100,
    });
    // Versions pinned from the dispatched adapters.
    expect(arg.versions).toMatchObject({
      schemaVersion: 1,
      payloadVersion: 1,
      normalizerVersion: 2,
      adapterVersion: 1,
      providerApiVersion: 'v22.0',
      providers: {
        meta: { adapterVersion: 1, providerApiVersion: 'v22.0' },
        tiktok: { adapterVersion: 1, providerApiVersion: 'v1.3' },
      },
    });
  });

  it('a replay archive write failure does not affect the dispatch result (best-effort)', async () => {
    tiktokSend.mockResolvedValue({
      ok: false,
      retryable: false,
      httpStatus: 400,
      rawResponse: 'invalid token',
    });
    replayArchive.mockRejectedValue(new Error('archive write failed'));

    await expect(service.process(job, 'job-1')).resolves.toBeUndefined();

    expect(outboxUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'outbox-1' },
        data: expect.objectContaining({ status: 'DEAD' }),
      }),
    );
  });

  it('rejects when the snapshot is gone and there is no replay archive', async () => {
    snapshotFindUnique.mockResolvedValue(null);
    archiveFindUnique.mockResolvedValue(null);
    outboxFindUnique.mockResolvedValue(outbox);
    await expect(service.process(job)).rejects.toThrow(
      /snapshot snap-1 not found/,
    );
  });

  it('dispatches the archived payload when the snapshot was purged (replay fallback)', async () => {
    mockBuildAdapterRegistry.mockReturnValue([fakeMeta]);
    snapshotFindUnique.mockResolvedValue(null);
    archiveFindUnique.mockResolvedValue({
      id: 'arch-1',
      snapshotId: 'snap-1',
      eventId: 'purchase_ord-1',
      eventType: 'Purchase',
      eventTime: BigInt(1722585600),
      archivedPayload: { value: 100, currency: 'BDT', orderId: 'ord-1' },
      configSnapshot: {},
      versions: {},
    });
    outboxFindUnique.mockResolvedValue(outbox);
    contextGetByCtxId.mockResolvedValue(null);
    dispatchFindUnique.mockResolvedValue(null);
    metaSend.mockResolvedValue({ ok: true });

    await expect(service.process(job)).resolves.toBeUndefined();

    // The archived payload drove a dispatch (the purge fallback works end-to-end).
    expect(metaSend).toHaveBeenCalled();
    expect(outboxUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'outbox-1' },
        data: expect.objectContaining({ status: 'SENT' }),
      }),
    );
  });

  describe('Wave-1 — 7-day event-age guard + EMQ quality flags', () => {
    it('DEADs a website event older than 7 days when the guard is on (never sends)', async () => {
      isEnabledOrDefault.mockResolvedValue(true);
      snapshotFindUnique.mockResolvedValue({
        ...snapshot,
        eventTime: BigInt(Math.floor(Date.now() / 1000) - 8 * 86_400),
      });

      await service.process(job, 'job-1');

      expect(metaSend).not.toHaveBeenCalled();
      expect(tiktokSend).not.toHaveBeenCalled();
      expect(outboxUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'outbox-1' },
          data: expect.objectContaining({
            status: 'DEAD',
            lastError: expect.stringContaining('event-time guard'),
          }),
        }),
      );
    });

    it('passes a physical_store event within 62 days when the guard is on', async () => {
      isEnabledOrDefault.mockResolvedValue(true);
      snapshotFindUnique.mockResolvedValue({
        ...snapshot,
        actionSource: 'physical_store',
        eventTime: BigInt(Math.floor(Date.now() / 1000) - 30 * 86_400),
      });
      metaSend.mockResolvedValue(okResult());

      await service.process(job, 'job-1');

      expect(metaSend).toHaveBeenCalledTimes(1);
    });

    it('dispatches an old event when the guard is disabled (backward compatible)', async () => {
      isEnabledOrDefault.mockResolvedValue(false);
      snapshotFindUnique.mockResolvedValue({
        ...snapshot,
        eventTime: BigInt(Math.floor(Date.now() / 1000) - 30 * 86_400),
      });

      await service.process(job, 'job-1');

      expect(metaSend).toHaveBeenCalledTimes(1);
    });

    it('appends a match-key quality dispatch event when an adapter flags NO_EM_PH', async () => {
      const flaggingMeta: TrackingProviderAdapter = {
        ...fakeMeta,
        build: (snap) => ({
          ...buildPayload(snap.eventType),
          qualityFlags: ['NO_EM_PH'],
        }),
      };
      mockBuildAdapterRegistry.mockReturnValue([flaggingMeta]);
      metaSend.mockResolvedValue(okResult());

      await service.process(job, 'job-1');

      expect(dispatchEventCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            provider: 'meta',
            message: 'match-key quality: NO_EM_PH',
          }),
        }),
      );
    });
  });

  describe('Step 3 — multi-destination Meta fan-out', () => {
    const destFixture = (id: string, pixelId: string, accessToken: string) => ({
      id,
      label: id,
      pixelId,
      accessToken,
      enabled: true,
      browserPixelEnabled: true,
      testEventCode: '',
      testMode: false,
      createdAt: '',
      updatedAt: '',
      removedAt: null,
    });

    const liveDestinations = [
      destFixture('primary', '111', 'tok-A'),
      destFixture('secondary', '222', 'tok-B'),
    ];

    const multiOutbox = {
      ...outbox,
      configSnapshot: {
        enabledProviders: ['meta'],
        successPolicy: 'ALL_SENT',
        purchaseModes: { meta: 'instant' },
        destinations: [
          { provider: 'meta', destinationId: 'primary', pixelId: '111', purchaseMode: 'instant' },
          { provider: 'meta', destinationId: 'secondary', pixelId: '222', purchaseMode: 'instant' },
        ],
      },
    };

    const setupMulti = () => {
      mockBuildAdapterRegistry.mockReturnValue([fakeMeta]);
      outboxFindUnique.mockResolvedValue(multiOutbox);
      getMetaDestinations.mockResolvedValue(liveDestinations);
      metaSend.mockResolvedValue(okResult());
    };

    it('creates ONE snapshot with N destination dispatch rows (not N snapshots)', async () => {
      setupMulti();

      await service.process(job, 'job-1');

      const creates = dispatchCreate.mock.calls.map((c) => c[0].data);
      expect(creates).toHaveLength(2);
      expect(creates.map((d) => d.destinationId).sort()).toEqual([
        'primary',
        'secondary',
      ]);
      // Every row belongs to the SAME canonical snapshot.
      expect(new Set(creates.map((d) => d.snapshotId))).toEqual(new Set(['snap-1']));
      expect(metaSend).toHaveBeenCalledTimes(2);
    });

    it('sends the SAME canonical Purchase event id to every destination', async () => {
      setupMulti();

      await service.process(job, 'job-1');

      const eventIds = metaSend.mock.calls.map((c) => c[0].eventId);
      expect(eventIds).toEqual(['purchase_ord-1', 'purchase_ord-1']);
    });

    it('pins each destination pixel id on its dispatch row', async () => {
      setupMulti();

      await service.process(job, 'job-1');

      const creates = dispatchCreate.mock.calls.map((c) => c[0].data);
      expect(
        creates.find((d) => d.destinationId === 'primary')?.pixelId,
      ).toBe('111');
      expect(
        creates.find((d) => d.destinationId === 'secondary')?.pixelId,
      ).toBe('222');
    });

    it('reads the CURRENT access token per destination (rotation works, token never pinned)', async () => {
      setupMulti();

      await service.process(job, 'job-1');

      const cfgs = metaSend.mock.calls.map((c) => c[1]);
      expect(cfgs.map((c: any) => c.accessToken).sort()).toEqual(['tok-A', 'tok-B']);
      expect(cfgs.map((c: any) => c.pixelId).sort()).toEqual(['111', '222']);
      // The token must NOT be persisted on the dispatch row.
      const creates = dispatchCreate.mock.calls.map((c) => c[0].data);
      for (const row of creates) {
        expect(JSON.stringify(row)).not.toContain('tok-A');
        expect(JSON.stringify(row)).not.toContain('tok-B');
      }
    });

    it('one destination failing does not block the other (independent statuses)', async () => {
      setupMulti();
      metaSend
        .mockResolvedValueOnce(okResult())
        .mockResolvedValueOnce({
          ok: false,
          retryable: true,
          httpStatus: 500,
          rawResponse: 'destination B down',
        });

      await service.process(job, 'job-1');

      expect(dispatchUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: expect.any(String) },
          data: expect.objectContaining({ status: 'SENT' }),
        }),
      );
      expect(dispatchUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: expect.any(String) },
          data: expect.objectContaining({ status: 'RETRY' }),
        }),
      );
      // The outbox stays retryable rather than DEADing on one destination's failure.
      expect(outboxUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'outbox-1' },
          data: expect.objectContaining({ status: 'PENDING' }),
        }),
      );
    });

    it('a retry re-processes only the non-terminal destination, never the SENT sibling', async () => {
      setupMulti();
      // Simulate a second attempt: primary already SENT, secondary still RETRY.
      dispatchFindUnique.mockImplementation(({ where }: any) => {
        const key = where;
        if (key?.destinationId === 'primary') {
          return Promise.resolve({
            id: 'd-meta-primary',
            status: 'SENT',
            attemptCount: 1,
          });
        }
        if (key?.destinationId === 'secondary') {
          return Promise.resolve({
            id: 'd-meta-secondary',
            status: 'RETRY',
            attemptCount: 1,
          });
        }
        return Promise.resolve(null);
      });
      metaSend.mockResolvedValue(okResult());

      await service.process(job, 'job-1');

      // Exactly one POST — the already-SENT destination short-circuits on the
      // work-set rule and is NOT re-sent because its sibling needed a retry.
      expect(metaSend).toHaveBeenCalledTimes(1);
      expect(metaSend.mock.calls[0][0].eventId).toBe('purchase_ord-1');
    });

    it('a removed destination becomes an observable SKIPPED(destination_removed), not a silent drop', async () => {
      mockBuildAdapterRegistry.mockReturnValue([fakeMeta]);
      outboxFindUnique.mockResolvedValue(multiOutbox);
      // 'secondary' has been soft-removed since capture.
      getMetaDestinations.mockResolvedValue([
        liveDestinations[0],
        { ...liveDestinations[1], removedAt: '2026-09-16T00:00:00.000Z', enabled: false },
      ]);
      metaSend.mockResolvedValue(okResult());

      await service.process(job, 'job-1');

      const creates = dispatchCreate.mock.calls.map((c) => c[0].data);
      const removedRow = creates.find((d) => d.destinationId === 'secondary');
      expect(removedRow).toMatchObject({ status: 'SKIPPED' });
      expect(dispatchEventCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            toStatus: 'SKIPPED',
            message: 'destination_removed',
          }),
        }),
      );
      // The surviving destination still delivered.
      expect(metaSend).toHaveBeenCalledTimes(1);
    });

    it('still delivers to a destination merely DISABLED after capture', async () => {
      mockBuildAdapterRegistry.mockReturnValue([fakeMeta]);
      outboxFindUnique.mockResolvedValue(multiOutbox);
      getMetaDestinations.mockResolvedValue([
        liveDestinations[0],
        { ...liveDestinations[1], enabled: false, removedAt: null },
      ]);
      metaSend.mockResolvedValue(okResult());

      await service.process(job, 'job-1');

      expect(metaSend).toHaveBeenCalledTimes(2);
    });

    it('never delivers a capture-time event to a destination added later', async () => {
      mockBuildAdapterRegistry.mockReturnValue([fakeMeta]);
      // The snapshot was captured with only 'primary' eligible.
      outboxFindUnique.mockResolvedValue({
        ...outbox,
        configSnapshot: {
          enabledProviders: ['meta'],
          destinations: [
            { provider: 'meta', destinationId: 'primary', pixelId: '111', purchaseMode: 'instant' },
          ],
        },
      });
      // A third destination now exists live.
      getMetaDestinations.mockResolvedValue([
        ...liveDestinations,
        destFixture('added-later', '333', 'tok-C'),
      ]);
      metaSend.mockResolvedValue(okResult());

      await service.process(job, 'job-1');

      const creates = dispatchCreate.mock.calls.map((c) => c[0].data);
      expect(creates.map((d) => d.destinationId)).toEqual(['primary']);
      expect(metaSend).toHaveBeenCalledTimes(1);
      expect(
        creates.some((d) => d.destinationId === 'added-later'),
      ).toBe(false);
    });

    it('recovers from a concurrent create via the P2002 loser re-read (never throws)', async () => {
      setupMulti();
      let created = 0;
      dispatchFindUnique.mockImplementation(() =>
        Promise.resolve(
          created > 0
            ? { id: 'd-winner', status: 'PENDING', attemptCount: 0 }
            : null,
        ),
      );
      dispatchCreate.mockImplementation(() => {
        created += 1;
        const err: any = new Error('Unique constraint failed');
        err.code = 'P2002';
        return Promise.reject(err);
      });
      metaSend.mockResolvedValue(okResult());

      await expect(service.process(job, 'job-1')).resolves.toBeUndefined();

      // The losing writer re-read the winner instead of surfacing the conflict.
      expect(dispatchFindUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            snapshotId: 'snap-1',
            provider: 'meta',
          }),
        }),
      );
    });

    it('keeps provider-level Purchase mode: a validated-mode destination ref is deferred', async () => {
      mockBuildAdapterRegistry.mockReturnValue([fakeMeta]);
      outboxFindUnique.mockResolvedValue({
        ...outbox,
        configSnapshot: {
          enabledProviders: ['meta'],
          purchaseModes: { meta: 'validated' },
          destinations: [
            { provider: 'meta', destinationId: 'primary', pixelId: '111', purchaseMode: 'validated' },
          ],
        },
      });
      getMetaDestinations.mockResolvedValue([liveDestinations[0]]);
      snapshotFindUnique.mockResolvedValue({
        ...snapshot,
        payload: { ...snapshot.payload, triggerMode: 'instant' },
      });

      await service.process(job, 'job-1');

      expect(metaSend).not.toHaveBeenCalled();
      expect(dispatchCreate.mock.calls.map((c) => c[0].data)[0]).toMatchObject({
        status: 'SKIPPED',
      });
    });
  });

  describe('Wave-2.1 — identity-binding at dispatch', () => {
    it('resolves the customer external_id per order and overrides the journey uuid', async () => {
      identity.resolveForOrder.mockResolvedValue('cust-ext');
      let seenCtxExternalId: unknown;
      const identityMeta: TrackingProviderAdapter = {
        ...fakeMeta,
        build: (snap, ctx) => {
          seenCtxExternalId = ctx?.externalId;
          return buildPayload(snap.eventType);
        },
      };
      mockBuildAdapterRegistry.mockReturnValue([identityMeta]);
      snapshotFindUnique.mockResolvedValue({
        ...snapshot,
        payload: { value: 100, currency: 'BDT', orderId: 'ord-1', customerId: 'cust-1' },
      });

      await service.process(job, 'job-1');

      expect(identity.resolveForOrder).toHaveBeenCalledWith('cust-1', 'ext-1');
      expect(seenCtxExternalId).toBe('cust-ext');
    });

    it('keeps the journey uuid when the resolver returns none (guest / flag off)', async () => {
      identity.resolveForOrder.mockResolvedValue(undefined);
      let seenCtxExternalId: unknown;
      const identityMeta: TrackingProviderAdapter = {
        ...fakeMeta,
        build: (snap, ctx) => {
          seenCtxExternalId = ctx?.externalId;
          return buildPayload(snap.eventType);
        },
      };
      mockBuildAdapterRegistry.mockReturnValue([identityMeta]);
      snapshotFindUnique.mockResolvedValue({
        ...snapshot,
        payload: { value: 100, currency: 'BDT', orderId: 'ord-1' },
      });

      await service.process(job, 'job-1');

      expect(seenCtxExternalId).toBe('ext-1');
    });
  });

  describe('Wave-3 — fb_login_id binding at dispatch', () => {
    it('resolves the Facebook account id per order and injects it into the payload', async () => {
      identity.resolveFbLoginIdForCustomer.mockResolvedValue('fb-user-987654');
      let seenFbLoginId: unknown;
      const fbMeta: TrackingProviderAdapter = {
        ...fakeMeta,
        build: (snap) => {
          seenFbLoginId = (snap.customer as { fbLoginId?: string } | undefined)?.fbLoginId;
          return buildPayload(snap.eventType);
        },
      };
      mockBuildAdapterRegistry.mockReturnValue([fbMeta]);
      snapshotFindUnique.mockResolvedValue({
        ...snapshot,
        payload: { value: 100, currency: 'BDT', orderId: 'ord-1', customerId: 'cust-1' },
      });

      await service.process(job, 'job-1');

      expect(identity.resolveFbLoginIdForCustomer).toHaveBeenCalledWith('cust-1');
      expect(seenFbLoginId).toBe('fb-user-987654');
    });

    it('keeps the captured payload untouched when the resolver returns none (guest / no FB account)', async () => {
      identity.resolveFbLoginIdForCustomer.mockResolvedValue(undefined);
      let seenFbLoginId: unknown;
      const fbMeta: TrackingProviderAdapter = {
        ...fakeMeta,
        build: (snap) => {
          seenFbLoginId = (snap.customer as { fbLoginId?: string } | undefined)?.fbLoginId;
          return buildPayload(snap.eventType);
        },
      };
      mockBuildAdapterRegistry.mockReturnValue([fbMeta]);
      snapshotFindUnique.mockResolvedValue({
        ...snapshot,
        payload: {
          value: 100,
          currency: 'BDT',
          orderId: 'ord-1',
          customerId: 'cust-1',
          customer: { email: 'buyer@example.com' },
        },
      });

      await service.process(job, 'job-1');

      expect(seenFbLoginId).toBeUndefined();
    });
  });

  describe('Purchase provider isolation — triggerMode gating', () => {
    it('dispatches instant-mode provider for an instant-trigger Purchase snapshot', async () => {
      snapshotFindUnique.mockResolvedValue({
        ...snapshot,
        payload: { value: 100, currency: 'BDT', eventType: 'Purchase', eventId: 'purchase_o-1', triggerMode: 'instant' },
      });
      outboxFindUnique.mockResolvedValue({
        ...outbox,
        configSnapshot: {
          enabledProviders: ['meta'],
          purchaseModes: { meta: 'instant', tiktok: 'instant' },
        },
      });

      await service.process({ snapshotId: 'snap-1', outboxId: 'outbox-1', attemptCount: 0 }, 'job-1');

      // meta send was called (provider dispatched)
      expect(metaSend).toHaveBeenCalledTimes(1);
      // No SKIPPED rows for meta
      const skippedForMeta = dispatchCreate.mock.calls.filter(
        (c: any) => c[0]?.data?.provider === 'meta' && c[0]?.data?.status === 'SKIPPED',
      );
      expect(skippedForMeta).toHaveLength(0);
    });

    it('defers validated-mode provider for an instant-trigger Purchase snapshot', async () => {
      snapshotFindUnique.mockResolvedValue({
        ...snapshot,
        payload: { value: 100, currency: 'BDT', eventType: 'Purchase', eventId: 'purchase_o-1', triggerMode: 'instant' },
      });
      outboxFindUnique.mockResolvedValue({
        ...outbox,
        configSnapshot: {
          enabledProviders: ['meta', 'tiktok'],
          purchaseModes: { meta: 'instant', tiktok: 'validated' },
        },
      });

      await service.process({ snapshotId: 'snap-1', outboxId: 'outbox-1', attemptCount: 0 }, 'job-1');

      // Meta builds; TikTok is SKIPPED (validated mode doesn't match instant trigger)
      const skippedCalls = dispatchCreate.mock.calls.filter(
        (c: any) => c[0]?.data?.status === 'SKIPPED',
      );
      expect(skippedCalls.some((c: any) => c[0]?.data?.provider === 'tiktok')).toBe(true);
      // tiktokSend should NOT have been called
      expect(tiktokSend).not.toHaveBeenCalled();
    });

    it('offline trigger passes all providers (POS/lead-recovery, no browser counterpart)', async () => {
      snapshotFindUnique.mockResolvedValue({
        ...snapshot,
        payload: { value: 100, currency: 'BDT', eventType: 'Purchase', eventId: 'purchase_o-1', triggerMode: 'offline' },
      });
      outboxFindUnique.mockResolvedValue({
        ...outbox,
        configSnapshot: {
          enabledProviders: ['meta', 'tiktok'],
          purchaseModes: { meta: 'validated', tiktok: 'validated' },
        },
      });

      await service.process({ snapshotId: 'snap-1', outboxId: 'outbox-1', attemptCount: 0 }, 'job-1');

      // Both send (offline bypasses mode gate)
      expect(metaSend).toHaveBeenCalled();
      expect(tiktokSend).toHaveBeenCalled();
    });

    it('legacy snapshot without triggerMode passes all providers', async () => {
      snapshotFindUnique.mockResolvedValue({
        ...snapshot,
        payload: { value: 100, currency: 'BDT', eventType: 'Purchase', eventId: 'purchase_o-1' }, // no triggerMode
      });
      outboxFindUnique.mockResolvedValue({
        ...outbox,
        configSnapshot: {
          enabledProviders: ['meta', 'tiktok'],
          purchaseModes: { meta: 'validated', tiktok: 'validated' },
        },
      });

      await service.process({ snapshotId: 'snap-1', outboxId: 'outbox-1', attemptCount: 0 }, 'job-1');

      // Both send (legacy snapshots bypass the gate)
      expect(metaSend).toHaveBeenCalled();
      expect(tiktokSend).toHaveBeenCalled();
    });

    it('non-Purchase events are unaffected by triggerMode', async () => {
      snapshotFindUnique.mockResolvedValue({
        ...snapshot,
        eventType: 'AddToCart',
        payload: { value: 100, currency: 'BDT', eventType: 'AddToCart', eventId: 'atc_1' },
      });
      outboxFindUnique.mockResolvedValue({
        ...outbox,
        configSnapshot: {
          enabledProviders: ['meta'],
          purchaseModes: { meta: 'validated' },
        },
      });

      await service.process({ snapshotId: 'snap-1', outboxId: 'outbox-1', attemptCount: 0 }, 'job-1');

      expect(metaSend).toHaveBeenCalled();
    });

    it('legacy snapshot with no triggerMode dispatches to validated-mode provider (would otherwise skip)', async () => {
      // This proves that a snapshot created BEFORE the triggerMode feature
      // (triggerMode = undefined) is NOT silently dropped when the provider
      // is currently configured as validated-mode. The legacy bypass is
      // intentional: old snapshots predate per-provider timing config.
      snapshotFindUnique.mockResolvedValue({
        ...snapshot,
        payload: { value: 100, currency: 'BDT', eventType: 'Purchase', eventId: 'purchase_o-1' },
        // No triggerMode — simulates a legacy snapshot
      });
      outboxFindUnique.mockResolvedValue({
        ...outbox,
        configSnapshot: {
          enabledProviders: ['meta'],
          purchaseModes: { meta: 'validated' },
        },
      });

      await service.process({ snapshotId: 'snap-1', outboxId: 'outbox-1', attemptCount: 0 }, 'job-1');

      // Meta is configured as 'validated' but legacy snapshot has no triggerMode
      // → legacy bypass sends to Meta anyway (not skipped)
      expect(metaSend).toHaveBeenCalled();
      const skippedForMeta = dispatchCreate.mock.calls.filter(
        (c: any) => c[0]?.data?.provider === 'meta' && c[0]?.data?.status === 'SKIPPED',
      );
      expect(skippedForMeta).toHaveLength(0);
    });
  });

  describe('Frozen order-time tracking identity (Purchase)', () => {
    const snapshotWithIdentity = {
      id: 'snap-1',
      eventId: 'purchase_o-1',
      eventType: 'Purchase',
      orderId: 'ORD-001',
      ctxId: 'ctx-old',
      eventTime: BigInt(1722585600),
      actionSource: 'website',
      payload: {
        value: 100,
        currency: 'BDT',
        eventType: 'Purchase',
        eventId: 'purchase_o-1',
        triggerMode: 'instant',
        trackingIdentity: {
          ip: '10.0.0.1',
          userAgent: 'OldAgent/1.0',
          url: 'https://old.example.com/checkout',
          referrer: 'https://old.example.com/home',
          externalId: 'ext-old-123',
          fbp: 'fb.1.old',
          fbc: 'fb.1.old.fbclid',
          gclid: 'gclid-old',
          ttclid: 'ttclid-old',
        },
      },
    };

    const outboxRow = {
      id: 'outbox-1',
      snapshotId: 'snap-1',
      status: 'PENDING',
      configSnapshot: {
        enabledProviders: ['meta'],
        purchaseModes: { meta: 'instant' },
      },
    };

    it('does NOT read live TrackingContext when frozen identity exists on Purchase', async () => {
      snapshotFindUnique.mockResolvedValue(snapshotWithIdentity);
      outboxFindUnique.mockResolvedValue(outboxRow);

      await service.process({ snapshotId: 'snap-1', outboxId: 'outbox-1', attemptCount: 0 }, 'job-1');

      // The dispatcher should NOT have queried the live context — frozen identity was used
      expect(contextGetByCtxId).not.toHaveBeenCalled();
      // The adapter still receives a send
      expect(metaSend).toHaveBeenCalled();
    });

    it('falls back to live context when no frozen identity exists (legacy snapshots)', async () => {
      const legacySnapshot = {
        ...snapshotWithIdentity,
        payload: { value: 100, currency: 'BDT', eventType: 'Purchase', eventId: 'purchase_o-1' }, // no trackingIdentity
      };
      snapshotFindUnique.mockResolvedValue(legacySnapshot);
      outboxFindUnique.mockResolvedValue(outboxRow);

      await service.process({ snapshotId: 'snap-1', outboxId: 'outbox-1', attemptCount: 0 }, 'job-1');

      // Legacy: dispatcher reads live context
      expect(contextGetByCtxId).toHaveBeenCalledWith('ctx-old');
      expect(metaSend).toHaveBeenCalled();
    });

    it('passes frozen identity values to adapter build (not live context)', async () => {
      let capturedContextView: any = null;
      const spyMeta: TrackingProviderAdapter = {
        provider: 'meta',
        version: 1,
        providerApiVersion: 'v22.0',
        supports: () => true,
        build: (_payload, ctx) => {
          capturedContextView = ctx;
          return buildPayload('Purchase');
        },
        send: metaSend,
      };
      mockBuildAdapterRegistry.mockReturnValue([spyMeta]);

      snapshotFindUnique.mockResolvedValue(snapshotWithIdentity);
      outboxFindUnique.mockResolvedValue(outboxRow);

      await service.process({ snapshotId: 'snap-1', outboxId: 'outbox-1', attemptCount: 0 }, 'job-1');

      // The adapter should receive frozen identity values, NOT live context
      expect(capturedContextView).toBeDefined();
      expect(capturedContextView.ip).toBe('10.0.0.1');
      expect(capturedContextView.userAgent).toBe('OldAgent/1.0');
      expect(capturedContextView.url).toBe('https://old.example.com/checkout');
      expect(capturedContextView.referrer).toBe('https://old.example.com/home');
      expect(capturedContextView.externalId).toBe('ext-old-123');
      expect(capturedContextView.fbp).toBe('fb.1.old');
      expect(capturedContextView.fbc).toBe('fb.1.old.fbclid');
    });

    it('uses the frozen transition-time identity for order-lifecycle events too', async () => {
      let capturedContextView: any = null;
      const spyMeta: TrackingProviderAdapter = {
        provider: 'meta',
        version: 1,
        providerApiVersion: 'v22.0',
        supports: () => true,
        build: (_payload, ctx) => {
          capturedContextView = ctx;
          return buildPayload('OrderConfirmed');
        },
        send: metaSend,
      };
      mockBuildAdapterRegistry.mockReturnValue([spyMeta]);

      snapshotFindUnique.mockResolvedValue({
        ...snapshotWithIdentity,
        eventId: 'order_confirmed_o-1',
        eventType: 'OrderConfirmed',
        payload: {
          ...snapshotWithIdentity.payload,
          eventType: 'OrderConfirmed',
          eventId: 'order_confirmed_o-1',
          lifecycleStage: 'confirmed',
        },
      });
      outboxFindUnique.mockResolvedValue(outboxRow);

      await service.process({ snapshotId: 'snap-1', outboxId: 'outbox-1', attemptCount: 0 }, 'job-1');

      // Same frozen rule as Purchase: no live-context read, frozen values in.
      expect(contextGetByCtxId).not.toHaveBeenCalled();
      expect(capturedContextView.fbp).toBe('fb.1.old');
      expect(capturedContextView.externalId).toBe('ext-old-123');
      expect(metaSend).toHaveBeenCalled();
    });
  });
});
