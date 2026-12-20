import { attachSqlFake, installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
/**
 * P7 order-status-push suite (§8.6, BR-17).
 *
 * Service-level with mocked Prisma/Runs/Queues/Stores; the provider side
 * uses the real FakeProvider (P2 fixture contract, extended in P7 with a
 * remote order-status map + readOrderStatus) so push → read-back → mapping
 * update is proven end-to-end without HTTP. WooCommerce live HTTP (PUT +
 * GET /orders/{id}) is proven in woo-live.spec.ts.
 *
 * Vectors: pure target resolution (incl. Shopify-style uppercase targets);
 * cancel→cancelled + Delivered→completed + Returned→cancelled
 * read-back-verified; idempotent second run (zero provider calls);
 * unsupported target / update-disabled explicit skips; non-mapped orders
 * never pushed; stale payload superseded; transient → retry scheduled;
 * permanent → DEAD + issue; verify-mismatch → exactly one repair push
 * then failure; ingest-time Hold push (explicit on-hold target,
 * ALREADY_HOLD + supersede skips, target survives retries); confirm-time
 * Hold push (Boss 2026-11-24 restated: Confirmed → on-hold in the general
 * derivation, Pending landing earns a hold too, ingest-then-confirm is
 * idempotent via lastPushedStatus).
 */
import { StoreOrderPushService, targetForEcoStatus, targetForExplicitTarget } from '../store-order-push.service';
import { FakeProvider } from '../../providers/__tests__/fake.provider';
import { ProviderErrorCategory } from '../../../marketing/ad-provider.adapter';

const FLAGS = {
  THIRD_PARTY_STORES_ENABLED: 'true',
  store_sync_enabled: 'true',
  store_order_sync_enabled: 'true',
  store_order_push_enabled: 'true',
};

function mockPrisma() {
  return {
    storeOrderMapping: { findUnique: jest.fn(), update: jest.fn() },
    order: { findUnique: jest.fn() },
    store: { findUnique: jest.fn() },
  } as any;
}

function mockRuns() {
  return {
    begin: jest.fn().mockResolvedValue({ id: 'run-1' }),
    recordItem: jest.fn().mockResolvedValue({}),
    recordAttempt: jest.fn().mockResolvedValue({}),
    upsertIssue: jest.fn().mockResolvedValue({}),
    finish: jest.fn().mockResolvedValue({}),
  } as any;
}

function mockQueues() {
  return {
    enqueue: jest.fn().mockResolvedValue(undefined),
    serializeStore: jest.fn((_id: string, work: () => Promise<unknown>) => work()),
  } as any;
}

function mockStores() {
  return {
    storeWithSecrets: jest.fn().mockResolvedValue({
      id: 's1', kind: 'CUSTOM', settings: {}, secrets: {},
    }),
  } as any;
}

function buildPush(prisma: any, provider: any, queues?: any) {
  const runs = mockRuns();
  const q = queues ?? mockQueues();
  const registry = { providerFor: jest.fn().mockReturnValue(provider) };
  const stores = mockStores();
  const svc = new StoreOrderPushService(registry as any, runs, q, stores, attachSqlFake(prisma) as never);
  return { svc, runs, queues: q, registry, stores };
}

const CONNECTED_STORE = { id: 's1', kind: 'CUSTOM', status: 'CONNECTED', settings: {} };
const MAPPING = (overrides: Record<string, unknown> = {}) => ({
  id: 'map-1', storeId: 's1', externalOrderId: 'ext-1', orderId: 'o1',
  lastExternalStatus: 'processing', lastPushedStatus: null,
  ...overrides,
});
const ORDER = (statusName: string) => ({ id: 'o1', trashedAt: null, status: { name: statusName } });

function seedPushable(prisma: any, statusName: string, mappingOverrides = {}) {
  prisma.storeOrderMapping.findUnique.mockResolvedValue(MAPPING(mappingOverrides));
  prisma.order.findUnique.mockResolvedValue(ORDER(statusName));
  prisma.store.findUnique.mockResolvedValue({ ...CONNECTED_STORE });
}

/** FakeProvider with Woo-style targets incl. on-hold. */
function holdCapableFake() {
  const fake = new FakeProvider();
  fake.declaredCapabilities.orderStatusUpdateTargets = ['cancelled', 'completed', 'on-hold'];
  return fake;
}

beforeEach(() => {
  Object.assign(process.env, FLAGS);
});

afterEach(() => {
  delete process.env.THIRD_PARTY_STORES_ENABLED;
  delete process.env.store_sync_enabled;
  delete process.env.store_order_sync_enabled;
  delete process.env.store_order_push_enabled;
  jest.restoreAllMocks();
});

describe('P7 target resolution (pure, capability-driven — never slug-branched)', () => {
  it('Cancelled → cancelled, Delivered → completed on Woo-style targets', () => {
    expect(targetForEcoStatus('Cancelled', ['cancelled', 'completed'])).toEqual({ target: 'cancelled' });
    expect(targetForEcoStatus('Delivered', ['cancelled', 'completed'])).toEqual({ target: 'completed' });
  });

  it('resolves case-insensitively (Shopify P9 CANCELLED/FULFILLED declaration)', () => {
    expect(targetForEcoStatus('Cancelled', ['CANCELLED', 'FULFILLED'])).toEqual({ target: 'cancelled' });
    expect(targetForEcoStatus('Delivered', ['CANCELLED', 'FULFILLED'])).toEqual({ target: 'completed' });
  });

  it('Returned → cancelled (Boss 2026-11-24: a return cancels the remote order)', () => {
    expect(targetForEcoStatus('Returned', ['cancelled', 'completed'])).toEqual({ target: 'cancelled' });
  });

  it('Confirmed → on-hold (Boss 2026-11-24 restated: a confirm holds the remote order)', () => {
    expect(targetForEcoStatus('Confirmed', ['cancelled', 'completed', 'on-hold'])).toEqual({ target: 'on-hold' });
    // Shopify declares no hold equivalent — the confirm push skips explicitly.
    expect(targetForEcoStatus('Confirmed', ['CANCELLED', 'FULFILLED'])).toEqual({ skipped: 'UNSUPPORTED_TARGET:on-hold' });
  });

  it('absent target → UNSUPPORTED_TARGET; non-pushable status → NOT_PUSHABLE_STATUS', () => {
    expect(targetForEcoStatus('Cancelled', ['completed'])).toEqual({ skipped: 'UNSUPPORTED_TARGET:cancelled' });
    expect(targetForEcoStatus('Hold', ['cancelled', 'completed'])).toEqual({ skipped: 'NOT_PUSHABLE_STATUS:Hold' });
  });

  it('explicit target: on-hold resolves on Woo-style targets, skips on Shopify-style targets', () => {
    expect(targetForExplicitTarget('on-hold', ['cancelled', 'completed', 'on-hold'])).toEqual({ target: 'on-hold' });
    expect(targetForExplicitTarget('on-hold', ['CANCELLED', 'FULFILLED'])).toEqual({ skipped: 'UNSUPPORTED_TARGET:on-hold' });
    expect(targetForExplicitTarget('cancelled', ['cancelled'])).toEqual({ target: 'cancelled' });
  });
});

describe('P7 notify — post-commit enqueue, non-propagating', () => {
  it('enqueues for a mapped order in a pushable status', async () => {
    const prisma = mockPrisma();
    prisma.storeOrderMapping.findUnique.mockResolvedValue(MAPPING());
    prisma.order.findUnique.mockResolvedValue(ORDER('Cancelled'));
    const { svc, queues } = buildPush(prisma, new FakeProvider());
    await svc.notifyOrderStatusChanged('o1');
    expect(queues.enqueue).toHaveBeenCalledTimes(1);
    expect(queues.enqueue).toHaveBeenCalledWith(
      'store-order-push',
      'order-status-push',
      expect.objectContaining({ storeId: 's1', orderId: 'o1', ecoStatus: 'Cancelled' }),
      expect.stringMatching(/^order-push:s1:o1:Cancelled:/),
    );
  });

  it('never enqueues for non-mapped (native/manual/POS) orders', async () => {
    const prisma = mockPrisma();
    prisma.storeOrderMapping.findUnique.mockResolvedValue(null);
    const { svc, queues } = buildPush(prisma, new FakeProvider());
    await svc.notifyOrderStatusChanged('o-native');
    expect(queues.enqueue).not.toHaveBeenCalled();
    expect(prisma.order.findUnique).not.toHaveBeenCalled();
  });

  it('enqueues for a mapped order entering Confirmed (confirm-time Hold push — derived job, no explicit target)', async () => {
    const prisma = mockPrisma();
    prisma.storeOrderMapping.findUnique.mockResolvedValue(MAPPING());
    prisma.order.findUnique.mockResolvedValue(ORDER('Confirmed'));
    const { svc, queues } = buildPush(prisma, new FakeProvider());
    await svc.notifyOrderStatusChanged('o1');
    expect(queues.enqueue).toHaveBeenCalledTimes(1);
    expect(queues.enqueue).toHaveBeenCalledWith(
      'store-order-push',
      'order-status-push',
      expect.objectContaining({ storeId: 's1', orderId: 'o1', ecoStatus: 'Confirmed' }),
      expect.stringMatching(/^order-push:s1:o1:Confirmed:/),
    );
    // Derived job: the target is resolved from the live status by the
    // worker (Confirmed → on-hold), not carried on the job.
    expect(queues.enqueue.mock.calls[0][2]).not.toHaveProperty('target');
  });

  it('never enqueues for non-pushable statuses', async () => {
    const prisma = mockPrisma();
    prisma.storeOrderMapping.findUnique.mockResolvedValue(MAPPING());
    prisma.order.findUnique.mockResolvedValue(ORDER('Packed'));
    const { svc, queues } = buildPush(prisma, new FakeProvider());
    await svc.notifyOrderStatusChanged('o1');
    expect(queues.enqueue).not.toHaveBeenCalled();
  });

  it('flag off → no enqueue, no throw', async () => {
    process.env.store_order_push_enabled = 'false';
    const prisma = mockPrisma();
    const { svc, queues } = buildPush(prisma, new FakeProvider());
    await expect(svc.notifyOrderStatusChanged('o1')).resolves.toBeUndefined();
    expect(queues.enqueue).not.toHaveBeenCalled();
    expect(prisma.storeOrderMapping.findUnique).not.toHaveBeenCalled();
  });
});

describe('P7 worker — cancel→cancelled, read-back-verified, mapping updated', () => {
  it('pushes cancelled + verifies by read-back + writes lastPushedStatus', async () => {
    const prisma = mockPrisma();
    seedPushable(prisma, 'Cancelled');
    const fake = new FakeProvider();
    const { svc, runs } = buildPush(prisma, fake);

    const out = await svc.handlePush({ storeId: 's1', orderId: 'o1', ecoStatus: 'Cancelled' });

    expect(out).toMatchObject({ status: 'SUCCESS', reason: 'PUSHED:cancelled' });
    // Provider saw exactly one push + the read-back read.
    expect(fake.calls.filter((c) => c.method === 'pushOrderStatus')).toHaveLength(1);
    expect(fake.calls.find((c) => c.method === 'pushOrderStatus')?.detail).toMatchObject({
      ref: { providerId: 'ext-1' }, target: 'cancelled',
    });
    expect(fake.calls.some((c) => c.method === 'readOrderStatus')).toBe(true);
    expect(fake.remoteOrderStatus('ext-1')).toBe('cancelled');
    // Mapping updated — the idempotency key for replays.
    expect(prisma.storeOrderMapping.update).toHaveBeenCalledWith({
      where: { id: 'map-1' },
      data: { lastPushedStatus: 'cancelled' },
    });
    expect(runs.recordItem).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ status: 'SUCCESS', reason: expect.stringContaining('read-back verified') }),
    );
  });

  it('Delivered → completed, read-back-verified', async () => {
    const prisma = mockPrisma();
    seedPushable(prisma, 'Delivered');
    const fake = new FakeProvider();
    const { svc } = buildPush(prisma, fake);

    const out = await svc.handlePush({ storeId: 's1', orderId: 'o1', ecoStatus: 'Delivered' });

    expect(out).toMatchObject({ status: 'SUCCESS', reason: 'PUSHED:completed' });
    expect(fake.remoteOrderStatus('ext-1')).toBe('completed');
    expect(prisma.storeOrderMapping.update).toHaveBeenCalledWith({
      where: { id: 'map-1' },
      data: { lastPushedStatus: 'completed' },
    });
  });

  it('idempotent: second run with the same target no-ops with ZERO provider calls', async () => {
    const prisma = mockPrisma();
    seedPushable(prisma, 'Cancelled', { lastPushedStatus: 'cancelled' });
    const fake = new FakeProvider();
    const { svc, runs } = buildPush(prisma, fake);

    const out = await svc.handlePush({ storeId: 's1', orderId: 'o1', ecoStatus: 'Cancelled' });

    expect(out).toMatchObject({ status: 'SKIPPED' });
    expect(out.reason).toMatch(/ALREADY_PUSHED:cancelled/);
    // Zero remote-touching provider calls (capability resolution is a local
    // read — FakeProvider logs it, real adapters do no HTTP for it).
    expect(fake.calls.filter((c) => c.method !== 'resolveCapabilities')).toHaveLength(0);
    expect(prisma.storeOrderMapping.update).not.toHaveBeenCalled();
    expect(runs.recordItem).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ status: 'SKIPPED', reason: expect.stringContaining('ALREADY_PUSHED') }),
    );
  });
});

