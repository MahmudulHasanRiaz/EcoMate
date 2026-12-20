import { attachSqlFake, installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
/**
 * Bridge v1 extensions slice C — widened order-status targets (§7),
 * config payload building (§1/§2), payment verdict + review helpers
 * (§3/§5). Pure functions + mocked Prisma/provider; no HTTP.
 */
import {
  StoreOrderPushService,
  targetForEcoStatus,
  courierExtraForOrder,
} from '../store-order-push.service';
import {
  BridgeConfigPushService,
  buildBridgeConfigPayload,
  toPoisha,
} from '../../bridge-config-push.service';

const WIDENED = [
  'cancelled',
  'completed',
  'on-hold',
  'confirmed',
  'processing',
  'shipped',
  'delivered',
  'returned',
  'refunded',
];
const CANONICAL = ['cancelled', 'completed', 'on-hold'];

describe('§7 widened target resolution', () => {
  it('prefers widened targets when declared', () => {
    expect(targetForEcoStatus('Confirmed', WIDENED)).toEqual({ target: 'confirmed' });
    expect(targetForEcoStatus('Delivered', WIDENED)).toEqual({ target: 'delivered' });
    expect(targetForEcoStatus('Returned', WIDENED)).toEqual({ target: 'returned' });
    expect(targetForEcoStatus('Packed', WIDENED)).toEqual({ target: 'processing' });
    expect(targetForEcoStatus('Processing', WIDENED)).toEqual({ target: 'processing' });
    expect(targetForEcoStatus('Shipping', WIDENED)).toEqual({ target: 'shipped' });
    expect(targetForEcoStatus('Dispatched', WIDENED)).toEqual({ target: 'shipped' });
    expect(targetForEcoStatus('Refunded', WIDENED)).toEqual({ target: 'refunded' });
    expect(targetForEcoStatus('Cancelled', WIDENED)).toEqual({ target: 'cancelled' });
  });

  it('keeps the canonical Boss-decision mapping when widened targets are not declared', () => {
    expect(targetForEcoStatus('Confirmed', CANONICAL)).toEqual({ target: 'on-hold' });
    expect(targetForEcoStatus('Delivered', CANONICAL)).toEqual({ target: 'completed' });
    expect(targetForEcoStatus('Returned', CANONICAL)).toEqual({ target: 'cancelled' });
    // Shopify-style declaration still resolves canonically.
    expect(targetForEcoStatus('Delivered', ['CANCELLED', 'FULFILLED'])).toEqual({
      target: 'completed',
    });
  });

  it('widened-only statuses skip explicitly when undeclared', () => {
    expect(targetForEcoStatus('Packed', CANONICAL)).toEqual({
      skipped: 'UNSUPPORTED_TARGET:processing',
    });
    expect(targetForEcoStatus('Shipping', CANONICAL)).toEqual({
      skipped: 'UNSUPPORTED_TARGET:shipped',
    });
    expect(targetForEcoStatus('Hold', WIDENED)).toEqual({
      skipped: 'NOT_PUSHABLE_STATUS:Hold',
    });
  });

  it('partial declaration: only the declared widened target wins', () => {
    expect(targetForEcoStatus('Delivered', [...CANONICAL, 'delivered'])).toEqual({
      target: 'delivered',
    });
    expect(targetForEcoStatus('Confirmed', [...CANONICAL, 'delivered'])).toEqual({
      target: 'on-hold',
    });
  });
});

describe('§7 courier extra', () => {
  it('builds from the latest dispatch', () => {
    expect(
      courierExtraForOrder({
        dispatches: [
          {
            courier: 'steadfast',
            trackingCode: 'TRK1',
            consignmentId: 'C1',
            trackingUrl: 'https://track.example/TRK1',
          },
        ],
      }),
    ).toEqual({
      courier: {
        name: 'Steadfast',
        tracking_id: 'TRK1',
        tracking_url: 'https://track.example/TRK1',
      },
    });
  });

  it('falls back to order courier columns; undefined without a booking', () => {
    expect(
      courierExtraForOrder({ courierService: 'redx', courierConsignmentId: 'R9' }),
    ).toEqual({ courier: { name: 'RedX', tracking_id: 'R9' } });
    expect(courierExtraForOrder({})).toBeUndefined();
    expect(courierExtraForOrder(null)).toBeUndefined();
  });
});

function mockRuns() {
  return {
    begin: jest.fn().mockResolvedValue({ id: 'run-1' }),
    recordItem: jest.fn().mockResolvedValue({}),
    recordAttempt: jest.fn().mockResolvedValue({}),
    upsertIssue: jest.fn().mockResolvedValue({}),
    finish: jest.fn().mockResolvedValue({}),
  } as any;
}

function widenedProvider(remoteStatus: string) {
  return {
    slug: 'custom',
    resolveCapabilities: jest.fn().mockResolvedValue({
      orderStatusUpdate: true,
      orderStatusUpdateTargets: WIDENED,
    }),
    pushOrderStatus: jest.fn().mockResolvedValue({ ok: true }),
    readOrderStatus: jest.fn().mockResolvedValue({ status: remoteStatus }),
  } as any;
}

function buildWorker(provider: any, order: any, mappingOverrides = {}) {
  const prisma = {
    storeOrderMapping: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'map-1',
        storeId: 's1',
        externalOrderId: 'ext-1',
        orderId: 'o1',
        lastPushedStatus: null,
        ...mappingOverrides,
      }),
      update: jest.fn().mockResolvedValue({}),
    },
    order: { findUnique: jest.fn().mockResolvedValue(order) },
    store: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ id: 's1', kind: 'CUSTOM', status: 'CONNECTED', settings: {} }),
    },
  } as any;
  const registry = { providerFor: jest.fn().mockReturnValue(provider) } as any;
  const queues = { enqueue: jest.fn().mockResolvedValue(undefined) } as any;
  const stores = {
    storeWithSecrets: jest
      .fn()
      .mockResolvedValue({ id: 's1', kind: 'CUSTOM', settings: {}, secrets: {} }),
  } as any;
  const svc = new StoreOrderPushService(registry, mockRuns(), queues, stores, attachSqlFake(prisma) as never);
  return { svc, prisma, queues };
}

