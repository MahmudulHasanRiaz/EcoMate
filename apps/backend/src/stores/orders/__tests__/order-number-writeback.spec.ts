import { attachSqlFake, installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
/**
 * Dual-number tracking write-back (Boss 2026-12-15): EcoMate order
 * number (Order.displayId) written onto the platform order at ingest
 * (Woo meta / Shopify tags / bridge body — provider shapes proven in
 * woo-live, shopify-live, bridge-extensions specs) so guest tracking
 * accepts EITHER number with the matching phone.
 *
 * Vectors: worker success + recorded run item; idempotent second run
 * (provider skip, no failure); provider without write-back = explicit
 * skip; transient failure → retry scheduled (ingest unaffected — the
 * worker returns, never throws); permanent failure → DEAD + issue;
 * mapping/order gone skips; status push carries ecomate_order_number
 * in the extra and re-enqueues the write-back on success; custom
 * webhook ack carries ecomate_order_number once already ingested
 * (duplicate + order.updated), never invents one on first delivery.
 */
import { StoreOrderPushService } from '../store-order-push.service';
import { FakeProvider } from '../../providers/__tests__/fake.provider';
import { ProviderErrorCategory } from '../../../marketing/ad-provider.adapter';
import { CustomBridgeProvider } from '../../providers/custom-bridge.provider';
import { buildCustomDelivery } from '../../providers/__tests__/fixtures';
import { StoreWebhookService } from '../../webhooks/store-webhook.service';

const FLAGS = {
  THIRD_PARTY_STORES_ENABLED: 'true',
  store_sync_enabled: 'true',
  store_order_sync_enabled: 'true',
  store_order_push_enabled: 'true',
};

function mockRuns() {
  return {
    begin: jest.fn().mockResolvedValue({ id: 'run-1' }),
    recordItem: jest.fn().mockResolvedValue({}),
    recordAttempt: jest.fn().mockResolvedValue({}),
    upsertIssue: jest.fn().mockResolvedValue({}),
    finish: jest.fn().mockResolvedValue({}),
  } as any;
}

function build(provider: any, orderOverrides: Record<string, unknown> = {}) {
  const prisma = {
    storeOrderMapping: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'map-1',
        storeId: 's1',
        externalOrderId: 'ext-1',
        orderId: 'o1',
        lastPushedStatus: null,
      }),
      update: jest.fn().mockResolvedValue({}),
    },
    order: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'o1',
        displayId: 'ORD-260101-0001',
        trashedAt: null,
        status: { name: 'Confirmed' },
        dispatches: [],
        ...orderOverrides,
      }),
    },
    store: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ id: 's1', kind: 'CUSTOM', status: 'CONNECTED', settings: {} }),
    },
  } as any;
  const runs = mockRuns();
  const queues = { enqueue: jest.fn().mockResolvedValue(undefined) } as any;
  const registry = { providerFor: jest.fn().mockReturnValue(provider) } as any;
  const stores = {
    storeWithSecrets: jest
      .fn()
      .mockResolvedValue({ id: 's1', kind: 'CUSTOM', settings: {}, secrets: {} }),
  } as any;
  const svc = new StoreOrderPushService(registry, runs, queues, stores, attachSqlFake(prisma) as never);
  return { svc, prisma, runs, queues };
}

beforeEach(() => Object.assign(process.env, FLAGS));
afterEach(() => {
  for (const k of Object.keys(FLAGS)) delete process.env[k];
  jest.restoreAllMocks();
});