describe('P7 worker — explicit skips (never silent)', () => {
  function stubProvider(caps: Record<string, unknown>) {
    return {
      slug: 'custom',
      declaredCapabilities: caps,
      resolveCapabilities: jest.fn().mockResolvedValue(caps),
      pushOrderStatus: jest.fn().mockResolvedValue({ ok: true }),
      readOrderStatus: jest.fn().mockResolvedValue({ status: 'cancelled' }),
    } as any;
  }

  it('unsupported target → SKIPPED UNSUPPORTED_TARGET, zero provider writes', async () => {
    const prisma = mockPrisma();
    seedPushable(prisma, 'Cancelled');
    const provider = stubProvider({ orderStatusUpdate: true, orderStatusUpdateTargets: ['completed'] });
    const { svc, runs } = buildPush(prisma, provider);

    const out = await svc.handlePush({ storeId: 's1', orderId: 'o1', ecoStatus: 'Cancelled' });

    expect(out.status).toBe('SKIPPED');
    expect(out.reason).toMatch(/UNSUPPORTED_TARGET:cancelled/);
    expect(provider.pushOrderStatus).not.toHaveBeenCalled();
    expect(provider.readOrderStatus).not.toHaveBeenCalled();
    expect(prisma.storeOrderMapping.update).not.toHaveBeenCalled();
    expect(runs.recordItem).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ status: 'SKIPPED' }),
    );
  });

  it('orderStatusUpdate:false → SKIPPED ORDER_STATUS_UPDATE_UNSUPPORTED', async () => {
    const prisma = mockPrisma();
    seedPushable(prisma, 'Delivered');
    const provider = stubProvider({ orderStatusUpdate: false, orderStatusUpdateTargets: [] });
    const { svc } = buildPush(prisma, provider);

    const out = await svc.handlePush({ storeId: 's1', orderId: 'o1', ecoStatus: 'Delivered' });

    expect(out.status).toBe('SKIPPED');
    expect(out.reason).toMatch(/ORDER_STATUS_UPDATE_UNSUPPORTED/);
    expect(provider.pushOrderStatus).not.toHaveBeenCalled();
  });

  it('Returned → cancelled, read-back-verified (no more NO_PUSH_TARGET_FOR_RETURNED skip)', async () => {
    const prisma = mockPrisma();
    seedPushable(prisma, 'Returned');
    const fake = new FakeProvider();
    const { svc } = buildPush(prisma, fake);

    const out = await svc.handlePush({ storeId: 's1', orderId: 'o1', ecoStatus: 'Returned' });

    expect(out).toMatchObject({ status: 'SUCCESS', reason: 'PUSHED:cancelled' });
    expect(fake.remoteOrderStatus('ext-1')).toBe('cancelled');
    expect(prisma.storeOrderMapping.update).toHaveBeenCalledWith({
      where: { id: 'map-1' },
      data: { lastPushedStatus: 'cancelled' },
    });
  });

  it('non-mapped order → SKIPPED MAPPING_GONE, provider never resolved', async () => {
    const prisma = mockPrisma();
    prisma.storeOrderMapping.findUnique.mockResolvedValue(null);
    const fake = new FakeProvider();
    const { svc, registry } = buildPush(prisma, fake);

    const out = await svc.handlePush({ storeId: 's1', orderId: 'o-ghost', ecoStatus: 'Cancelled' });

    expect(out.status).toBe('SKIPPED');
    expect(out.reason).toMatch(/MAPPING_GONE/);
    expect(registry.providerFor).not.toHaveBeenCalled();
    expect(fake.calls).toHaveLength(0);
  });

  it('stale payload (re-hold after cancel enqueue) → SKIPPED STATUS_SUPERSEDED, no push', async () => {
    const prisma = mockPrisma();
    seedPushable(prisma, 'Hold');
    const fake = new FakeProvider();
    const { svc } = buildPush(prisma, fake);

    const out = await svc.handlePush({ storeId: 's1', orderId: 'o1', ecoStatus: 'Cancelled' });

    expect(out.status).toBe('SKIPPED');
    expect(out.reason).toMatch(/STATUS_SUPERSEDED:Hold/);
    expect(fake.calls).toHaveLength(0);
    expect(prisma.storeOrderMapping.update).not.toHaveBeenCalled();
  });

  it('disconnected store → SKIPPED STORE_NOT_CONNECTED, no push', async () => {
    const prisma = mockPrisma();
    seedPushable(prisma, 'Cancelled');
    prisma.store.findUnique.mockResolvedValue({ ...CONNECTED_STORE, status: 'DISCONNECTED' });
    const fake = new FakeProvider();
    const { svc } = buildPush(prisma, fake);

    const out = await svc.handlePush({ storeId: 's1', orderId: 'o1', ecoStatus: 'Cancelled' });

    expect(out.status).toBe('SKIPPED');
    expect(out.reason).toMatch(/STORE_NOT_CONNECTED:DISCONNECTED/);
    expect(fake.calls).toHaveLength(0);
  });
});