describe('§7 worker — widened push with courier extra', () => {
  it('Shipping → shipped with courier extra; read-back accepts canonical synonym', async () => {
    const provider = widenedProvider('shipping');
    const { svc, prisma } = buildWorker(provider, {
      id: 'o1',
      trashedAt: null,
      status: { name: 'Shipping' },
      dispatches: [
        { courier: 'pathao', trackingCode: 'P1', consignmentId: null, trackingUrl: null },
      ],
    });
    const out = await svc.handlePush({ storeId: 's1', orderId: 'o1', ecoStatus: 'Shipping' });
    expect(out).toEqual({ status: 'SUCCESS', reason: 'PUSHED:shipped' });
    expect(provider.pushOrderStatus).toHaveBeenCalledWith(
      expect.anything(),
      { providerId: 'ext-1' },
      'shipped',
      { courier: { name: 'Pathao', tracking_id: 'P1' } },
    );
    expect(prisma.storeOrderMapping.update).toHaveBeenCalledWith({
      where: { id: 'map-1' },
      data: { lastPushedStatus: 'shipped' },
    });
  });

  it('Delivered → delivered; read-back "completed" is accepted (no repair push)', async () => {
    const provider = widenedProvider('completed');
    const { svc } = buildWorker(provider, {
      id: 'o1',
      trashedAt: null,
      status: { name: 'Delivered' },
      dispatches: [],
    });
    const out = await svc.handlePush({ storeId: 's1', orderId: 'o1', ecoStatus: 'Delivered' });
    expect(out.status).toBe('SUCCESS');
    expect(provider.pushOrderStatus).toHaveBeenCalledTimes(1);
    expect(provider.pushOrderStatus.mock.calls[0][2]).toBe('delivered');
  });

  it('idempotent: same widened target already pushed → zero provider calls', async () => {
    const provider = widenedProvider('delivered');
    const { svc } = buildWorker(
      provider,
      { id: 'o1', trashedAt: null, status: { name: 'Delivered' }, dispatches: [] },
      { lastPushedStatus: 'delivered' },
    );
    const out = await svc.handlePush({ storeId: 's1', orderId: 'o1', ecoStatus: 'Delivered' });
    expect(out.status).toBe('SKIPPED');
    expect(provider.pushOrderStatus).not.toHaveBeenCalled();
  });

  it('notify: Packed enqueues only when the provider declares processing', async () => {
    process.env.THIRD_PARTY_STORES_ENABLED = 'true';
    process.env.store_sync_enabled = 'true';
    process.env.store_order_sync_enabled = 'true';
    process.env.store_order_push_enabled = 'true';
    const provider = widenedProvider('processing');
    const { svc, queues } = buildWorker(provider, {
      id: 'o1',
      status: { name: 'Packed' },
    });
    await svc.notifyOrderStatusChanged('o1');
    expect(queues.enqueue).toHaveBeenCalledTimes(1);

    const canonicalProvider = {
      ...widenedProvider('processing'),
      resolveCapabilities: jest.fn().mockResolvedValue({
        orderStatusUpdate: true,
        orderStatusUpdateTargets: CANONICAL,
      }),
    };
    const second = buildWorker(canonicalProvider, { id: 'o1', status: { name: 'Packed' } });
    await second.svc.notifyOrderStatusChanged('o1');
    expect(second.queues.enqueue).not.toHaveBeenCalled();
  });
});