describe('order-number write-back worker', () => {
  it('writes displayId via provider.writeOrderNumber + records SUCCESS', async () => {
    const fake = new FakeProvider();
    const { svc, runs } = build(fake);
    const out = await svc.handleOrderNumberWriteback({ storeId: 's1', orderId: 'o1' });
    expect(out).toEqual({
      status: 'SUCCESS',
      reason: 'ORDER_NUMBER_WRITTEN:ORD-260101-0001',
    });
    expect(fake.remoteOrderNumbers.get('ext-1')).toBe('ORD-260101-0001');
    expect(fake.calls.find((c) => c.method === 'writeOrderNumber')?.detail).toMatchObject({
      ref: { providerId: 'ext-1' },
      ecomateOrderNumber: 'ORD-260101-0001',
      ecoStatus: 'Confirmed',
    });
    expect(runs.recordItem).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ status: 'SUCCESS' }),
    );
  });

  it('idempotent: second run is a recorded skip, never a failure', async () => {
    const fake = new FakeProvider();
    const { svc } = build(fake);
    await svc.handleOrderNumberWriteback({ storeId: 's1', orderId: 'o1' });
    const out = await svc.handleOrderNumberWriteback({ storeId: 's1', orderId: 'o1' });
    expect(out.status).toBe('SKIPPED');
    expect(out.reason).toMatch(/^WRITEBACK_SKIPPED:ALREADY_WRITTEN/);
  });

  it('provider without write-back → explicit WRITEBACK_UNSUPPORTED skip', async () => {
    const provider = { slug: 'custom', resolveCapabilities: jest.fn() } as any;
    const { svc } = build(provider);
    const out = await svc.handleOrderNumberWriteback({ storeId: 's1', orderId: 'o1' });
    expect(out.status).toBe('SKIPPED');
    expect(out.reason).toMatch(/^WRITEBACK_UNSUPPORTED/);
  });

  it('transient write-back failure → retry scheduled, returns (never throws into ingest)', async () => {
    const fake = new FakeProvider();
    fake.injectFailure({
      method: 'writeOrderNumber',
      times: 1,
      category: ProviderErrorCategory.TEMPORARY_FAILURE,
    });
    const { svc, queues, runs } = build(fake);
    const out = await svc.handleOrderNumberWriteback({ storeId: 's1', orderId: 'o1' });
    expect(out.status).toBe('FAILED');
    expect(out.reason).toMatch(/^RETRY_SCHEDULED:1:/);
    expect(queues.enqueue).toHaveBeenCalledWith(
      'store-order-push',
      'order-number-writeback',
      expect.objectContaining({ storeId: 's1', orderId: 'o1', attemptNo: 1 }),
      expect.stringContaining(':retry:1'),
      expect.objectContaining({ delay: expect.any(Number) }),
    );
    expect(runs.upsertIssue).not.toHaveBeenCalled();
  });

  it('permanent write-back failure → DEAD + ORDER_NUMBER_WRITEBACK_DEAD issue', async () => {
    const fake = new FakeProvider();
    fake.injectFailure({
      method: 'writeOrderNumber',
      times: 99,
      category: ProviderErrorCategory.INVALID_REQUEST,
    });
    const { svc, queues, runs } = build(fake);
    const out = await svc.handleOrderNumberWriteback({ storeId: 's1', orderId: 'o1' });
    expect(out.status).toBe('FAILED');
    expect(out.reason).toMatch(/^DEAD:/);
    expect(runs.upsertIssue).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'ORDER_NUMBER_WRITEBACK_DEAD' }),
    );
    expect(queues.enqueue).not.toHaveBeenCalled();
  });

  it('mapping gone / no displayId → explicit skips, zero provider calls', async () => {
    const fake = new FakeProvider();
    const { svc, prisma } = build(fake);
    prisma.storeOrderMapping.findUnique.mockResolvedValue(null);
    await expect(
      svc.handleOrderNumberWriteback({ storeId: 's1', orderId: 'o-ghost' }),
    ).resolves.toMatchObject({ status: 'SKIPPED' });

    const second = build(fake, { displayId: null });
    const out = await second.svc.handleOrderNumberWriteback({
      storeId: 's1',
      orderId: 'o1',
    });
    expect(out.reason).toMatch(/^NO_ORDER_NUMBER/);
    expect(fake.calls.filter((c) => c.method === 'writeOrderNumber')).toHaveLength(0);
  });
});

describe('status push carries the EcoMate number + refreshes write-back', () => {
  it('extra.ecomate_order_number rides the push; success re-enqueues write-back', async () => {
    const provider = {
      slug: 'custom',
      resolveCapabilities: jest.fn().mockResolvedValue({
        orderStatusUpdate: true,
        orderStatusUpdateTargets: ['cancelled', 'completed', 'on-hold'],
      }),
      pushOrderStatus: jest.fn().mockResolvedValue({ ok: true }),
      readOrderStatus: jest.fn().mockResolvedValue({ status: 'cancelled' }),
    } as any;
    const { svc, queues } = build(provider, { status: { name: 'Cancelled' } });
    const out = await svc.handlePush({
      storeId: 's1',
      orderId: 'o1',
      ecoStatus: 'Cancelled',
    });
    expect(out).toEqual({ status: 'SUCCESS', reason: 'PUSHED:cancelled' });
    expect(provider.pushOrderStatus).toHaveBeenCalledWith(
      expect.anything(),
      { providerId: 'ext-1' },
      'cancelled',
      { ecomate_order_number: 'ORD-260101-0001' },
    );
    expect(queues.enqueue).toHaveBeenCalledWith(
      'store-order-push',
      'order-number-writeback',
      { storeId: 's1', orderId: 'o1' },
      expect.stringMatching(/^order-number:s1:o1:/),
    );
  });
});