describe('P7 worker — standard retry classification', () => {
  it('transient push failure → RETRY_SCHEDULED with the §8.1 ladder delay', async () => {
    const prisma = mockPrisma();
    seedPushable(prisma, 'Cancelled');
    const fake = new FakeProvider();
    fake.injectFailure({
      method: 'pushOrderStatus', times: 1, category: ProviderErrorCategory.TEMPORARY_FAILURE,
    });
    const { svc, runs, queues } = buildPush(prisma, fake);

    const out = await svc.handlePush({ storeId: 's1', orderId: 'o1', ecoStatus: 'Cancelled' });

    expect(out.status).toBe('FAILED');
    expect(out.reason).toMatch(/RETRY_SCHEDULED:1:/);
    expect(runs.recordAttempt).toHaveBeenCalledWith(expect.objectContaining({
      status: 'PENDING', attemptNo: 1,
    }));
    // Engine-owned retry re-enqueue (BullMQ attempts stay 1).
    expect(queues.enqueue).toHaveBeenCalledWith(
      'store-order-push', 'order-status-push',
      expect.objectContaining({ orderId: 'o1', attemptNo: 1 }),
      expect.stringContaining(':retry:1'),
      expect.objectContaining({ delay: 30_000 }),
    );
    expect(runs.upsertIssue).not.toHaveBeenCalled();
    expect(prisma.storeOrderMapping.update).not.toHaveBeenCalled();
  });

  it('permanent push failure → DEAD + ORDER_PUSH_DEAD issue, no retry loop', async () => {
    const prisma = mockPrisma();
    seedPushable(prisma, 'Cancelled');
    const fake = new FakeProvider();
    fake.injectFailure({
      method: 'pushOrderStatus', times: 99, category: ProviderErrorCategory.INVALID_REQUEST,
    });
    const { svc, runs, queues } = buildPush(prisma, fake);

    const out = await svc.handlePush({ storeId: 's1', orderId: 'o1', ecoStatus: 'Cancelled' });

    expect(out.status).toBe('FAILED');
    expect(out.reason).toMatch(/^DEAD:/);
    expect(runs.recordAttempt).toHaveBeenCalledWith(expect.objectContaining({ status: 'DEAD' }));
    expect(runs.upsertIssue).toHaveBeenCalledWith(expect.objectContaining({
      code: 'ORDER_PUSH_DEAD', objectType: 'ORDER',
    }));
    expect(queues.enqueue).not.toHaveBeenCalled();
    expect(prisma.storeOrderMapping.update).not.toHaveBeenCalled();
  });

  it('read-back mismatch → exactly one repair push, then classified failure (no silent pass)', async () => {
    const prisma = mockPrisma();
    seedPushable(prisma, 'Cancelled');
    const provider = {
      slug: 'custom',
      declaredCapabilities: { orderStatusUpdate: true, orderStatusUpdateTargets: ['cancelled'] },
      resolveCapabilities: jest.fn().mockResolvedValue({
        orderStatusUpdate: true, orderStatusUpdateTargets: ['cancelled'],
      }),
      pushOrderStatus: jest.fn().mockResolvedValue({ ok: true }),
      // Remote never converges — both reads disagree with the target.
      readOrderStatus: jest.fn().mockResolvedValue({ status: 'processing' }),
    } as any;
    const { svc, runs } = buildPush(prisma, provider);

    const out = await svc.handlePush({ storeId: 's1', orderId: 'o1', ecoStatus: 'Cancelled' });

    expect(provider.pushOrderStatus).toHaveBeenCalledTimes(2); // initial + one repair
    expect(provider.readOrderStatus).toHaveBeenCalledTimes(2);
    expect(out.status).toBe('FAILED');
    expect(prisma.storeOrderMapping.update).not.toHaveBeenCalled();
    expect(runs.recordAttempt).toHaveBeenCalledWith(expect.objectContaining({
      errorMessage: expect.stringContaining('ORDER_PUSH_VERIFY_FAILED'),
    }));
  });
});