describe('§1/§2 config payload', () => {
  it('converts taka decimals to poisha; percent stays percent', () => {
    expect(toPoisha('60.00')).toBe(6000);
    expect(toPoisha(0.1 + 0.2)).toBe(30);
    const payload: any = buildBridgeConfigPayload({
      now: new Date('2026-12-11T00:00:00Z'),
      coupons: [
        {
          code: 'EID10',
          type: 'percentage',
          value: '10.00',
          minOrderValue: '500.00',
          percentageCap: '200.00',
          maxUses: 100,
          isActive: true,
        },
        {
          code: 'FLAT50',
          type: 'flat',
          value: '50.00',
          minOrderValue: null,
          percentageCap: null,
          maxUses: null,
          isActive: false,
        },
        {
          code: 'OLD',
          type: 'flat',
          value: 10,
          isActive: true,
          expiresAt: new Date('2026-01-01T00:00:00Z'),
        },
      ],
      settings: {
        currency: 'BDT',
        currency_symbol: '৳',
        shipping_mode: 'auto_district',
        delivery_charge: '120',
        free_delivery_min: '1000',
        district_charges: JSON.stringify({ Dhaka: 60 }),
        checkout_district_required: 'true',
      },
      shippingOptions: [{ id: 'o1', name: 'Inside Dhaka', amount: '60.00', isActive: true }],
      zoneGroups: [
        { type: 'custom_amount', amount: '80.00', districts: ['Dhaka', 'Gazipur'], isActive: true },
        { type: 'no_delivery', amount: null, districts: ['Bandarban'], isActive: true },
      ],
    });
    expect(payload.coupons).toEqual([
      {
        code: 'EID10',
        type: 'percent',
        value: 10,
        min_subtotal: 50000,
        max_discount: 20000,
        active: true,
        usage_limit: 100,
      },
      {
        code: 'FLAT50',
        type: 'fixed',
        value: 5000,
        min_subtotal: 0,
        max_discount: null,
        active: false,
        usage_limit: null,
      },
      expect.objectContaining({ code: 'OLD', active: false }),
    ]);
    expect(payload.currency).toEqual({ code: 'BDT', symbol: '৳' });
    expect(payload.shipping).toMatchObject({
      mode: 'auto_district',
      options: [{ id: 'o1', label: 'Inside Dhaka', charge: 6000 }],
      // Zone group overlays the district_charges setting.
      districtCharges: { Dhaka: 8000, Gazipur: 8000 },
      defaultCharge: 12000,
      freeDeliveryMin: 100000,
      districtEnabled: true,
      districtRequired: true,
      thanaEnabled: true,
      thanaRequired: false,
    });
  });
});