describe('custom webhook ack — ecomate_order_number (dual-number)', () => {
  const STORE_ID = 'store-ack-1';
  const SECRET = 'wh_bridge_secret';

  function buildIntake(mapping: any, duplicate = false) {
    const prisma: any = {
      store: {
        findUnique: jest.fn().mockResolvedValue({
          id: STORE_ID,
          tenantId: 'tenant-1',
          kind: 'CUSTOM',
          status: 'CONNECTED',
          name: 'Bridge Store',
          autoSyncEnabled: true,
        }),
      },
      storeWebhookDelivery: {
        // Claim is INSERT ... ON CONFLICT DO UPDATE RETURNING
        // occurrences, (xmax = 0) AS inserted.
        upsert: jest.fn().mockResolvedValue(
          duplicate
            ? { occurrences: 2, inserted: false }
            : { occurrences: 1, inserted: true },
        ),
        create: jest.fn().mockResolvedValue({}),
        update: jest.fn().mockResolvedValue({}),
      },
      storeOrderMapping: { findUnique: jest.fn().mockResolvedValue(mapping) },
    };
    const stores: any = {
      storeWithSecrets: jest.fn().mockResolvedValue({
        id: STORE_ID,
        kind: 'CUSTOM',
        settings: {},
        secrets: { webhookSecret: SECRET },
      }),
    };
    const registry: any = {
      providerFor: jest.fn().mockReturnValue(new CustomBridgeProvider()),
    };
    const runs: any = {
      begin: jest.fn().mockResolvedValue({ id: 'run-1' }),
      finish: jest.fn().mockResolvedValue({}),
    };
    const queues: any = { enqueueOrThrow: jest.fn().mockResolvedValue({ id: 'job-1' }) };
    const entitlements: any = {
      canUse: jest.fn().mockReturnValue(true),
      isReadOnly: jest.fn().mockReturnValue(false),
    };
    const failures: any = { recordFailureSafe: jest.fn().mockResolvedValue({}) };
    const svc = new StoreWebhookService(registry, stores, runs, queues, undefined, entitlements, failures, undefined, undefined, undefined, attachSqlFake(prisma) as never);
    return { svc, prisma, queues };
  }

  const PAYLOAD = {
    id: 'EF-1001',
    number: 'EF-1001',
    status: 'pending',
    total: '250.00',
    currency: 'BDT',
    items: [{ sku: 'SKU-1', quantity: 1, price: '250.00' }],
    created_at: '2026-12-15T00:00:00Z',
  };

  it('already-ingested order → ack carries ecomate_order_number', async () => {
    const { svc } = buildIntake({
      orderId: 'o1',
      order: { displayId: 'ORD-260101-0001' },
    });
    const d = buildCustomDelivery(SECRET, PAYLOAD, {
      headers: { 'X-EcoMate-Topic': 'order.updated' },
    });
    const res = await svc.intake('custom', STORE_ID, d.headers, d.rawBody);
    expect(res).toEqual({
      received: true,
      duplicate: false,
      ecomate_order_number: 'ORD-260101-0001',
    });
  });

  it('first delivery (no mapping yet) → ack has NO invented number', async () => {
    const { svc } = buildIntake(null);
    const d = buildCustomDelivery(SECRET, PAYLOAD, {
      headers: { 'X-EcoMate-Topic': 'order.created' },
    });
    const res = await svc.intake('custom', STORE_ID, d.headers, d.rawBody);
    expect(res).toEqual({ received: true, duplicate: false });
  });

  it('duplicate delivery → ack carries the number for starter capture', async () => {
    const { svc } = buildIntake(
      { orderId: 'o1', order: { displayId: 'ORD-260101-0001' } },
      true,
    );
    const d = buildCustomDelivery(SECRET, PAYLOAD, {
      headers: { 'X-EcoMate-Topic': 'order.created' },
    });
    const res = await svc.intake('custom', STORE_ID, d.headers, d.rawBody);
    expect(res).toEqual({
      received: true,
      duplicate: true,
      ecomate_order_number: 'ORD-260101-0001',
    });
  });
});