describe('ingest-time Hold push — notifyIngestedOrder (Boss 2026-11-24)', () => {
  it('Confirmed landing → enqueues order-number write-back + explicit on-hold push job', async () => {
    const prisma = mockPrisma();
    prisma.storeOrderMapping.findUnique.mockResolvedValue(MAPPING());
    prisma.order.findUnique.mockResolvedValue(ORDER('Confirmed'));
    const { svc, queues } = buildPush(prisma, new FakeProvider());
    await svc.notifyIngestedOrder('o1');
    // Dual-number tracking (2026-12-15): write-back first, hold second.
    expect(queues.enqueue).toHaveBeenCalledTimes(2);
    expect(queues.enqueue).toHaveBeenCalledWith(
      'store-order-push',
      'order-number-writeback',
      { storeId: 's1', orderId: 'o1' },
      expect.stringMatching(/^order-number:s1:o1:/),
    );
    expect(queues.enqueue).toHaveBeenCalledWith(
      'store-order-push',
      'order-status-push',
      expect.objectContaining({ storeId: 's1', orderId: 'o1', ecoStatus: 'Confirmed', target: 'on-hold' }),
      expect.stringMatching(/^order-push:s1:o1:ingest-hold:/),
    );
  });

  it('Pending landing → enqueues an explicit on-hold push job (Boss 2026-11-24 restated: a pending-payment remote order takes on-hold as a normal Woo transition)', async () => {
    const prisma = mockPrisma();
    prisma.storeOrderMapping.findUnique.mockResolvedValue(MAPPING());
    prisma.order.findUnique.mockResolvedValue(ORDER('Pending'));
    const { svc, queues } = buildPush(prisma, new FakeProvider());
    await svc.notifyIngestedOrder('o1');
    expect(queues.enqueue).toHaveBeenCalledTimes(2);
    expect(queues.enqueue).toHaveBeenCalledWith(
      'store-order-push',
      'order-status-push',
      expect.objectContaining({ storeId: 's1', orderId: 'o1', ecoStatus: 'Pending', target: 'on-hold' }),
      expect.stringMatching(/^order-push:s1:o1:ingest-hold:/),
    );
  });

  it('already-Hold landing → NO hold push, but order-number write-back still enqueues', async () => {
    const prisma = mockPrisma();
    prisma.storeOrderMapping.findUnique.mockResolvedValue(MAPPING());
    prisma.order.findUnique.mockResolvedValue(ORDER('Hold'));
    const { svc, queues } = buildPush(prisma, new FakeProvider());
    await svc.notifyIngestedOrder('o1');
    expect(queues.enqueue).toHaveBeenCalledTimes(1);
    expect(queues.enqueue.mock.calls[0][1]).toBe('order-number-writeback');
  });

  it.each(['Delivered', 'Cancelled', 'Returned', 'Packed'])(
    '%s landing → NO hold push (remote already reflects it), write-back still enqueues',
    async (status) => {
      const prisma = mockPrisma();
      prisma.storeOrderMapping.findUnique.mockResolvedValue(MAPPING());
      prisma.order.findUnique.mockResolvedValue(ORDER(status));
      const { svc, queues } = buildPush(prisma, new FakeProvider());
      await svc.notifyIngestedOrder('o1');
      expect(queues.enqueue).toHaveBeenCalledTimes(1);
      expect(queues.enqueue.mock.calls[0][1]).toBe('order-number-writeback');
    },
  );

  it('non-mapped order → NO enqueue, never pushed', async () => {
    const prisma = mockPrisma();
    prisma.storeOrderMapping.findUnique.mockResolvedValue(null);
    const { svc, queues } = buildPush(prisma, new FakeProvider());
    await svc.notifyIngestedOrder('o-native');
    expect(queues.enqueue).not.toHaveBeenCalled();
    expect(prisma.order.findUnique).not.toHaveBeenCalled();
  });

  it('flag off → NO enqueue, no throw', async () => {
    process.env.store_order_push_enabled = 'false';
    const prisma = mockPrisma();
    const { svc, queues } = buildPush(prisma, new FakeProvider());
    await expect(svc.notifyIngestedOrder('o1')).resolves.toBeUndefined();
    expect(queues.enqueue).not.toHaveBeenCalled();
    expect(prisma.storeOrderMapping.findUnique).not.toHaveBeenCalled();
  });

  it('enqueue failure never throws (R-2: the ingest must not fail on the push)', async () => {
    const prisma = mockPrisma();
    prisma.storeOrderMapping.findUnique.mockResolvedValue(MAPPING());
    prisma.order.findUnique.mockResolvedValue(ORDER('Confirmed'));
    const queues = mockQueues();
    queues.enqueue.mockRejectedValue(new Error('queue down'));
    const { svc } = buildPush(prisma, new FakeProvider(), queues);
    await expect(svc.notifyIngestedOrder('o1')).resolves.toBeUndefined();
  });
});