describe('§3/§5 helpers (best-effort, custom-only)', () => {
  function buildBridge(provider: any, storeKind = 'CUSTOM') {
    const prisma = {
      storeOrderMapping: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 'm1', storeId: 's1', externalOrderId: 'ext-1' }),
      },
      store: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 's1', kind: storeKind, settings: {} }),
        findMany: jest
          .fn()
          .mockResolvedValue([{ id: 's1', kind: storeKind, settings: {} }]),
      },
      order: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ displayId: 'ORD-260101-0001' }),
      },
      reviews: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'r1',
          customerName: 'Ayesha',
          rating: 5,
          text: 'Great',
          approved: true,
          product: { sku: 'SKU-1' },
          productSku: 'SKU-1',
        }),
      },
      review: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'r1',
          customerName: 'Ayesha',
          rating: 5,
          text: 'Great',
          approved: true,
          product: { sku: 'SKU-1' },
          productSku: 'SKU-1',
        }),
      },
    } as any;
    const registry = { providerFor: jest.fn().mockReturnValue(provider) } as any;
    const stores = {
      storeWithSecrets: jest
        .fn()
        .mockResolvedValue({ id: 's1', kind: storeKind, settings: {}, secrets: {} }),
    } as any;
    return new BridgeConfigPushService(registry, stores, attachSqlFake(prisma) as never);
  }

  it('pushPaymentVerdict calls pushOrderPayment for a mapped custom order', async () => {
    const provider = { pushOrderPayment: jest.fn().mockResolvedValue({ ok: true }) };
    await buildBridge(provider).pushPaymentVerdict('o1', 'paid');
    // Dual-number tracking: verdict carries EcoMate's order number.
    expect(provider.pushOrderPayment).toHaveBeenCalledWith(
      expect.anything(),
      { providerId: 'ext-1' },
      'paid',
      'ORD-260101-0001',
    );
  });

  it('pushPaymentVerdict is a no-op for non-custom stores and missing methods', async () => {
    const provider = { pushOrderPayment: jest.fn() };
    await buildBridge(provider, 'WOOCOMMERCE').pushPaymentVerdict('o1', 'rejected');
    expect(provider.pushOrderPayment).not.toHaveBeenCalled();
    await expect(buildBridge({}).pushPaymentVerdict('o1', 'paid')).resolves.toBeUndefined();
  });

  it('pushReviewById pushes the approved review shape', async () => {
    const provider = { pushReview: jest.fn().mockResolvedValue({ ok: true }) };
    await buildBridge(provider).pushReviewById('r1');
    expect(provider.pushReview).toHaveBeenCalledWith(expect.anything(), {
      id: 'r1',
      product_sku: 'SKU-1',
      author_name: 'Ayesha',
      rating: 5,
      body: 'Great',
      status: 'approved',
    });
  });

  it('provider failures never throw into the caller', async () => {
    const provider = {
      pushOrderPayment: jest.fn().mockRejectedValue(new Error('bridge down')),
      pushReview: jest.fn().mockRejectedValue(new Error('bridge down')),
    };
    const svc = buildBridge(provider);
    await expect(svc.pushPaymentVerdict('o1', 'paid')).resolves.toBeUndefined();
    await expect(svc.pushReviewById('r1')).resolves.toBeUndefined();
  });
});