describe('ingest-time Hold push — worker (explicit-target jobs)', () => {
  it('Confirmed + explicit on-hold → PUSHED:on-hold, read-back-verified, mapping updated', async () => {
    const prisma = mockPrisma();
    seedPushable(prisma, 'Confirmed');
    const fake = holdCapableFake();
    const { svc, runs } = buildPush(prisma, fake);

    const out = await svc.handlePush({ storeId: 's1', orderId: 'o1', ecoStatus: 'Confirmed', target: 'on-hold' });

    expect(out).toMatchObject({ status: 'SUCCESS', reason: 'PUSHED:on-hold' });
    expect(fake.calls.filter((c) => c.method === 'pushOrderStatus')).toHaveLength(1);
    expect(fake.calls.find((c) => c.method === 'pushOrderStatus')?.detail).toMatchObject({
      ref: { providerId: 'ext-1' }, target: 'on-hold',
    });
    expect(fake.remoteOrderStatus('ext-1')).toBe('on-hold');
    expect(prisma.storeOrderMapping.update).toHaveBeenCalledWith({
      where: { id: 'map-1' },
      data: { lastPushedStatus: 'on-hold' },
    });
    expect(runs.recordItem).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ status: 'SUCCESS', reason: expect.stringContaining('read-back verified') }),
    );
  });

  it('idempotent: hold already pushed → ALREADY_PUSHED, zero provider calls', async () => {
    const prisma = mockPrisma();
    seedPushable(prisma, 'Confirmed', { lastPushedStatus: 'on-hold' });
    const fake = holdCapableFake();
    const { svc } = buildPush(prisma, fake);

    const out = await svc.handlePush({ storeId: 's1', orderId: 'o1', ecoStatus: 'Confirmed', target: 'on-hold' });

    expect(out.status).toBe('SKIPPED');
    expect(out.reason).toMatch(/ALREADY_PUSHED:on-hold/);
    expect(fake.calls.filter((c) => c.method !== 'resolveCapabilities')).toHaveLength(0);
    expect(prisma.storeOrderMapping.update).not.toHaveBeenCalled();
  });

  it('Pending + explicit on-hold → PUSHED:on-hold (a pending-payment remote order takes the hold)', async () => {
    const prisma = mockPrisma();
    seedPushable(prisma, 'Pending');
    const fake = holdCapableFake();
    // Remote order is pending-payment when the worker runs.
    fake.directSeedOrderStatus('ext-1', 'pending');
    const { svc } = buildPush(prisma, fake);

    const out = await svc.handlePush({ storeId: 's1', orderId: 'o1', ecoStatus: 'Pending', target: 'on-hold' });

    expect(out).toMatchObject({ status: 'SUCCESS', reason: 'PUSHED:on-hold' });
    expect(fake.calls.filter((c) => c.method === 'pushOrderStatus')).toHaveLength(1);
    expect(fake.remoteOrderStatus('ext-1')).toBe('on-hold');
    expect(prisma.storeOrderMapping.update).toHaveBeenCalledWith({
      where: { id: 'map-1' },
      data: { lastPushedStatus: 'on-hold' },
    });
  });

  it('live status moved to Hold before the worker ran → ALREADY_HOLD skip, no push', async () => {
    const prisma = mockPrisma();
    seedPushable(prisma, 'Hold');
    const fake = holdCapableFake();
    const { svc } = buildPush(prisma, fake);

    const out = await svc.handlePush({ storeId: 's1', orderId: 'o1', ecoStatus: 'Confirmed', target: 'on-hold' });

    expect(out.status).toBe('SKIPPED');
    expect(out.reason).toMatch(/ALREADY_HOLD/);
    expect(fake.calls).toHaveLength(0);
    expect(prisma.storeOrderMapping.update).not.toHaveBeenCalled();
  });

  it.each(['Delivered', 'Cancelled', 'Returned'])(
    'live status moved to terminal %s → STATUS_SUPERSEDED skip, never a hold onto a finished remote order',
    async (status) => {
      const prisma = mockPrisma();
      seedPushable(prisma, status);
      const fake = holdCapableFake();
      const { svc } = buildPush(prisma, fake);

      const out = await svc.handlePush({ storeId: 's1', orderId: 'o1', ecoStatus: 'Confirmed', target: 'on-hold' });

      expect(out.status).toBe('SKIPPED');
      expect(out.reason).toMatch(new RegExp(`STATUS_SUPERSEDED:${status}`));
      expect(fake.calls).toHaveLength(0);
      expect(prisma.storeOrderMapping.update).not.toHaveBeenCalled();
    },
  );

  it('live status moved on (Packed) → STATUS_SUPERSEDED skip, no push', async () => {
    const prisma = mockPrisma();
    seedPushable(prisma, 'Packed');
    const fake = holdCapableFake();
    const { svc } = buildPush(prisma, fake);

    const out = await svc.handlePush({ storeId: 's1', orderId: 'o1', ecoStatus: 'Confirmed', target: 'on-hold' });

    expect(out.status).toBe('SKIPPED');
    expect(out.reason).toMatch(/STATUS_SUPERSEDED:Packed/);
    expect(fake.calls).toHaveLength(0);
    expect(prisma.storeOrderMapping.update).not.toHaveBeenCalled();
  });

  it('provider without on-hold (Shopify-style targets) → UNSUPPORTED_TARGET skip, zero writes', async () => {
    const prisma = mockPrisma();
    seedPushable(prisma, 'Confirmed');
    const provider = {
      slug: 'shopify',
      declaredCapabilities: { orderStatusUpdate: true, orderStatusUpdateTargets: ['CANCELLED', 'FULFILLED'] },
      resolveCapabilities: jest.fn().mockResolvedValue({
        orderStatusUpdate: true, orderStatusUpdateTargets: ['CANCELLED', 'FULFILLED'],
      }),
      pushOrderStatus: jest.fn().mockResolvedValue({ ok: true }),
      readOrderStatus: jest.fn().mockResolvedValue({ status: 'on-hold' }),
    } as any;
    const { svc } = buildPush(prisma, provider);

    const out = await svc.handlePush({ storeId: 's1', orderId: 'o1', ecoStatus: 'Confirmed', target: 'on-hold' });

    expect(out.status).toBe('SKIPPED');
    expect(out.reason).toMatch(/UNSUPPORTED_TARGET:on-hold/);
    expect(provider.pushOrderStatus).not.toHaveBeenCalled();
    expect(provider.readOrderStatus).not.toHaveBeenCalled();
    expect(prisma.storeOrderMapping.update).not.toHaveBeenCalled();
  });

  it('explicit target survives the retry re-enqueue (transient failure → retry keeps on-hold)', async () => {
    const prisma = mockPrisma();
    seedPushable(prisma, 'Confirmed');
    const fake = holdCapableFake();
    fake.injectFailure({
      method: 'pushOrderStatus', times: 1, category: ProviderErrorCategory.TEMPORARY_FAILURE,
    });
    const { svc, queues } = buildPush(prisma, fake);

    const out = await svc.handlePush({ storeId: 's1', orderId: 'o1', ecoStatus: 'Confirmed', target: 'on-hold' });

    expect(out.status).toBe('FAILED');
    expect(out.reason).toMatch(/RETRY_SCHEDULED:1:/);
    expect(queues.enqueue).toHaveBeenCalledWith(
      'store-order-push', 'order-status-push',
      expect.objectContaining({ orderId: 'o1', target: 'on-hold', attemptNo: 1 }),
      expect.stringContaining(':retry:1'),
      expect.objectContaining({ delay: 30_000 }),
    );
  });
});

describe('confirm-time Hold push — worker (derived jobs, Boss 2026-11-24 restated)', () => {
  it('Pending→Confirmed transition (derived, no explicit target) → PUSHED:on-hold, read-back-verified, mapping updated', async () => {
    const prisma = mockPrisma();
    seedPushable(prisma, 'Confirmed');
    const fake = holdCapableFake();
    const { svc, runs } = buildPush(prisma, fake);

    // The job a confirm enqueues via notifyOrderStatusChanged: derived
    // target, resolved from the live status by the worker.
    const out = await svc.handlePush({ storeId: 's1', orderId: 'o1', ecoStatus: 'Confirmed' });

    expect(out).toMatchObject({ status: 'SUCCESS', reason: 'PUSHED:on-hold' });
    expect(fake.calls.filter((c) => c.method === 'pushOrderStatus')).toHaveLength(1);
    expect(fake.calls.find((c) => c.method === 'pushOrderStatus')?.detail).toMatchObject({
      ref: { providerId: 'ext-1' }, target: 'on-hold',
    });
    expect(fake.remoteOrderStatus('ext-1')).toBe('on-hold');
    expect(prisma.storeOrderMapping.update).toHaveBeenCalledWith({
      where: { id: 'map-1' },
      data: { lastPushedStatus: 'on-hold' },
    });
    expect(runs.recordItem).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ status: 'SUCCESS', reason: expect.stringContaining('read-back verified') }),
    );
  });

  it('idempotent via lastPushedStatus: ingest already pushed the hold, then the order is confirmed → ALREADY_PUSHED, zero provider calls', async () => {
    const prisma = mockPrisma();
    // The ingest-time hold landed first (mapping records it).
    seedPushable(prisma, 'Confirmed', { lastPushedStatus: 'on-hold' });
    const fake = holdCapableFake();
    const { svc } = buildPush(prisma, fake);

    const out = await svc.handlePush({ storeId: 's1', orderId: 'o1', ecoStatus: 'Confirmed' });

    expect(out.status).toBe('SKIPPED');
    expect(out.reason).toMatch(/ALREADY_PUSHED:on-hold/);
    expect(fake.calls.filter((c) => c.method !== 'resolveCapabilities')).toHaveLength(0);
    expect(prisma.storeOrderMapping.update).not.toHaveBeenCalled();
  });

  it('live status moved to Hold before the derived job ran → STATUS_SUPERSEDED skip, no push', async () => {
    const prisma = mockPrisma();
    seedPushable(prisma, 'Hold');
    const fake = holdCapableFake();
    const { svc } = buildPush(prisma, fake);

    const out = await svc.handlePush({ storeId: 's1', orderId: 'o1', ecoStatus: 'Confirmed' });

    // Derived jobs resolve through the PUSHABLE list, so a live Hold is
    // a supersede-skip (the explicit-target ALREADY_HOLD reason belongs
    // to ingest jobs) — either way, no second hold is ever pushed.
    expect(out.status).toBe('SKIPPED');
    expect(out.reason).toMatch(/STATUS_SUPERSEDED:Hold/);
    expect(fake.calls).toHaveLength(0);
    expect(prisma.storeOrderMapping.update).not.toHaveBeenCalled();
  });

  it('live status moved on (Packed) after the confirm enqueue → UNSUPPORTED_TARGET skip, no push', async () => {
    // Bridge extensions §7: Packed is now a widened-only pushable status
    // (Packed → processing), so a derived job re-reading Packed resolves
    // the widened target instead of superseding. This fake declares no
    // `processing` target, so the push skips explicitly — still no write.
    const prisma = mockPrisma();
    seedPushable(prisma, 'Packed');
    const fake = holdCapableFake();
    const { svc } = buildPush(prisma, fake);

    const out = await svc.handlePush({ storeId: 's1', orderId: 'o1', ecoStatus: 'Confirmed' });

    expect(out.status).toBe('SKIPPED');
    expect(out.reason).toMatch(/UNSUPPORTED_TARGET:processing/);
    expect(fake.calls.filter((c) => c.method === 'pushOrderStatus')).toHaveLength(0);
    expect(prisma.storeOrderMapping.update).not.toHaveBeenCalled();
  });

  it('provider without on-hold (Shopify-style targets) → UNSUPPORTED_TARGET skip, zero writes', async () => {
    const prisma = mockPrisma();
    seedPushable(prisma, 'Confirmed');
    const provider = {
      slug: 'shopify',
      declaredCapabilities: { orderStatusUpdate: true, orderStatusUpdateTargets: ['CANCELLED', 'FULFILLED'] },
      resolveCapabilities: jest.fn().mockResolvedValue({
        orderStatusUpdate: true, orderStatusUpdateTargets: ['CANCELLED', 'FULFILLED'],
      }),
      pushOrderStatus: jest.fn().mockResolvedValue({ ok: true }),
      readOrderStatus: jest.fn().mockResolvedValue({ status: 'on-hold' }),
    } as any;
    const { svc } = buildPush(prisma, provider);

    const out = await svc.handlePush({ storeId: 's1', orderId: 'o1', ecoStatus: 'Confirmed' });

    expect(out.status).toBe('SKIPPED');
    expect(out.reason).toMatch(/UNSUPPORTED_TARGET:on-hold/);
    expect(provider.pushOrderStatus).not.toHaveBeenCalled();
    expect(provider.readOrderStatus).not.toHaveBeenCalled();
    expect(prisma.storeOrderMapping.update).not.toHaveBeenCalled();
  });
});

describe('Shopify fix bundle — synonym read-back + ingest marker (2026-11-25)', () => {
  /** Shopify-style provider: CANCELLED/FULFILLED targets, read-back in remote vocabulary. */
  function shopifyStyleProvider(overrides: Record<string, unknown> = {}) {
    return {
      slug: 'shopify',
      declaredCapabilities: { orderStatusUpdate: true, orderStatusUpdateTargets: ['CANCELLED', 'FULFILLED'] },
      resolveCapabilities: jest.fn().mockResolvedValue({
        orderStatusUpdate: true, orderStatusUpdateTargets: ['CANCELLED', 'FULFILLED'],
      }),
      pushOrderStatus: jest.fn().mockResolvedValue({ ok: true }),
      readOrderStatus: jest.fn().mockResolvedValue({ status: 'FULFILLED' }),
      ...overrides,
    } as any;
  }

  it('Delivered → completed verifies when Shopify reads back FULFILLED (no repair push, no verify failure)', async () => {
    const prisma = mockPrisma();
    seedPushable(prisma, 'Delivered');
    const provider = shopifyStyleProvider();
    const { svc } = buildPush(prisma, provider);

    const out = await svc.handlePush({ storeId: 's1', orderId: 'o1', ecoStatus: 'Delivered' });

    expect(out).toMatchObject({ status: 'SUCCESS', reason: 'PUSHED:completed' });
    // Exactly one push: the read-back accepted FULFILLED as the synonym of
    // `completed`, so no repair push ran.
    expect(provider.pushOrderStatus).toHaveBeenCalledTimes(1);
    expect(provider.readOrderStatus).toHaveBeenCalledTimes(1);
    expect(prisma.storeOrderMapping.update).toHaveBeenCalledWith({
      where: { id: 'map-1' },
      data: { lastPushedStatus: 'completed' },
    });
  });

  it('explicit ingest job on a marker provider → INGEST_MARKED skip, marker called once, no status push', async () => {
    const prisma = mockPrisma();
    seedPushable(prisma, 'Pending');
    const markIngestedOrder = jest.fn().mockResolvedValue({ ok: true });
    const provider = shopifyStyleProvider({ markIngestedOrder });
    const { svc, runs, queues } = buildPush(prisma, provider);

    const out = await svc.handlePush({ storeId: 's1', orderId: 'o1', ecoStatus: 'Pending', target: 'on-hold' });

    expect(out.status).toBe('SKIPPED');
    expect(out.reason).toMatch(/INGEST_MARKED/);
    expect(markIngestedOrder).toHaveBeenCalledTimes(1);
    expect(markIngestedOrder).toHaveBeenCalledWith(
      expect.objectContaining({ id: 's1' }),
      { providerId: 'ext-1' },
    );
    // No status push, no read-back, no mapping write, no retry, no issue.
    expect(provider.pushOrderStatus).not.toHaveBeenCalled();
    expect(provider.readOrderStatus).not.toHaveBeenCalled();
    expect(prisma.storeOrderMapping.update).not.toHaveBeenCalled();
    expect(queues.enqueue).not.toHaveBeenCalled();
    expect(runs.upsertIssue).not.toHaveBeenCalled();
  });

  it('marker already present → INGEST_MARKED with the provider reason', async () => {
    const prisma = mockPrisma();
    seedPushable(prisma, 'Confirmed');
    const provider = shopifyStyleProvider({
      markIngestedOrder: jest.fn().mockResolvedValue({ ok: true, skipped: true, reason: 'TAG_ALREADY_PRESENT' }),
    });
    const { svc } = buildPush(prisma, provider);

    const out = await svc.handlePush({ storeId: 's1', orderId: 'o1', ecoStatus: 'Confirmed', target: 'on-hold' });

    expect(out.status).toBe('SKIPPED');
    expect(out.reason).toMatch(/INGEST_MARKED:TAG_ALREADY_PRESENT/);
    expect(provider.pushOrderStatus).not.toHaveBeenCalled();
  });

  it('marker failure → INGEST_MARKER_FAILED skip, never a retry or DEAD (the ingest must not fail)', async () => {
    const prisma = mockPrisma();
    seedPushable(prisma, 'Pending');
    const provider = shopifyStyleProvider({
      markIngestedOrder: jest.fn().mockRejectedValue(new Error('shopify 500')),
    });
    const { svc, runs, queues } = buildPush(prisma, provider);

    const out = await svc.handlePush({ storeId: 's1', orderId: 'o1', ecoStatus: 'Pending', target: 'on-hold' });

    expect(out.status).toBe('SKIPPED');
    expect(out.reason).toMatch(/INGEST_MARKER_FAILED/);
    expect(queues.enqueue).not.toHaveBeenCalled();
    expect(runs.upsertIssue).not.toHaveBeenCalled();
    expect(runs.recordAttempt).not.toHaveBeenCalled();
  });

  it('derived confirm-time job never takes the marker (ingest jobs only)', async () => {
    const prisma = mockPrisma();
    seedPushable(prisma, 'Confirmed');
    const markIngestedOrder = jest.fn().mockResolvedValue({ ok: true });
    const provider = shopifyStyleProvider({ markIngestedOrder });
    const { svc } = buildPush(prisma, provider);

    const out = await svc.handlePush({ storeId: 's1', orderId: 'o1', ecoStatus: 'Confirmed' });

    expect(out.status).toBe('SKIPPED');
    expect(out.reason).toMatch(/UNSUPPORTED_TARGET:on-hold/);
    expect(markIngestedOrder).not.toHaveBeenCalled();
  });
});
